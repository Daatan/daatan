#!/bin/bash
# The on-box half of .github/workflows/deploy-gcp.yml (Daatan/platform#71): the same steps the
# AWS deploy sends over SSM (deploy.yml "Deploy to Staging (SSM)"), for a Google Compute Engine
# VM with no AWS credentials. The workflow unpacks the deploy files into /home/ubuntu/app and
# runs this as root over IAP + OS Login:
#
#   sudo env HOME=/home/ubuntu bash /home/ubuntu/app/infra/gcp/deploy-on-vm.sh \
#       staging <app-image@sha256:…> <migrations-image@sha256:…> <X.Y.Z> <git sha>
#
# Optional env: STOP_AFTER_MINUTES (power the VM off N minutes after a successful deploy;
# 0/unset = leave it to the nightly 03:00 UTC stop), GCP_PROJECT (default daatan),
# ALLOW_TINY_DB_BACKUP=1 (deploy-gcp.yml sets it; see "Tiny staging database" below).
set -euo pipefail

ENVIRONMENT="${1:-}"
APP_IMAGE="${2:-}"
MIGRATIONS_IMAGE="${3:-}"
EXPECTED_VERSION="${4:-}"
GIT_COMMIT="${5:-}"
STOP_AFTER_MINUTES="${STOP_AFTER_MINUTES:-0}"
ALLOW_TINY_DB_BACKUP="${ALLOW_TINY_DB_BACKUP:-0}"

die() { echo "❌ $*"; exit 1; }

