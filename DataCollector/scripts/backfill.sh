#!/usr/bin/env bash
# Bounded historical batches. Only a verified batch advances the run number.
set -euo pipefail
umask 077
project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
usage() {
  cat <<'HELP'
Usage: scripts/backfill.sh --start N --end N [options]
  --prefix NAME             Run prefix (default: votes_pre)
  --blocks N                Actual blocks per run (default: 10000)
  --collect-attempts N       Max collect invocations per batch (default: 3)
  --retry-delay SECONDS     Delay between transient retries (default: 300)
  --env PATH                Collector environment file (default: .env)
  --collector PATH          Collector executable (default: bin/ethvis-collector)
  --log-dir PATH            Session log parent (default: var/backfill)
  --dry-run                 Print commands only; no files/services are touched
  --help
Paths are relative to the collector project directory, not the caller's directory.
Example: scripts/backfill.sh --start 9 --end 20
Creates votes_pre9 before votes_pre8, then votes_pre10 before votes_pre9, etc.
To resume a failed batch, start again at that same number. Never resets data.
WORKERS, STATE_WORKERS, HTTP_TIMEOUT_SECONDS default to 1, 1, 10000.
HELP
}
die() { printf 'ERROR: %s\n' "$*" >&2; exit 2; }
start= end= prefix=votes_pre blocks=10000 collect_attempts=3 retry_delay=300
env_file=.env collector=bin/ethvis-collector log_dir=var/backfill dry_run=false
while (($#)); do
  case $1 in
    --help|-h) usage; exit 0 ;;
    --dry-run) dry_run=true; shift ;;
    --start|--end|--prefix|--blocks|--collect-attempts|--retry-delay|--env|--collector|--log-dir)
      (($# >= 2)) || die "Missing value for $1"
      option=$1 value=$2; shift 2
      case $option in
        --start) start=$value ;; --end) end=$value ;; --prefix) prefix=$value ;;
        --blocks) blocks=$value ;; --collect-attempts) collect_attempts=$value ;;
        --retry-delay) retry_delay=$value ;; --env) env_file=$value ;;
        --collector) collector=$value ;; --log-dir) log_dir=$value ;;
      esac ;;
    *) die "Unknown argument: $1" ;;
  esac
done
# Bound arithmetic to avoid overflow, octal interpretation and accidental giant ranges.
for value in "$start" "$end" "$blocks" "$collect_attempts"; do
  [[ $value =~ ^[1-9][0-9]{0,8}$ ]] || die 'start/end/blocks/collect-attempts must be positive decimal integers (at most 9 digits)'
