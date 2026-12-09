package pipeline

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	"ethvis2/internal/archive"
	"ethvis2/internal/config"
	"ethvis2/internal/domain"
	"ethvis2/internal/storage/postgres"
	"github.com/jackc/pgx/v5"
)

type RestoreReport struct {
	Run            string `json:"run_id"`
	Path           string `json:"manifest_path"`
	Hash           string `json:"manifest_hash"`
	Blocks         int    `json:"core_blocks"`
	Restored       bool   `json:"manifest_restored"`
	AlreadyPresent bool   `json:"already_present"`
	Scope          string `json:"scope"`
}

func checkedRegisteredManifest(data []byte, hash, id string) (domain.Manifest, error) {
	var m domain.Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return m, fmt.Errorf("decode registered manifest: %w", err)
	}
	if m.ID != id {
		return m, errors.New("registered manifest run identity mismatch")
	}
	if err := ValidateManifest(m); err != nil {
		return m, fmt.Errorf("registered manifest invalid: %w", err)
	}
	// JSONB may reorder keys; the original hash is defined over the Go typed model.
	if m.Hash() != hash {
		return m, errors.New("registered manifest hash mismatch; refusing to restore")
	}
	return m, nil
}

func saveRestoredManifest(c config.Config, m domain.Manifest) (bool, error) {
	path, err := c.ManifestPath(m.ID)
	if err != nil {
		return false, err
	}
	info, err := os.Lstat(path)
	if err == nil {
		if !info.Mode().IsRegular() {
			return false, errors.New("local manifest exists and is not a regular file; refusing to overwrite")
		}
		old, err := LoadManifest(c, m.ID)
		if err != nil || old.Hash() != m.Hash() {
			return false, errors.New("local manifest already exists but differs or is invalid; refusing to overwrite")
		}
		return false, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	if err = archive.AtomicJSONCreate(path, m); err != nil {
		return false, fmt.Errorf("save restored manifest: %w", err)
	}
	restored, err := LoadManifest(c, m.ID)
	if err != nil {
		return false, err
	}
	if restored.Hash() != m.Hash() {
		return false, errors.New("restored manifest read-back hash mismatch")
	}
	return true, nil
}

// RestoreManifest reads only the PG control DB and recreates the frozen JSON.
// It does not recreate raw objects, checkpoints, publications, or database rows.
func RestoreManifest(ctx context.Context, c config.Config, id string) (RestoreReport, error) {
	var report RestoreReport
	_, err := c.ManifestPath(id)
	if err != nil {
		return report, err
	}
	if c.PG == "" {
		return report, errors.New("POSTGRESQL_API is required to restore a registered manifest")
	}
	p, err := postgres.OpenControl(ctx, c)
	if err != nil {
		return report, err
	}
	defer p.Close()
	return restoreFromControl(ctx, c, id, p)
}

func restoreFromControl(ctx context.Context, c config.Config, id string, p *postgres.Control) (RestoreReport, error) {
	var report RestoreReport
	path, err := c.ManifestPath(id)
	if err != nil {
		return report, err
	}
	data, hash, err := p.ReadManifest(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return report, fmt.Errorf("no registered manifest for run %s in PostgreSQL; check the configured control database or backups", id)
	}
	if err != nil {
		return report, fmt.Errorf("read registered manifest: %w", err)
	}
	m, err := checkedRegisteredManifest(data, hash, id)
	if err != nil {
		return report, err
	}
	created, err := saveRestoredManifest(c, m)
	if err != nil {
		return report, err
	}
	return RestoreReport{Run: id, Path: path, Hash: hash, Blocks: m.Target, Restored: created, AlreadyPresent: !created, Scope: "manifest_only; raw archives, checkpoints and publication files are not restored"}, nil
}

// RestoreAllManifests restores every registered v3 run, checking each saved hash.
// Existing identical files are kept. A conflict stops recovery without overwrites.
func RestoreAllManifests(ctx context.Context, c config.Config) ([]RestoreReport, error) {
	if c.PG == "" {
		return nil, errors.New("POSTGRESQL_API is required")
	}
	p, err := postgres.OpenControl(ctx, c)
	if err != nil {
		return nil, err
	}
	defer p.Close()
	rows, err := p.Pool.Query(ctx, "SELECT id FROM public.ethvis_runs ORDER BY created_at,id")
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return nil, errors.New("no registered runs in PostgreSQL; check the configured control database or backups")
	}
	reports := make([]RestoreReport, 0, len(ids))
	for _, id := range ids {
		r, err := restoreFromControl(ctx, c, id, p)
		if err != nil {
			return reports, fmt.Errorf("restore run %s: %w", id, err)
		}
		reports = append(reports, r)
	}
	return reports, nil
}
