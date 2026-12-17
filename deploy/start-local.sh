#!/usr/bin/env bash
set -euo pipefail
umask 077

project_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
local_dir="${XDG_DATA_HOME:-$HOME/.local/share}/kiro-api"
runtime_dir="$local_dir/runtime"
kiro_path="$runtime_dir/.local/bin/kiro-cli"
mkdir -p "$runtime_dir"

if [[ ! -x "$kiro_path" ]]; then
  installer=$(mktemp)
  trap 'rm -f -- "$installer"' EXIT
  curl -fsSL https://cli.kiro.dev/install -o "$installer"
  (cd "$runtime_dir" && HOME="$runtime_dir" bash "$installer" --no-modify-path </dev/null)
  rm -f -- "$installer"
  trap - EXIT
fi

for account in aws kiro; do
  if [[ ! -s "$local_dir/$account.token" ]]; then
    token=$(node -p "require('node:crypto').randomBytes(32).toString('hex')")
    (set -o noclobber; printf '%s\n' "$token" > "$local_dir/$account.token")
  fi
done

export GATEWAY_TOKEN_AWS="$(<"$local_dir/aws.token")"
export GATEWAY_TOKEN_KIRO="$(<"$local_dir/kiro.token")"
export KIRO_API_STATE_DIR="$local_dir/profiles"
export KIRO_API_CLI="$kiro_path"
export KIRO_API_PROFILES="$project_dir/profiles.json"
exec node "$project_dir/server.mjs"
