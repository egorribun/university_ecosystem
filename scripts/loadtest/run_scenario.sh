#!/usr/bin/env bash
# Run one ws-hub load scenario against a disposable Compose project and stop cleanly.
#
#   scripts/loadtest/run_scenario.sh --scenario steady_fanout --profile smoke \
#       --run-id smoke1 --project ue-wsload-base --sequence 1
#
# The stack (a Compose project named ue-wsload-<label>; default ue-wsload-<run id>)
# must already be up with
# tests/performance/ws_load/compose.metrics.yml layered last. Required
# environment: API_BASE_URL, WS_URL, WS_LOAD_METRICS_URL and
# WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION=I_UNDERSTAND_SYNTHETIC_DATA.
# WS_LOAD_SOURCE_IPS (comma-separated, also given to k6 --local-ips) is needed
# only by profiles that declare more than one source IP. The three URLs must name
# the local stand (localhost, 127.0.0.0/8 or [::1]); proxy variables are dropped.
#
# What this script starts, it stops: k6 and the metrics sampler are ended by
# process id, the fixture directory (access tokens) is deleted, and with
# --teardown the Compose project is removed with its volumes (--teardown-only
# does just that for a project left running). The hub restart of the
# reconnect scenario restarts only that project's ws-hub container. It never
# touches another project, container or volume.
set -euo pipefail

SCENARIO=""
PROFILE="smoke"
RUN_ID=""
PROJECT=""
SEQUENCE=1
OUT_ROOT="artifacts/performance/ws-load"
TEARDOWN=0
TEARDOWN_ONLY=0
DRY_RUN=0
STACK_ARGS=()

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
  exit 2
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --scenario) SCENARIO="${2:?}"; shift 2 ;;
    --profile) PROFILE="${2:?}"; shift 2 ;;
    --run-id) RUN_ID="${2:?}"; shift 2 ;;
    --project) PROJECT="${2:?}"; shift 2 ;;
    --sequence) SEQUENCE="${2:?}"; shift 2 ;;
    --out-root) OUT_ROOT="${2:?}"; shift 2 ;;
    --stack) STACK_ARGS+=(--stack "${2:?}"); shift 2 ;;
    --teardown) TEARDOWN=1; shift ;;
    --teardown-only) TEARDOWN_ONLY=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h | --help) usage ;;
    *) die "unknown argument $1" ;;
  esac
done

if [ -n "$RUN_ID" ]; then
  [[ "$RUN_ID" =~ ^[A-Za-z0-9_-]{1,32}$ ]] || die "--run-id must be 1-32 characters of letters, digits, _ or -"
  [ -n "$PROJECT" ] || PROJECT="ue-wsload-$(printf '%s' "$RUN_ID" | tr '[:upper:]' '[:lower:]')"
fi
[[ "$SEQUENCE" =~ ^[0-9]+$ ]] || die "--sequence must be an integer"
[[ "$PROJECT" =~ ^ue-wsload-[a-z0-9_-]{1,32}$ ]] || die "the Compose project must be named ue-wsload-<label> (pass --project or --run-id)"

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

teardown_project() {
  # Scoped to this run's project; `down` needs no compose files or variables.
  docker compose -p "$PROJECT" down --volumes --remove-orphans
}

if [ "$TEARDOWN_ONLY" -eq 1 ]; then
  teardown_project
  exit 0
fi

[ -n "$SCENARIO" ] || die "--scenario is required"
[ -n "$RUN_ID" ] || die "--run-id is required"
PY=(uv run --frozen --no-sync python -m scripts.loadtest)
[ -n "${LOADTEST_PYTHON:-}" ] && PY=("$LOADTEST_PYTHON" -m scripts.loadtest)

to_native() {
  if command -v cygpath > /dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi
}

# Resolve the scenario once; every number below comes from profiles.json.
PLAN_VUS=0 PLAN_RUN_MS=0 PLAN_RESTART_AT_MS=0 PLAN_PRE_PROBE_S=0 PLAN_POST_PROBE_S=0
PLAN_PROBE_MAX_S=0 PLAN_K6_MAX_S=0 PLAN_SOURCE_IPS=1
PLAN_OUT="$("${PY[@]}" plan --scenario "$SCENARIO" --profile "$PROFILE" --run-id "$RUN_ID" --shell)"
while IFS='=' read -r key value; do
  value="${value%$'\r'}" # Python on Windows ends lines with CRLF
  [[ "$key" =~ ^PLAN_[A-Z0-9_]+$ ]] || die "unexpected plan key"
  [[ "$value" =~ ^[0-9]+$ ]] || die "plan value $key is not an integer"
  printf -v "$key" '%s' "$value"
