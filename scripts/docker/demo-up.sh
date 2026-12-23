#!/usr/bin/env bash
# Starts the local demo stack in the background and returns when the web app and every service answer.
# Usage: demo-up.sh <log file> [options of demo/start.mjs]. Used by CI; interactive use is `pnpm demo`.
# Stop it with: kill -INT <process id printed at the end>
set -euo pipefail
cd "$(dirname "$0")/../.."
log="${1:?log file}"
shift
timeout="${DEMO_TIMEOUT_SECONDS:-1200}"
# start.mjs writes this file last, after its own health checks, and removes it when it stops.
ready=demo/.state/env.json
rm -f "$ready"
nohup node demo/start.mjs "$@" >"$log" 2>&1 &
pid=$!
end=$((SECONDS + timeout))
until [ -f "$ready" ]; do
  if ! kill -0 "$pid" 2>/dev/null; then echo "The demo stack stopped" >&2; tail -n 100 "$log" >&2; exit 1; fi
  if [ "$SECONDS" -ge "$end" ]; then echo "The demo stack is not ready after ${timeout}s" >&2; tail -n 100 "$log" >&2; kill -INT "$pid"; exit 1; fi
  sleep 2
done
cat "$log"
echo "Demo process id: $pid"
