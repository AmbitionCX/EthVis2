#!/usr/bin/env bash
# Fault-injection tests against a fake collector. Never reads the real .env.
set -euo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
task_tmp=$(mktemp -d)
trap 'rm -rf -- "$task_tmp"' EXIT
mkdir -p "$task_tmp/project/scripts" "$task_tmp/project/bin"
cp -- "$script_dir/backfill.sh" "$task_tmp/project/scripts/"
printf 'not read by the fake collector\n' > "$task_tmp/project/.env"
cat > "$task_tmp/project/bin/ethvis-collector" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
command=$1; shift
run= blocks=10000 before=
while (($#)); do
 case $1 in
  --run) run=$2;shift 2;; --blocks) blocks=$2;shift 2;; --before-run) before=$2;shift 2;;
  --env|--profile) shift 2;; *) exit 90;;
 esac
done
printf '%s %s %s\n' "$command" "$run" "$before" >> "$MOCK_TRACE"
case $command in
 version) echo 'fake collector schema=3';;
 plan) [[ $run == votes_pre9 && $before == votes_pre8 || $run == votes_pre10 && $before == votes_pre9 ]] || exit 91;;
 collect)
  case ${MOCK_MODE:-ok} in
   transient) if [[ ! -e $MOCK_TRACE.once ]]; then touch "$MOCK_TRACE.once";echo 'ERROR Teku HTTP 500 Request Timeout' >&2;exit 7;fi;;
   disk) echo 'ClickHouse HTTP 500 Code: 243 NOT_ENOUGH_SPACE Cannot reserve 1.00 MiB' >&2;exit 8;;
   sleeping) printf '%s\n' "$$" > "$MOCK_TRACE.child";trap 'echo terminated >> "$MOCK_TRACE";exit 143' TERM;while :;do sleep 0.1;done;;
  esac
  echo 'task complete task=attestation_map:root rows=100';;
 status)
  if [[ ${MOCK_MODE:-} == status_exit ]]; then echo 'status database error' >&2;exit 11;fi
  failed=0;[[ ${MOCK_MODE:-} != status_bad ]] || failed=1
  printf '{"run_id":"%s","profile":"blocks_votes","profile_complete":false,"blocks_tasks_complete":true,"votes_tasks_complete":true,"required_failed":%s,"required_blocked":0}\n' "$run" "$failed";;
 verify)
  if [[ ${MOCK_MODE:-} == verify_exit ]]; then echo 'verify mismatch' >&2;exit 12;fi
  if [[ ${MOCK_MODE:-} == invalid_json ]]; then echo 'broken JSON';exit 0;fi
  ok=true;[[ ${MOCK_MODE:-} != verify_false ]] || ok=false
  count=10000;[[ ${MOCK_MODE:-} != wrong_count ]] || count=9999
  printf '{"run_id":"%s","profile":"blocks_votes","profile_complete":%s,"blocks_complete":true,"votes_complete":true,"core_blocks":"%s","publication_id":"sealed"}\n' "$run" "$ok" "$count";;
 *) exit 92;;
esac
FAKE
chmod +x "$task_tmp/project/bin/ethvis-collector"
runner=$task_tmp/project/scripts/backfill.sh
run_case() {
 local name=$1 mode=$2 expected=$3 actual=0
 export MOCK_MODE=$mode MOCK_TRACE=$task_tmp/$name.trace
 if bash "$runner" --start 9 --end 10 --log-dir "$task_tmp/$name.logs" --retry-delay 0 > "$task_tmp/$name.console" 2>&1; then :;else actual=$?;fi
 if ((actual != expected)); then cat "$task_tmp/$name.console";echo "FAIL $name expected=$expected got=$actual";exit 1;fi
}
run_case normal ok 0
[[ $(grep -c '^verify ' "$MOCK_TRACE") == 2 ]]
[[ -f $task_tmp/normal.logs/latest/votes_pre9/complete.json && -f $task_tmp/normal.logs/latest/votes_pre10/complete.json ]]
jq -e '.state=="complete"' "$task_tmp/normal.logs/latest/progress.json" >/dev/null
run_case retry transient 0
[[ $(grep -c '^collect votes_pre9 ' "$MOCK_TRACE") == 2 ]]
run_case disk disk 8
[[ $(grep -c '^collect ' "$MOCK_TRACE") == 1 ]]
! grep -q '^plan votes_pre10' "$MOCK_TRACE"
jq -e '.category=="storage_full" and .resume_start==9 and .stage=="collect.attempt-1"' "$task_tmp/disk.logs/latest/failure.json" >/dev/null
run_case status_failed status_exit 11
run_case status_bad status_bad 1
! grep -q '^verify ' "$MOCK_TRACE"
run_case verify_failed verify_exit 12
run_case verify_false verify_false 1
run_case wrong_count wrong_count 1
run_case invalid_json invalid_json 1
! grep -q '^plan votes_pre10' "$MOCK_TRACE"
# Always-transient retries stop at the configured maximum, preserving exit code.
sed 's/if \[\[ ! -e $MOCK_TRACE.once \]\]; then/if true; then/' "$task_tmp/project/bin/ethvis-collector" > "$task_tmp/always-transient"
chmod +x "$task_tmp/always-transient"
export MOCK_MODE=transient MOCK_TRACE=$task_tmp/exhausted.trace
code=0
bash "$runner" --start 9 --end 10 --collector "$task_tmp/always-transient" --log-dir "$task_tmp/exhausted.logs" --retry-delay 0 --collect-attempts 2 > "$task_tmp/exhausted.console" 2>&1 || code=$?
[[ $code == 7 && $(grep -c '^collect ' "$MOCK_TRACE") == 2 ]]
# Dry run doesn't execute a collector, read .env, or create session directories.
bash "$runner" --start 9 --end 10 --collector /does/not/exist --env /does/not/exist --log-dir "$task_tmp/dry.logs" --dry-run > "$task_tmp/dry.console"
[[ ! -e $task_tmp/dry.logs ]]
# TERM is forwarded to the active collector; no next batch may be planned.
export MOCK_MODE=sleeping MOCK_TRACE=$task_tmp/signal.trace
bash "$runner" --start 9 --end 10 --log-dir "$task_tmp/signal.logs" > "$task_tmp/signal.console" 2>&1 &
runner_pid=$!
for ((i=0;i<150;i++));do [[ -e $MOCK_TRACE.child ]] && break;sleep 0.05;done
[[ -e $MOCK_TRACE.child ]]
# A second automation can't start even with a different log directory.
code=0
bash "$runner" --start 9 --end 10 --log-dir "$task_tmp/second.logs" > "$task_tmp/second.console" 2>&1 || code=$?
[[ $code == 2 && ! -d $task_tmp/second.logs/latest ]]
kill -TERM "$runner_pid"
code=0;wait "$runner_pid" || code=$?
[[ $code == 143 ]]
child_pid=$(cat "$MOCK_TRACE.child")
! kill -0 "$child_pid" 2>/dev/null
jq -e '.category=="interrupted" and .resume_start==9' "$task_tmp/signal.logs/latest/failure.json" >/dev/null
! grep -q '^plan votes_pre10' "$MOCK_TRACE"
printf 'PASS: batch chaining, retry/exhaustion, fatal disk error, status/verify gates, JSON/count validation, dry run, single-instance lock and TERM forwarding\n'