done <<< "$PLAN_OUT"

# Refuse a bad --stack now; the report reads it only after the run.
"${PY[@]}" stack ${STACK_ARGS[@]+"${STACK_ARGS[@]}"} > /dev/null

if [ "$DRY_RUN" -eq 1 ]; then
  printf 'dry run: nothing is started or written\n'
  printf 'project: %s\n' "$PROJECT"
  printf 'virtual users: %s, nominal run: %s s, source IPs: %s\n' "$PLAN_VUS" "$((PLAN_RUN_MS / 1000))" "$PLAN_SOURCE_IPS"
  printf 'steps: seed, probe %s s before k6, k6 run ws_load.js, probe %s s after, report, cleanup\n' "$PLAN_PRE_PROBE_S" "$PLAN_POST_PROBE_S"
  [ "$PLAN_RESTART_AT_MS" -gt 0 ] && printf 'hub restart %s ms after the scenario starts\n' "$PLAN_RESTART_AT_MS"
  exit 0
fi

: "${API_BASE_URL:?API_BASE_URL is required}"
: "${WS_URL:?WS_URL is required}"
: "${WS_LOAD_METRICS_URL:?WS_LOAD_METRICS_URL is required}"
# Only the local stand is ever loaded, and never through a proxy.
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
"${PY[@]}" targets --api-base-url "$API_BASE_URL" --ws-url "$WS_URL" \
  --metrics-url "$WS_LOAD_METRICS_URL"
[ "${WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION:-}" = "I_UNDERSTAND_SYNTHETIC_DATA" ] ||
  die "set WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION=I_UNDERSTAND_SYNTHETIC_DATA for a disposable project"
if [ "$PLAN_SOURCE_IPS" -gt 1 ] && [ -z "${WS_LOAD_SOURCE_IPS:-}" ]; then
  die "this profile needs WS_LOAD_SOURCE_IPS with at least $PLAN_SOURCE_IPS addresses"
fi
command -v k6 > /dev/null 2>&1 || die "k6 is not on PATH"
K6_VERSION="$(k6 version 2>&1 | sed -n 1p | tr -d '\r\n' | tr -c 'A-Za-z0-9._ /()+-' '_')"

COMMIT="$(git rev-parse HEAD)"
TREE_CLEAN=false
[ -z "$(git status --porcelain --untracked-files=no)" ] && TREE_CLEAN=true

RUN_DIR="$OUT_ROOT/$RUN_ID"
[ ! -e "$RUN_DIR" ] || die "$RUN_DIR already exists; use a fresh --run-id"
mkdir -p "$RUN_DIR"
PRIVATE_DIR="$(mktemp -d)"
chmod 700 "$PRIVATE_DIR"
FIXTURE="$PRIVATE_DIR/fixture.json"
STOP_FILE="$PRIVATE_DIR/probe.stop"

K6_PID=""
PROBE_PID=""

