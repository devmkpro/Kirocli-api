#!/usr/bin/env bash
# Starts the local API in the background inside WSL and writes its output to api.log.
set -euo pipefail
local_dir="${XDG_DATA_HOME:-$HOME/.local/share}/kiro-api"
mkdir -p "$local_dir"
if curl -fsS http://127.0.0.1:${KIRO_API_PORT:-8080}/healthz >/dev/null 2>&1; then
  echo "Kiro API is already running"
  exit 0
fi
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
setsid nohup bash "$script_dir/start-local.sh" >"$local_dir/api.log" 2>&1 </dev/null &
for _ in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:${KIRO_API_PORT:-8080}/healthz >/dev/null 2>&1; then
    echo "Kiro API listening at ${KIRO_API_PORT:-8080} (log: $local_dir/api.log)"
    exit 0
  fi
  sleep 1
done
echo "Kiro API did not start; see $local_dir/api.log" >&2
tail -n 20 "$local_dir/api.log" >&2 || true
exit 1