done
((end >= start)) || die '--end must be >= --start'
[[ $retry_delay =~ ^(0|[1-9][0-9]{0,7})$ ]] || die 'Invalid --retry-delay'
[[ $prefix =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] || die 'Invalid --prefix'
export WORKERS=${WORKERS:-1} STATE_WORKERS=${STATE_WORKERS:-1} HTTP_TIMEOUT_SECONDS=${HTTP_TIMEOUT_SECONDS:-10000}
for value in "$WORKERS" "$STATE_WORKERS" "$HTTP_TIMEOUT_SECONDS"; do
  [[ $value =~ ^[1-9][0-9]*$ ]] || die 'WORKERS/STATE_WORKERS/HTTP_TIMEOUT_SECONDS must be positive integers'
done
cd -- "$project_dir"
absolute() { if [[ $1 == /* ]]; then printf '%s\n' "$1"; else printf '%s/%s\n' "$project_dir" "$1"; fi; }
env_file=$(absolute "$env_file"); collector=$(absolute "$collector"); log_dir=$(absolute "$log_dir")
print_command() { printf '%q ' "$collector" "$@"; printf '\n'; }
if $dry_run; then
  printf 'Environment: WORKERS=%s STATE_WORKERS=%s HTTP_TIMEOUT_SECONDS=%s\n' "$WORKERS" "$STATE_WORKERS" "$HTTP_TIMEOUT_SECONDS"
  for ((index=start; index<=end; index++)); do
    run=${prefix}${index}; before=${prefix}$((index-1))
    print_command plan --env "$env_file" --run "$run" --blocks "$blocks" --profile blocks_votes --before-run "$before"
    print_command collect --env "$env_file" --run "$run"
    print_command status --env "$env_file" --run "$run"
    print_command verify --env "$env_file" --run "$run"
  done
  exit 0
fi
for dependency in jq flock tee date; do command -v "$dependency" >/dev/null || die "Required command missing: $dependency"; done
[[ -x $collector ]] || die "Collector executable not found: $collector (run make build)"
[[ -f $env_file ]] || die "Environment file not found: $env_file"
mkdir -p -- "$project_dir/var" "$log_dir"
# One automation process per collector project, even with different log directories.
exec {lock_fd}>"$project_dir/var/backfill.lock"
flock -n "$lock_fd" || die 'Another backfill automation is already running in this project'
session_name=$(date -u +%Y%m%dT%H%M%SZ)_$$
session_dir=$log_dir/$session_name
mkdir -- "$session_dir"
ln -sfnT -- "$session_name" "$log_dir/latest"
current_run= current_stage=preflight current_index=$start active_pid= active_log= failure_written=false
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
log() { printf '[%s] %s\n' "$(now)" "$*" | tee -a "$session_dir/runner.log"; }
event() {
  local row
  row=$(jq -nc --arg time "$(now)" --arg run "$current_run" --arg stage "$current_stage" --arg state "$1" --arg code "${2:-0}" --arg log "$active_log" \
    --arg child_pid "$active_pid" --argjson runner_pid "$$" \
    '{time:$time,run:$run,stage:$stage,state:$state,exit_code:($code|tonumber),log:$log,runner_pid:$runner_pid,child_pid:(if $child_pid=="" then null else ($child_pid|tonumber) end)}')
  printf '%s\n' "$row" >> "$session_dir/events.jsonl"
  printf '%s\n' "$row" > "$session_dir/progress.json.tmp"
  mv -- "$session_dir/progress.json.tmp" "$session_dir/progress.json"
}
write_failure() {
  local category=$1 code=$2 path=${3:-$active_log}
  failure_written=true
  jq -n --arg time "$(now)" --arg run "$current_run" --arg stage "$current_stage" --arg category "$category" --arg log "$path" \
    --argjson exit_code "$code" --argjson resume_start "$current_index" --argjson end "$end" --arg prefix "$prefix" \
    '{time:$time,run:$run,stage:$stage,category:$category,exit_code:$exit_code,log:$log,resume_start:$resume_start,end:$end,prefix:$prefix}' \
    > "$session_dir/failure.json.tmp" && mv -- "$session_dir/failure.json.tmp" "$session_dir/failure.json"
}
stop() {
  local category=$1 code=$2
  write_failure "$category" "$code" || true
  log "STOP run=$current_run stage=$current_stage category=$category exit=$code; details: $session_dir/failure.json" || true
  log "Resume at --start $current_index --end $end --prefix $prefix --blocks $blocks, using the same collector/env settings." || true
  exit "$code"
}
on_signal() {
  local code=$1
  trap '' INT TERM
  if [[ -n $active_pid ]]; then kill -TERM "$active_pid" 2>/dev/null || true; wait "$active_pid" 2>/dev/null || true; fi
  stop interrupted "$code"
}
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
trap 'code=$?; if ((code != 0)) && ! $failure_written; then write_failure script_error "$code" || true; fi' EXIT
jq -n --arg session "$session_name" --arg collector "$collector" --arg env_file "$env_file" --arg prefix "$prefix" \
  --argjson start "$start" --argjson end "$end" --argjson blocks "$blocks" --argjson attempts "$collect_attempts" \
  --arg workers "$WORKERS" --arg state_workers "$STATE_WORKERS" --arg timeout "$HTTP_TIMEOUT_SECONDS" \
  '{session:$session,collector:$collector,env_file:$env_file,prefix:$prefix,start:$start,end:$end,blocks:$blocks,collect_attempts:$attempts,workers:$workers,state_workers:$state_workers,http_timeout_seconds:$timeout}' \
  > "$session_dir/session.json"
log "Session: $session_dir; PID=$$; batches $start..$end"
# A dedicated tee FD lets us wait for log completion without losing the collector
# exit code. Running the child in background also lets TERM reach it immediately.
run_command() {
  local mode=$1 stage=$2 rc tee_rc=0 output_fd tee_pid
  shift 2
  current_stage=$stage
  if [[ $mode == json ]]; then active_log=$batch_dir/$stage.json; else active_log=$batch_dir/$stage.log; fi
  log "START $current_run $stage"
  exec {output_fd}> >(tee "$active_log")
  tee_pid=$!
  if [[ $mode == json ]]; then
    "$collector" "$@" >&"$output_fd" 2>"$batch_dir/$stage.stderr.log" &
  else
    "$collector" "$@" >&"$output_fd" 2>&1 &
  fi
  active_pid=$!
  event started
  if wait "$active_pid"; then rc=0; else rc=$?; fi
  active_pid=
  exec {output_fd}>&-
  wait "$tee_pid" || tee_rc=$?
  if [[ $mode == json ]]; then cat -- "$batch_dir/$stage.stderr.log" >&2; fi
  if ((tee_rc != 0)); then event logging_failed "$tee_rc"; stop logging "$tee_rc"; fi
  event finished "$rc"
  log "END $current_run $stage exit=$rc"
  return "$rc"
}
classify() {
  local path=$1
  if grep -Eiq 'NOT_ENOUGH_SPACE|No space left on device|disk quota exceeded|Cannot reserve|Code: 243' "$path"; then printf 'storage_full\n'
  elif grep -Eiq 'permission denied|authentication|unauthorized|HTTP (401|403)' "$path"; then printf 'auth_or_permission\n'
  elif grep -Eiq 'schema|manifest.*differ|invalid.*manifest|network changed|unsupported fork|mismatch|aggregation length|missing committee|lease lost|already being collected' "$path"; then printf 'config_or_integrity\n'
  elif grep -Eiq 'Request Timeout|context deadline exceeded|unexpected EOF|HTTP (429|500|502|503|504)|connection (refused|reset)|HTTP failed|request failed.*(connection|timeout)' "$path"; then printf 'transient\n'
  else printf 'unknown\n'; fi
}
diagnose() {
  local original_stage=$current_stage original_log=$active_log
  # Local disk snapshot only; ClickHouse may be on another machine.
  df -h "$project_dir" "$log_dir" > "$batch_dir/local-disk.txt" 2>&1 || true
  grep -Ein 'ERROR|Exception|Timeout|failed|mismatch|NOT_ENOUGH_SPACE' "$original_log" | tail -n 50 > "$batch_dir/error-excerpt.log" || true
  run_command json status_after_failure status --env "$env_file" --run "$current_run" || true
  current_stage=$original_stage; active_log=$original_log
}
# Version is recorded, not used to load .env or contact a service.
batch_dir=$session_dir
if run_command text version version; then :; else code=$?; stop preflight "$code"; fi
for ((current_index=start; current_index<=end; current_index++)); do
  current_run=${prefix}${current_index}; before=${prefix}$((current_index-1))
  batch_dir=$session_dir/$current_run; mkdir -- "$batch_dir"
  log "BATCH $current_run before=$before blocks=$blocks"
  if run_command text plan plan --env "$env_file" --run "$current_run" --blocks "$blocks" --profile blocks_votes --before-run "$before"; then :; else code=$?; stop plan "$code"; fi
  for ((attempt=1; attempt<=collect_attempts; attempt++)); do
    if run_command text "collect.attempt-$attempt" collect --env "$env_file" --run "$current_run"; then break; else code=$?; fi
    category=$(classify "$active_log")
    diagnose
    if [[ $category != transient ]] || ((attempt == collect_attempts || code >= 128)); then stop "$category" "$code"; fi
    log "Transient failure; retry SAME run=$current_run in ${retry_delay}s ($attempt/$collect_attempts collect attempts used)"
    current_stage=retry_wait; event waiting "$code"
    sleep "$retry_delay" & active_pid=$!
    wait "$active_pid"; active_pid=
  done
  if run_command json status status --env "$env_file" --run "$current_run"; then :; else code=$?; stop status "$code"; fi
  if ! jq -e -s --arg run "$current_run" 'length==1 and (.[0] | .run_id==$run and .profile=="blocks_votes" and .blocks_tasks_complete==true and .votes_tasks_complete==true and .required_failed==0 and .required_blocked==0)' "$active_log" >/dev/null; then stop status_incomplete 1; fi
  jq . "$active_log" > "$batch_dir/status.pretty.json"
  if run_command json verify verify --env "$env_file" --run "$current_run"; then :; else code=$?; stop verify "$code"; fi
  if ! jq -e -s --arg run "$current_run" --arg blocks "$blocks" 'length==1 and (.[0] | .run_id==$run and .profile=="blocks_votes" and .profile_complete==true and .blocks_complete==true and .votes_complete==true and (.core_blocks|tostring)==$blocks and (.publication_id|type)=="string" and (.publication_id|length)>0)' "$active_log" >/dev/null; then stop verify_incomplete 1; fi
  jq . "$active_log" > "$batch_dir/verify.pretty.json"
  jq -n --arg run "$current_run" --arg time "$(now)" --slurpfile report "$active_log" \
    '{run:$run,finished_at:$time,verified:true,report:$report[0]}' > "$batch_dir/complete.json.tmp"
  mv -- "$batch_dir/complete.json.tmp" "$batch_dir/complete.json"
  log "VERIFIED $current_run; advancing to next batch"
  event verified
 done
current_stage=finished
log "All requested batches verified; final run=${prefix}${end}"
event complete