[ "$(id -u)" = 0 ] || die "deploy-on-vm.sh must run as root"
[ "$ENVIRONMENT" = staging ] || die "only 'staging' is supported so far (got '$ENVIRONMENT')"
IMAGE_RE='^[a-z0-9.-]+-docker\.pkg\.dev/[a-z0-9-]+/[a-z0-9-]+/[a-z0-9-]+@sha256:[0-9a-f]{64}$'
[[ "$APP_IMAGE" =~ $IMAGE_RE ]] || die "app image must be an Artifact Registry digest ref, got '$APP_IMAGE'"
[[ "$MIGRATIONS_IMAGE" =~ $IMAGE_RE ]] || die "migrations image must be an Artifact Registry digest ref, got '$MIGRATIONS_IMAGE'"
[[ "$EXPECTED_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version must be X.Y.Z, got '$EXPECTED_VERSION'"
[[ "$GIT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "commit must be a 40-char sha, got '$GIT_COMMIT'"
[[ "$STOP_AFTER_MINUTES" =~ ^[0-9]+$ ]] || die "STOP_AFTER_MINUTES must be a whole number, got '$STOP_AFTER_MINUTES'"
[[ "$ALLOW_TINY_DB_BACKUP" =~ ^[01]$ ]] || die "ALLOW_TINY_DB_BACKUP must be 0 or 1, got '$ALLOW_TINY_DB_BACKUP'"

export HOME=/home/ubuntu
cd "$HOME/app"
chmod +x scripts/*.sh infra/gcp/*.sh

export DEPLOY_PLATFORM=gcp
export GCP_PROJECT="${GCP_PROJECT:-daatan}"
COMPOSE=(docker compose -f docker-compose.staging.yml -f docker-compose.staging.gcp.yml)
DB_CONTAINER=daatan-postgres-staging

bash infra/gcp/vm-bootstrap.sh "$ENVIRONMENT"

echo ""
echo "🔐 Environment from Secret Manager..."
./scripts/fetch-secrets.sh "$ENVIRONMENT"

echo ""
echo "🔐 Logging in to Artifact Registry as the VM's service account..."
REGISTRY="${APP_IMAGE%%/*}"
gcloud auth print-access-token | docker login --username oauth2accesstoken --password-stdin "https://$REGISTRY"

echo ""
echo "🔄 Testing and reloading nginx config..."
if docker exec daatan-nginx nginx -t 2>/dev/null; then
    docker exec daatan-nginx nginx -s reload || true
fi

echo ""
echo "🧹 Pruning old Docker images before pull..."
IMAGE_REPO="${APP_IMAGE%@*}" ./scripts/cleanup-docker-images.sh 3 || echo "  ⚠️ Cleanup failed (non-fatal, continuing)"
IMAGE_REPO="${MIGRATIONS_IMAGE%@*}" ./scripts/cleanup-docker-images.sh 3 || echo "  ⚠️ Cleanup failed (non-fatal, continuing)"

echo ""
echo "⬇️ Pulling $APP_IMAGE ..."
docker pull "$APP_IMAGE"
docker tag "$APP_IMAGE" daatan-app:staging-latest
echo "⬇️ Pulling $MIGRATIONS_IMAGE ..."
docker pull "$MIGRATIONS_IMAGE"
docker tag "$MIGRATIONS_IMAGE" daatan-migrations:staging-latest

# ── Tiny staging database (opt-in) ──────────────────────────────────────────────
# blue-green-deploy.sh Phase 4b dumps the DB before a pending migration and refuses to migrate
# when the dump is under 256 KiB. GCE staging is built from migrations alone (no data is
# restored into it, by decision), so its dump is always that small and every deploy that
# brings a migration, the very first included, would stop there. With ALLOW_TINY_DB_BACKUP=1,
# which only deploy-gcp.yml sets, a pending migration on such a database is applied here
# instead, after keeping that small dump; Phase 4b then finds nothing pending. A dump of
# 256 KiB or more is a real database and is left to Phase 4b. Staging on GCP only: the
# threshold in blue-green-deploy.sh, which guards production, is not touched.
TINY_DUMP_BYTES=262144 # blue-green-deploy.sh Phase 4b
echo ""
echo "🗄️ Checking the database for pending migrations..."
# Sourced the way blue-green-deploy.sh sources it: without -u, which a `$` in a value would trip.
set +u -a
# shellcheck disable=SC1091
source .env
set -u +a
DB_URL="postgresql://daatan:${POSTGRES_PASSWORD}@postgres-staging:5432/daatan_staging"
docker network inspect daatan-edge >/dev/null 2>&1 || docker network create daatan-edge >/dev/null
"${COMPOSE[@]}" up -d postgres-staging
# Over TCP: during first-boot initdb the entrypoint's temporary server listens on the unix
# socket only, so a socket probe would report ready before the real server is up.
for i in $(seq 1 60); do
    docker exec "$DB_CONTAINER" pg_isready -q -h 127.0.0.1 -U daatan -d daatan_staging && break
    [ "$i" = 60 ] && die "postgres did not become ready in 120 s"
    sleep 2
done
DB_NETWORK=$(docker inspect "$DB_CONTAINER" \
    --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' | grep -vx daatan-edge | head -1)
if docker run --rm --network "$DB_NETWORK" -e DATABASE_URL="$DB_URL" daatan-migrations:staging-latest \
        node node_modules/prisma/build/index.js migrate status >/dev/null 2>&1; then
    echo "   ✅ Schema up to date"
elif [ "$ALLOW_TINY_DB_BACKUP" = 1 ] && [ "$ENVIRONMENT" = staging ] && [ "$DEPLOY_PLATFORM" = gcp ]; then
    DUMP_DIR="$PWD/backups/pre-migrate"
    DUMP_FILE="$DUMP_DIR/${ENVIRONMENT}-${EXPECTED_VERSION}-tiny-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
    mkdir -p "$DUMP_DIR"
    ( set -o pipefail; docker exec "$DB_CONTAINER" pg_dump -U daatan daatan_staging | gzip > "$DUMP_FILE" ) ||
        { rm -f "$DUMP_FILE"; die "pg_dump failed; not migrating"; }
    DUMP_BYTES=$(stat -c %s "$DUMP_FILE")
    if [ "$DUMP_BYTES" -lt "$TINY_DUMP_BYTES" ]; then
        echo "   ⚠️ ════════════════════════════════════════════════════════════════════"
        echo "   ⚠️ ALLOW_TINY_DB_BACKUP=1: the staging DB dumps to $DUMP_BYTES bytes, under"
        echo "   ⚠️ blue-green Phase 4b's $TINY_DUMP_BYTES-byte floor. Applying the pending"
        echo "   ⚠️ migrations here; the dump is kept at $DUMP_FILE"
        echo "   ⚠️ ════════════════════════════════════════════════════════════════════"
        docker run --rm --network "$DB_NETWORK" -e DATABASE_URL="$DB_URL" daatan-migrations:staging-latest ||
            die "migrations failed (tiny-database exception); the dump is at $DUMP_FILE"
        echo "   ✅ Migrations applied (tiny-database exception)"
    else
        rm -f "$DUMP_FILE"
        echo "   Migration pending on a $DUMP_BYTES-byte dump: a real database, left to blue-green Phase 4b"
    fi
else
    echo "   Migration pending; blue-green Phase 4b dumps the DB first (ALLOW_TINY_DB_BACKUP is not set)"
fi

echo ""
echo "🚀 Executing blue-green deployment..."
export GIT_COMMIT EXPECTED_VERSION
export SKIP_BUILD=true
./scripts/blue-green-deploy.sh "$ENVIRONMENT"

echo ""
echo "🔍 Health through nginx on this box:"
curl -fsS --max-time 15 "https://staging.daatan.com/api/health" && echo ""

if [ "$STOP_AFTER_MINUTES" -gt 0 ]; then
    shutdown -h "+$STOP_AFTER_MINUTES" "daatan staging: deploy-gcp stop timer" >/dev/null 2>&1
    echo "⏲️ VM powers off in $STOP_AFTER_MINUTES min (cancel: sudo shutdown -c)"
fi
