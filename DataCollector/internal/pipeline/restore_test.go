package pipeline

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ethvis2/internal/archive"
	"ethvis2/internal/config"
	"ethvis2/internal/domain"
)

func restoreFixture() domain.Manifest {
	return domain.Manifest{Version: 3, ID: "votes_pre8", Profile: domain.BlocksVotes, Network: root(9000), AnchorRoot: root(10), AnchorEpoch: 3, SlotsPerEpoch: 4, MaxCommittees: 8, Forks: map[string]string{"phase0": "0"}, Target: 1, Frozen: true, Created: time.Unix(123, 456).UTC(), Blocks: []domain.BlockRef{{Root: root(10), Parent: root(9), State: root(100), Slot: 10}}}
}

func TestRegisteredManifestJSONBOrderAndValidation(t *testing.T) {
	m := restoreFixture()
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	var object map[string]json.RawMessage
	if err = json.Unmarshal(raw, &object); err != nil {
		t.Fatal(err)
	}
	reordered, err := json.Marshal(object)
	if err != nil {
		t.Fatal(err)
	}
	restored, err := checkedRegisteredManifest(reordered, m.Hash(), m.ID)
	if err != nil || restored.Hash() != m.Hash() {
		t.Fatal("JSONB key order changed original typed hash", err)
	}
	if _, err = checkedRegisteredManifest(reordered, m.Hash(), "votes_pre7"); err == nil {
		t.Fatal("wrong run accepted")
	}
	if _, err = checkedRegisteredManifest(reordered, strings.Repeat("0", 64), m.ID); err == nil {
		t.Fatal("wrong hash accepted")
	}
	m.Blocks[0].Root = root(20)
	bad, _ := json.Marshal(m)
	if _, err = checkedRegisteredManifest(bad, m.Hash(), m.ID); err == nil {
		t.Fatal("invalid chain accepted even with matching hash")
	}
}

func TestRestoreMissingManifestWithoutArchivesAndNoOverwrite(t *testing.T) {
	c := config.Config{RunsDir: filepath.Join(t.TempDir(), "deleted", "runs")}
	m := restoreFixture()
	created, err := saveRestoredManifest(c, m)
	if err != nil || !created {
		t.Fatal(created, err)
	}
	loaded, err := LoadManifest(c, m.ID)
	if err != nil || loaded.Hash() != m.Hash() {
		t.Fatal(err)
	}
	created, err = saveRestoredManifest(c, m)
	if err != nil || created {
		t.Fatal("idempotent restore", created, err)
	}
	path, _ := c.ManifestPath(m.ID)
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	changed := m
	changed.AnchorEpoch++
	if _, err = saveRestoredManifest(c, changed); err == nil {
		t.Fatal("overwrote a different existing frozen manifest")
	}
	after, _ := os.ReadFile(path)
	if string(after) != string(original) {
		t.Fatal("existing manifest changed")
	}
	if err = os.WriteFile(path, []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = saveRestoredManifest(c, m); err == nil {
		t.Fatal("overwrote corrupt local file")
	}
	// A raced creation must not be replaced by the atomic commit primitive.
	if err = archive.AtomicJSONCreate(path, m); !os.IsExist(err) {
		t.Fatal("exclusive create did not preserve existing file", err)
	}
	after, _ = os.ReadFile(path)
	if string(after) != "broken" {
		t.Fatal("raced file was overwritten")
	}
}
