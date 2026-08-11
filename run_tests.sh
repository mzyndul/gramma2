#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

# The real server usually runs under supervisor with autorestart=true. A plain
# `kill -9` on port 8555 is futile — supervisor respawns it mid-test and the new
# process collides with the test mock server on 8555 (OSError: Address already in
# use). So stop the supervised server for the duration of the run and restart it
# afterwards (best-effort; no-op if supervisor isn't managing it).
supervised_gramma2=0
if command -v supervisorctl >/dev/null 2>&1 \
   && supervisorctl status gramma2 2>/dev/null | grep -q RUNNING; then
    supervised_gramma2=1
    echo "Stopping supervisor-managed gramma2 for the test run"
    supervisorctl stop gramma2 >/dev/null 2>&1 || true
fi

restart_supervised() {
    if [ "$supervised_gramma2" -eq 1 ]; then
        echo "Restarting supervisor-managed gramma2"
        supervisorctl start gramma2 >/dev/null 2>&1 || true
    fi
}
trap restart_supervised EXIT INT TERM

# Kill anything still holding port 8555 (stale test process, non-supervisor server, etc.)
if pid=$(lsof -ti:8555 2>/dev/null); then
    echo "Killing process(es) on port 8555: $pid"
    kill -9 $pid 2>/dev/null || true
    sleep 1
fi

# Activate venv
source .venv/bin/activate

# Run tests — pass any extra args through (e.g., -k "slack_like", -x, -v).
# Not `exec` so the EXIT trap above can restart the supervised server afterwards.
python3 -m pytest tests/ -v "$@"
