#!/usr/bin/env bash
# Pull-based update: fetch, build, back up DB, restart. Usage: sudo bash scripts/update-linux.sh [git-ref]
set -euo pipefail
APP_DIR=/opt/zavio-mini
DATA_DIR=/var/lib/zavio-mini
REF="${1:-main}"
[[ $EUID -eq 0 ]] || { echo "Run as root (sudo)." >&2; exit 1; }

sudo -u zavio -H bash -c "
  set -e; cd '$APP_DIR'
  git fetch --tags origin
  git checkout '$REF'
  git pull --ff-only origin '$REF' || true
  HOME='$DATA_DIR' npm ci --no-audit --no-fund
  npm run build
  npm prune --omit=dev
"
# Consistent pre-update backup (the service also backs up before any pending migration).
sudo -u zavio -H bash -c "set -a; . /etc/zavio-mini/zavio-mini.env; set +a; \
  DATABASE_URL=$DATA_DIR/zavio-mini.db BACKUP_DIR=$DATA_DIR/backups node $APP_DIR/dist/cli/backup.js pre-update" \
  || echo "warning: backup skipped (first install?)"
install -m 0644 "$APP_DIR/deploy/systemd/zavio-mini.service" /etc/systemd/system/zavio-mini.service
systemctl daemon-reload
systemctl restart zavio-mini   # restart never clears an emergency stop
sleep 3
systemctl --no-pager status zavio-mini | head -5
curl -fsS http://127.0.0.1:8787/status | jq '{status, mode, version}'
