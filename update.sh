#!/usr/bin/env bash
# Agent Hub: pull the latest version from GitHub and restart the hub server if anything changed.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; cd "$DIR"
[ -d .git ] || { echo "not a git clone: git clone https://github.com/tilman-prod/agent-hub ~/agent-hub"; exit 1; }
OLD="$(git rev-parse HEAD)"; git pull -q --ff-only; NEW="$(git rev-parse HEAD)"
[ "$OLD" = "$NEW" ] && { echo "up to date"; exit 0; }
echo "updated $OLD -> $NEW"
if [ "$(id -u)" = 0 ] && systemctl list-unit-files agent-hub.service >/dev/null 2>&1; then systemctl restart agent-hub
elif systemctl --user list-unit-files agent-hub.service >/dev/null 2>&1; then systemctl --user restart agent-hub
else pkill -f "$DIR/server/hub.mjs" || true; HUB_DATA="${HUB_DATA:-$HOME/.agent-hub}" nohup node "$DIR/server/hub.mjs" >> "${HUB_DATA:-$HOME/.agent-hub}/hub.out" 2>&1 & fi
