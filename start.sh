#!/usr/bin/env bash
set -euo pipefail

# Enforce owner-only permissions on all newly created files/dirs (secrets, vault, logs, lockfile)
umask 077

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
URL="http://127.0.0.1:3456"
DATA_DIR="$SCRIPT_DIR/data"
LOG_DIR="$SCRIPT_DIR/logs"
PID_FILE="$DATA_DIR/.server.pid"
LOCK_FILE="$DATA_DIR/.start.lock"

NO_BROWSER=0
HAS_RUN_JOB=0
RUN_JOB_ID=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-browser)
      NO_BROWSER=1
      shift
      ;;
    --run-job)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "ERROR: --run-job requires a job ID." >&2
        exit 1
      fi
      HAS_RUN_JOB=1
      RUN_JOB_ID="$2"
      NO_BROWSER=1
      shift 2
      ;;
    --run-job=*)
      HAS_RUN_JOB=1
      RUN_JOB_ID="${1#--run-job=}"
      NO_BROWSER=1
      shift
      ;;
    *)
      shift
      ;;
  esac
done

is_valid_job_id() {
  local LC_ALL=C
  [[ "$1" =~ ^[A-Za-z0-9_-]{3,40}$ ]]
}

if [[ "$HAS_RUN_JOB" -eq 1 ]]; then
  if ! is_valid_job_id "$RUN_JOB_ID"; then
    echo "ERROR: Invalid --run-job ID '$RUN_JOB_ID' (must match ^[A-Za-z0-9_-]{3,40}$)." >&2
    exit 1
  fi
fi

open_browser() {
  if [[ "$NO_BROWSER" -eq 1 ]]; then
    return 0
  fi
  if command -v xdg-open >/dev/null 2>&1; then
    nohup xdg-open "$URL" >/dev/null 2>&1 &
  fi
}

is_http_ready() {
  if command -v curl >/dev/null 2>&1; then
    local body
    body="$(curl -fsS --max-time 1 "$URL/api/state" 2>/dev/null || true)"
    [[ "$body" == *'"timedSells"'* ]] && return 0
  fi
  return 1
}

is_pid_running() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(head -n 1 "$PID_FILE" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null; then
      if [[ -r "/proc/$pid/cmdline" ]]; then
        local cmdline
        cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
        [[ "$cmdline" == *node* && "$cmdline" == *server.js* ]] && return 0
      else
        return 0
      fi
    fi
  fi
  return 1
}

is_running() {
  is_http_ready && return 0
  is_pid_running && return 0
  return 1
}

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js (v18+) is required. Install Node.js and try again." >&2
  exit 1
fi

mkdir -p "$LOG_DIR" "$DATA_DIR"
chmod 700 "$DATA_DIR" "$LOG_DIR"

# Scheduled timed-sell run (headless foreground so systemd/cron tracks completion)
if [[ "$HAS_RUN_JOB" -eq 1 ]]; then
  cd "$SCRIPT_DIR"
  exec node src/server.js --run-job "$RUN_JOB_ID"
fi

# Prevent concurrent start races using flock if available
HAVE_FLOCK=0
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -w 5 9; then
    echo "Another Steam Auto-Seller startup is already in progress." >&2
    exit 1
  fi
  HAVE_FLOCK=1
fi

cleanup_lock() {
  if [[ "$HAVE_FLOCK" -eq 1 ]]; then
    flock -u 9 2>/dev/null || true
    exec 9>&- 2>/dev/null || true
    HAVE_FLOCK=0
  fi
}
trap cleanup_lock EXIT

# Single-instance check: if already running, just open the dashboard
if is_running; then
  echo "Steam Auto-Seller is already running at $URL"
  cleanup_lock
  open_browser
  exit 0
fi

# Rotate logs/server.log if > 5 MB
LOG_FILE="$LOG_DIR/server.log"
if [[ -f "$LOG_FILE" ]]; then
  LOG_SIZE="$(wc -c < "$LOG_FILE" 2>/dev/null | tr -d '[:space:]' || echo 0)"
  if [[ "$LOG_SIZE" =~ ^[0-9]+$ && "$LOG_SIZE" -gt 5242880 ]]; then
    mv -f "$LOG_FILE" "$LOG_DIR/server.log.1" 2>/dev/null || true
  fi
fi

# Background supervisor loop (supports rate-limited exit code 42 in-app update restarts)
nohup bash -c '
  umask 077
  cd "$1"
  restart_times=()
  while true; do
    node src/server.js >>"$2/server.log" 2>&1 &
    CHILD_PID=$!
    printf "%s\n" "$CHILD_PID" > "$3"
    chmod 600 "$3" 2>/dev/null || true
    CODE=0
    wait "$CHILD_PID" || CODE=$?
    if [[ -f "$3" ]]; then
      CUR_PID="$(head -n 1 "$3" 2>/dev/null | tr -d "[:space:]" || true)"
      if [[ "$CUR_PID" == "$CHILD_PID" ]]; then
        rm -f "$3"
      fi
    fi
    if [[ "$CODE" -ne 42 ]]; then
      exit "$CODE"
    fi
    now="$(date +%s)"
    recent=()
    for ts in "${restart_times[@]+"${restart_times[@]}"}"; do
      if [[ $((now - ts)) -lt 60 ]]; then
        recent+=("$ts")
      fi
    done
    if [[ "${#recent[@]}" -ge 3 ]]; then
      printf "[SUPERVISOR] Exceeded 3 exit-42 restarts in 60s; stopping.\n" >>"$2/server.log"
      exit 1
    fi
    recent+=("$now")
    restart_times=("${recent[@]}")
    sleep 1
  done
' _ "$SCRIPT_DIR" "$LOG_DIR" "$PID_FILE" >/dev/null 2>&1 &
SUPERVISOR_PID=$!

# Wait briefly for the local server to come up, verifying child stays alive
for _ in $(seq 1 30); do
  if is_http_ready; then
    echo "Steam Auto-Seller started at $URL"
    cleanup_lock
    open_browser
    exit 0
  fi
  if ! kill -0 "$SUPERVISOR_PID" 2>/dev/null; then
    echo "ERROR: Steam Auto-Seller exited immediately during startup. See $LOG_FILE for details:" >&2
    if [[ -f "$LOG_FILE" ]]; then
      tail -n 12 "$LOG_FILE" >&2 || true
    fi
    exit 1
  fi
  sleep 0.3
done

if is_pid_running; then
  echo "Steam Auto-Seller is still starting up. Open $URL in your browser shortly (logs: $LOG_FILE)."
else
  echo "ERROR: Steam Auto-Seller failed to start cleanly. Check $LOG_FILE." >&2
  exit 1
fi