stop_pid() {
  # Stop a process this script started: TERM, wait up to 20 s, then KILL.
  local pid="$1"
  [ -n "$pid" ] || return 0
  kill -0 "$pid" 2> /dev/null || return 0
  kill "$pid" 2> /dev/null || true
  for _ in $(seq 1 20); do
    kill -0 "$pid" 2> /dev/null || return 0
    sleep 1
  done
  kill -9 "$pid" 2> /dev/null || true
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  stop_pid "$K6_PID"
  : > "$STOP_FILE" 2> /dev/null || true
  stop_pid "$PROBE_PID"
  rm -rf "$PRIVATE_DIR"
  if [ "$TEARDOWN" -eq 1 ]; then
    teardown_project || printf 'warning: teardown of %s failed\n' "$PROJECT" >&2
  else
    printf 'stack %s is still running; remove it with: %s --project %s --teardown-only\n' "$PROJECT" "$0" "$PROJECT" >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"${PY[@]}" plan --scenario "$SCENARIO" --profile "$PROFILE" --run-id "$RUN_ID" --out "$RUN_DIR/plan.json"
"${PY[@]}" seed --plan "$RUN_DIR/plan.json" --api-base-url "$API_BASE_URL" --out "$FIXTURE"

"${PY[@]}" probe --url "$WS_LOAD_METRICS_URL" --interval 5 --out "$RUN_DIR/probe.jsonl" \
  --stop-file "$STOP_FILE" --max-seconds "$PLAN_PROBE_MAX_S" > /dev/null &
PROBE_PID=$!
sleep "$PLAN_PRE_PROBE_S"

K6_ARGS=(run --include-system-env-vars=false --no-usage-report --max-redirects 0
  -e "API_BASE_URL=$API_BASE_URL" -e "WS_URL=$WS_URL"
  -e "WS_LOAD_CONFIG=$(to_native "$RUN_DIR/plan.json")"
  -e "WS_LOAD_FIXTURE=$(to_native "$FIXTURE")"
  -e "WS_LOAD_SUMMARY=$(to_native "$RUN_DIR/summary.json")"
  -e "WS_LOAD_COMPOSE_PROJECT=$PROJECT"
  -e "WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION=$WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION"
  -e "WS_LOAD_SOURCE_IPS=${WS_LOAD_SOURCE_IPS:-}")
[ -n "${WS_LOAD_SOURCE_IPS:-}" ] && K6_ARGS+=("--local-ips=$WS_LOAD_SOURCE_IPS")
K6_ARGS+=("$(to_native "$REPO_ROOT/tests/performance/ws_load/ws_load.js")")

k6 "${K6_ARGS[@]}" > "$RUN_DIR/k6.log" 2>&1 &
K6_PID=$!

SCENARIO_STARTED_AT=0
for _ in $(seq 1 180); do
  if grep -q 'WS_LOAD_STARTED' "$RUN_DIR/k6.log" 2> /dev/null; then
    SCENARIO_STARTED_AT="$(date +%s)"
    break
  fi
  kill -0 "$K6_PID" 2> /dev/null || break
  sleep 1
done
[ "$SCENARIO_STARTED_AT" -gt 0 ] || die "k6 did not start the scenario; see $RUN_DIR/k6.log"

restart_hub() {
  # Restart only this project's ws-hub container, found by its Compose labels.
  local hub
  hub="$(docker ps --quiet \
    --filter "label=com.docker.compose.project=$PROJECT" \
    --filter "label=com.docker.compose.service=ws-hub")"
  [ -n "$hub" ] || die "no ws-hub container in project $PROJECT"
  HUB_RESTART_STARTED_AT="$(date +%s)"
  docker restart "$hub" > /dev/null
  HUB_RESTARTED_AT="$(date +%s)"
  printf '%s\n' "$HUB_RESTARTED_AT" > "$RUN_DIR/hub_restarted_at"
}

# One loop owns the run: the optional hub restart and the hard time limit.
LOOP_STARTED=$SECONDS
RESTARTED=0
HUB_RESTART_STARTED_AT=0
HUB_RESTARTED_AT=0
while kill -0 "$K6_PID" 2> /dev/null; do
  ELAPSED=$((SECONDS - LOOP_STARTED))
  if [ "$PLAN_RESTART_AT_MS" -gt 0 ] && [ "$RESTARTED" -eq 0 ] &&
    [ "$ELAPSED" -ge "$((PLAN_RESTART_AT_MS / 1000))" ]; then
    restart_hub
    RESTARTED=1
  fi
  if [ "$ELAPSED" -ge "$PLAN_K6_MAX_S" ]; then
    printf 'k6 exceeded its time limit of %s s; stopping it\n' "$PLAN_K6_MAX_S" >&2
    stop_pid "$K6_PID"
    break
  fi
  sleep 1
done
K6_RC=0
wait "$K6_PID" || K6_RC=$?
K6_PID=""
K6_ENDED_AT="$(date +%s)"

sleep "$PLAN_POST_PROBE_S"
: > "$STOP_FILE"
wait "$PROBE_PID" || true
PROBE_PID=""

printf '{"scenario_started_at":%s,"k6_ended_at":%s,"k6_exit_code":%s,"hub_restart_started_at":%s,"hub_restarted_at":%s}\n' \
  "$SCENARIO_STARTED_AT" "$K6_ENDED_AT" "$K6_RC" \
  "$HUB_RESTART_STARTED_AT" "$HUB_RESTARTED_AT" > "$RUN_DIR/run.json"
# Exit 99 means a k6 threshold failed; the report applies the same rules itself.
if [ "$K6_RC" -ne 0 ] && [ "$K6_RC" -ne 99 ]; then
  die "k6 exited with $K6_RC; see $RUN_DIR/k6.log"
fi

REPORT_RC=0
"${PY[@]}" report --plan "$RUN_DIR/plan.json" --summary "$RUN_DIR/summary.json" \
  --run "$RUN_DIR/run.json" --probe "$RUN_DIR/probe.jsonl" --out-dir "$RUN_DIR" \
  --commit "$COMMIT" --tree-clean "$TREE_CLEAN" --sequence "$SEQUENCE" \
  --k6-version "$K6_VERSION" ${STACK_ARGS[@]+"${STACK_ARGS[@]}"} || REPORT_RC=$?
printf 'results: %s\n' "$RUN_DIR"
[ "$REPORT_RC" -eq 0 ] || exit "$REPORT_RC"
