#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
URL="http://127.0.0.1:3456"
LOG_DIR="$SCRIPT_DIR/logs"
PID_FILE="$SCRIPT_DIR/data/.server.pid"

NO_BROWSER=0
RUN_JOB_ID=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-browser)
      NO_BROWSER=1
      shift
      ;;
    --run-job)
      RUN_JOB_ID="${2:-}"
      NO_BROWSER=1
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

open_browser() {
  if [[ "$NO_BROWSER" -eq 1 ]]; then
    return 0
  fi
  if command -v xdg-open >/dev/null 2>&1; then
    nohup xdg-open "$URL" >/dev/null 2>&1 &
  fi
}

is_running() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 1 "$URL/api/state" >/dev/null 2>&1 && return 0
  fi
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js (v18+) is required. Install Node.js and try again." >&2
  exit 1
fi

# Scheduled timed-sell run (headless foreground so systemd/cron tracks completion)
if [[ -n "$RUN_JOB_ID" ]]; then
  cd "$SCRIPT_DIR"
  exec node src/server.js --run-job "$RUN_JOB_ID"
fi

# Single-instance check: if already running, just open the dashboard
if is_running; then
  echo "Steam Auto-Seller is already running at $URL"
  open_browser
  exit 0
fi

mkdir -p "$LOG_DIR" "$SCRIPT_DIR/data"

# Background supervisor loop (supports exit code 42 in-app update restarts)
nohup bash -c '
  cd "$1"
  while true; do
    node src/server.js >>"$2/server.log" 2>&1 &
    CHILD_PID=$!
    echo "$CHILD_PID" > "$3"
    wait "$CHILD_PID"
    CODE=$?
    rm -f "$3"
    if [[ "$CODE" -ne 42 ]]; then
      break
    fi
    sleep 1
  done
' _ "$SCRIPT_DIR" "$LOG_DIR" "$PID_FILE" >/dev/null 2>&1 &

# Wait briefly for the local server to come up, then open the dashboard
for _ in $(seq 1 25); do
  if is_running; then
    echo "Steam Auto-Seller started at $URL"
    open_browser
    exit 0
  fi
  sleep 0.3
done

echo "Steam Auto-Seller launched. Open $URL in your browser (logs: $LOG_DIR/server.log)."
open_browser
