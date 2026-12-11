#!/usr/bin/env bash
# =============================================================================
# RexaEdge — runs ON the EC2 server, called by .github/workflows/deploy.yml.
#
# The GitHub runner builds the release and copies two files to /tmp:
#   /tmp/rexaedge-release-<sha>.tgz   backend + shared source (git archive)
#   /tmp/rexaedge-frontend-<sha>.tgz  built frontend (frontend/dist)
# The server needs no GitHub credentials. Secrets (backend/.env) and runtime
# data (backend/mock/*.json, logs) stay on the server and are never touched.
# =============================================================================
set -euo pipefail

DEPLOY_SHA="${DEPLOY_SHA:?DEPLOY_SHA is required}"
APP_DIR="${APP_DIR:-$HOME/SAP_APPLICATION_Final}"
WEB_ROOT="${WEB_ROOT:-/var/www/html}"
PM2_NAME="${PM2_NAME:-sap-backend}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:5000/api/health}"
BACKUP_DIR="$HOME/rexaedge-backups"
RELEASE_TGZ="/tmp/rexaedge-release-${DEPLOY_SHA}.tgz"
FRONTEND_TGZ="/tmp/rexaedge-frontend-${DEPLOY_SHA}.tgz"
STAGE_DIR="$(mktemp -d /tmp/rexaedge-stage-XXXXXX)"
trap 'rm -rf "$STAGE_DIR"' EXIT

echo "==> Deploying commit ${DEPLOY_SHA} to ${APP_DIR}"

# 1. Preflight: the backend refuses to start without ENCRYPTION_KEY, so stop here
#    instead of taking the site down. The key value is never printed.
if [ ! -f "$APP_DIR/backend/.env" ]; then
  echo "ERROR: $APP_DIR/backend/.env not found. Create it before deploying." >&2
  exit 1
fi
if ! grep -qE '^ENCRYPTION_KEY=.+' "$APP_DIR/backend/.env"; then
  echo "ERROR: ENCRYPTION_KEY is missing from backend/.env. The backend will not start without it." >&2
  echo "       If SAP passwords were saved before this release, set it to the key they were encrypted with." >&2
  exit 1
fi
for f in "$RELEASE_TGZ" "$FRONTEND_TGZ"; do
  [ -f "$f" ] || { echo "ERROR: release file $f is missing." >&2; exit 1; }
done
command -v rsync >/dev/null || { echo "ERROR: rsync is not installed (sudo apt-get install -y rsync)." >&2; exit 1; }

# 2. Back up the current code and web root (keeps the last 5)
mkdir -p "$BACKUP_DIR"
STAMP="$(date +%Y%m%d-%H%M%S)"
tar -czf "$BACKUP_DIR/app-${STAMP}.tgz" -C "$APP_DIR" \
  --exclude='node_modules' --exclude='.git' --exclude='logs' . 2>/dev/null || true
sudo tar -czf "$BACKUP_DIR/web-${STAMP}.tgz" -C "$WEB_ROOT" . 2>/dev/null || true
sudo chown "$(id -u):$(id -g)" "$BACKUP_DIR/web-${STAMP}.tgz" 2>/dev/null || true
ls -1t "$BACKUP_DIR"/app-*.tgz 2>/dev/null | tail -n +6 | xargs -r rm -f
ls -1t "$BACKUP_DIR"/web-*.tgz 2>/dev/null | tail -n +6 | xargs -r rm -f
echo "==> Backup saved: $BACKUP_DIR/app-${STAMP}.tgz"

# 3. Unpack the release and sync source into place, keeping server-only files
tar -xzf "$RELEASE_TGZ" -C "$STAGE_DIR"
for part in backend shared; do
  rsync -a --delete \
    --exclude='.env' --exclude='.env.*' \
    --exclude='node_modules/' \
    --exclude='mock/' \
    --exclude='logs/' \
    "$STAGE_DIR/$part/" "$APP_DIR/$part/"
done
echo "$DEPLOY_SHA" > "$APP_DIR/DEPLOYED_COMMIT"

# 4. Backend dependencies, exactly as locked
cd "$APP_DIR/backend"
npm ci --omit=dev --no-audit --no-fund

# 5. Restart the backend and wait until it answers
pm2 restart "$PM2_NAME" --update-env || pm2 start server.js --name "$PM2_NAME" --cwd "$APP_DIR/backend"
pm2 save
healthy=0
for i in $(seq 1 15); do
  if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then healthy=1; break; fi
  sleep 2
done
if [ "$healthy" -ne 1 ]; then
  echo "ERROR: backend did not become healthy at $HEALTH_URL. Recent logs:" >&2
  pm2 logs "$PM2_NAME" --lines 40 --nostream || true
  echo "Roll back by running the workflow with target_sha set to the previous commit," >&2
  echo "or restore $BACKUP_DIR/app-${STAMP}.tgz and restart $PM2_NAME." >&2
  exit 1
fi
echo "==> Backend healthy"

# 6. Frontend: replace the web root only after the backend is up
sudo rm -rf "${WEB_ROOT:?}"/*
sudo tar -xzf "$FRONTEND_TGZ" -C "$WEB_ROOT"
sudo nginx -t
sudo systemctl reload nginx

rm -f "$RELEASE_TGZ" "$FRONTEND_TGZ"
echo "==> Deployed ${DEPLOY_SHA} successfully"
