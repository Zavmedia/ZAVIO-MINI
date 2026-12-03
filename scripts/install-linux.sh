#!/usr/bin/env bash
# ZAVIO Mini — first-time install on Ubuntu 22.04/24.04 (x86_64 or aarch64 / Oracle Ampere).
# Idempotent: safe to re-run. Usage: sudo bash scripts/install-linux.sh [git-ref]
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/Zavmedia/ZAVIO-MINI.git}"
REF="${1:-main}"
APP_DIR=/opt/zavio-mini
DATA_DIR=/var/lib/zavio-mini
CONF_DIR=/etc/zavio-mini
NODE_MAJOR="${NODE_MAJOR:-24}"

[[ $EUID -eq 0 ]] || { echo "Run as root (sudo)." >&2; exit 1; }
command -v apt-get >/dev/null || { echo "This script targets Ubuntu/Debian." >&2; exit 1; }

echo "==> System packages"
apt-get update -y
apt-get install -y ca-certificates curl gnupg git build-essential python3 sqlite3 age chrony jq

echo "==> Node.js ${NODE_MAJOR} LTS"
if ! command -v node >/dev/null || [[ "$(node -v | cut -d. -f1 | tr -d v)" -lt 22 ]]; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update -y && apt-get install -y nodejs
fi
node -v

echo "==> Service user"
id zavio >/dev/null 2>&1 || useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin zavio

echo "==> Directories"
install -d -o zavio -g zavio -m 0700 "$DATA_DIR" "$DATA_DIR/backups"
install -d -o root -g zavio -m 0750 "$CONF_DIR"

echo "==> Code (${REF})"
if [[ -d "$APP_DIR/.git" ]]; then
  git -C "$APP_DIR" fetch --tags origin && git -C "$APP_DIR" checkout "$REF" && git -C "$APP_DIR" pull --ff-only || true
else
  git clone --branch "$REF" "$REPO_URL" "$APP_DIR"
fi
chown -R zavio:zavio "$APP_DIR"
sudo -u zavio -H bash -c "cd '$APP_DIR' && HOME='$DATA_DIR' npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev"

echo "==> Configuration"
if [[ ! -f "$CONF_DIR/zavio-mini.env" ]]; then
  install -o root -g zavio -m 0640 "$APP_DIR/.env.example" "$CONF_DIR/zavio-mini.env"
  echo "   Created $CONF_DIR/zavio-mini.env — fill in your tokens and IDs."
fi

echo "==> systemd + journald"
install -m 0644 "$APP_DIR/deploy/systemd/zavio-mini.service" /etc/systemd/system/zavio-mini.service
install -d /etc/systemd/journald.conf.d
install -m 0644 "$APP_DIR/deploy/journald-zavio.conf" /etc/systemd/journald.conf.d/zavio.conf
systemctl restart systemd-journald
systemctl daemon-reload
systemctl enable chrony >/dev/null 2>&1 || true

cat <<MSG

Installed. Next steps:
  1. sudo nano $CONF_DIR/zavio-mini.env        # add tokens + your numeric user IDs
  2. sudo systemctl enable --now zavio-mini
  3. systemctl status zavio-mini ; curl -s http://127.0.0.1:8787/status | jq
  4. journalctl -u zavio-mini -f
MSG
