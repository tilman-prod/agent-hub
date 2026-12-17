#!/usr/bin/env bash
# Agent Hub: one-command install of the hub server on the agent's machine.
# Usage: bash install.sh "Agent name" [public_url]
#   public_url: how the phone reaches this server, e.g. https://hub.example.com (if you put HTTPS in front).
#               Default: http://<public IP>:<port>
# Re-running is safe: keys stay the same, the service is restarted. New keys: rm ~/.agent-hub/hub.env first.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="${1:-${AGENT_NAME:-Agent}}"
DATA="${HUB_DATA:-$HOME/.agent-hub}"
ENVF="$DATA/hub.env"
PORT="${HUB_PORT:-8790}"

command -v node >/dev/null || { echo "Node.js 18+ is required: install it first (e.g. curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt-get install -y nodejs)"; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || { echo "Node.js 18+ is required, found $(node -v)"; exit 1; }

mkdir -p "$DATA" && chmod 700 "$DATA"
if [ ! -f "$ENVF" ]; then
  gen() { node -e 'console.log(require("crypto").randomBytes(24).toString("base64url"))'; }
  { echo "APP_TOKEN=$(gen)"; echo "AGENT_TOKEN=$(gen)"; echo "HUB_PORT=$PORT"; echo "HUB_HOST=0.0.0.0"; echo "AGENT_NAME=$NAME"
    echo "# optional: speech-to-text for voice notes (one of them)"; echo "# GROQ_API_KEY="; echo "# OPENAI_API_KEY="; echo "# STT_LANGUAGE=ru"; } > "$ENVF"
else
  sed -i "s/^AGENT_NAME=.*/AGENT_NAME=$NAME/" "$ENVF"
fi
chmod 600 "$ENVF"
PORT="$(grep -E '^HUB_PORT=' "$ENVF" | cut -d= -f2)"

# service: systemd (user unit, or system unit when root), otherwise nohup
NODE="$(command -v node)"
if command -v systemctl >/dev/null && [ -d /run/systemd/system ]; then
  if [ "$(id -u)" = 0 ]; then
    cat > /etc/systemd/system/agent-hub.service <<EOF
[Unit]
Description=Agent Hub server
After=network-online.target
[Service]
Environment=HUB_DATA=$DATA
ExecStart=$NODE $DIR/server/hub.mjs
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload && systemctl enable --now agent-hub >/dev/null 2>&1 && systemctl restart agent-hub
  else
    mkdir -p "$HOME/.config/systemd/user"
    cat > "$HOME/.config/systemd/user/agent-hub.service" <<EOF
[Unit]
Description=Agent Hub server
[Service]
Environment=HUB_DATA=$DATA
ExecStart=$NODE $DIR/server/hub.mjs
Restart=always
RestartSec=3
[Install]
WantedBy=default.target
EOF
    loginctl enable-linger "$(id -un)" 2>/dev/null || true
    systemctl --user daemon-reload && systemctl --user enable --now agent-hub >/dev/null 2>&1 && systemctl --user restart agent-hub
  fi
else
  pkill -f "$DIR/server/hub.mjs" 2>/dev/null || true
  HUB_DATA="$DATA" nohup "$NODE" "$DIR/server/hub.mjs" >> "$DATA/hub.out" 2>&1 &
  echo "(no systemd: started with nohup, add it to autostart yourself)"
fi
sleep 1.5
curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null && echo "hub server: running on port $PORT" || { echo "hub server did not start, see $DATA/hub.log"; exit 1; }

# daily self-update from GitHub (only for a git clone)
if [ -d "$DIR/.git" ] && command -v systemctl >/dev/null && [ -d /run/systemd/system ]; then
  if [ "$(id -u)" = 0 ]; then U=/etc/systemd/system; SC=""; else U="$HOME/.config/systemd/user"; SC="--user"; fi
  printf '[Unit]\nDescription=Agent Hub update\n[Service]\nType=oneshot\nExecStart=%s/update.sh\n' "$DIR" > "$U/agent-hub-update.service"
  printf '[Unit]\nDescription=Agent Hub daily update\n[Timer]\nOnCalendar=*-*-* 05:17\nPersistent=true\n[Install]\nWantedBy=timers.target\n' > "$U/agent-hub-update.timer"
  systemctl $SC daemon-reload && systemctl $SC enable --now agent-hub-update.timer >/dev/null 2>&1 && echo "auto-update: daily from GitHub"
fi

# open the port if ufw is active
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then ufw allow "$PORT"/tcp >/dev/null 2>&1 || sudo ufw allow "$PORT"/tcp >/dev/null 2>&1 || true; fi

# MCP channel for Claude Code
if [ -z "${HUB_NO_MCP:-}" ] && command -v claude >/dev/null; then
  claude mcp remove hub -s user >/dev/null 2>&1 || true
  claude mcp add hub -s user -e HUB_DATA="$DATA" -- "$NODE" "$DIR/server/mcp.mjs" >/dev/null 2>&1 && echo "Claude Code: MCP server \"hub\" added (user scope)" || echo "Claude Code: add the MCP server by hand, see AGENT.md"
fi

URL="${2:-${PUBLIC_URL:-}}"
if [ -z "$URL" ]; then
  IP="$(curl -fsS -4 --max-time 5 https://api.ipify.org 2>/dev/null || curl -fsS -4 --max-time 5 https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')"
  URL="http://$IP:$PORT"
fi
URL="${URL%/}"
KEY="$(grep -E '^APP_TOKEN=' "$ENVF" | cut -d= -f2)"
echo "$URL" > "$DATA/public_url"
echo
echo "CONNECT LINK (send it to your owner privately, it is the password to the app):"
echo "$URL/#k=$KEY"
echo
echo "Check from outside: curl $URL/health  -> {\"ok\":true,...}"
