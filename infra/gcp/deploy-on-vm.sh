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
# 0/unset = leave it to the nightly 03:00 UTC stop), GCP_PROJECT (default daatan).
set -euo pipefail

ENVIRONMENT="${1:-}"
APP_IMAGE="${2:-}"
MIGRATIONS_IMAGE="${3:-}"
EXPECTED_VERSION="${4:-}"
GIT_COMMIT="${5:-}"
STOP_AFTER_MINUTES="${STOP_AFTER_MINUTES:-0}"

die() { echo "❌ $*"; exit 1; }

[ "$(id -u)" = 0 ] || die "deploy-on-vm.sh must run as root"
[ "$ENVIRONMENT" = staging ] || die "only 'staging' is supported so far (got '$ENVIRONMENT')"
IMAGE_RE='^[a-z0-9.-]+-docker\.pkg\.dev/[a-z0-9-]+/[a-z0-9-]+/[a-z0-9-]+@sha256:[0-9a-f]{64}$'
[[ "$APP_IMAGE" =~ $IMAGE_RE ]] || die "app image must be an Artifact Registry digest ref, got '$APP_IMAGE'"
[[ "$MIGRATIONS_IMAGE" =~ $IMAGE_RE ]] || die "migrations image must be an Artifact Registry digest ref, got '$MIGRATIONS_IMAGE'"
[[ "$EXPECTED_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version must be X.Y.Z, got '$EXPECTED_VERSION'"
[[ "$GIT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "commit must be a 40-char sha, got '$GIT_COMMIT'"
[[ "$STOP_AFTER_MINUTES" =~ ^[0-9]+$ ]] || die "STOP_AFTER_MINUTES must be a whole number, got '$STOP_AFTER_MINUTES'"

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

# ── A brand-new database ────────────────────────────────────────────────────────
# blue-green-deploy.sh dumps the DB before any pending migration and aborts when the dump is
# under 256 KiB (Phase 4b), which an empty database's always is. A database with no
# _prisma_migrations table has nothing to protect, so migrate it here first; the deploy then
# sees an up-to-date schema. A restored backup already has the table and skips this.
echo ""
echo "🗄️ Checking for a brand-new database..."
# Sourced the way blue-green-deploy.sh sources it: without -u, which a `$` in a value would trip.
set +u -a
# shellcheck disable=SC1091
source .env
set -u +a
docker network inspect daatan-edge >/dev/null 2>&1 || docker network create daatan-edge >/dev/null
"${COMPOSE[@]}" up -d postgres-staging
# Over TCP: during first-boot initdb the entrypoint's temporary server listens on the unix
# socket only, so a socket probe would report ready before the real server is up.
for i in $(seq 1 60); do
    docker exec "$DB_CONTAINER" pg_isready -q -h 127.0.0.1 -U daatan -d daatan_staging && break
    [ "$i" = 60 ] && die "postgres did not become ready in 120 s"
    sleep 2
done
HAS_MIGRATIONS=$(docker exec "$DB_CONTAINER" psql -h 127.0.0.1 -U daatan -d daatan_staging -tAc \
    "SELECT to_regclass('public._prisma_migrations') IS NOT NULL")
if [ "$HAS_MIGRATIONS" != t ]; then
    DB_NETWORK=$(docker inspect "$DB_CONTAINER" \
        --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' | grep -vx daatan-edge | head -1)
    echo "   Empty database: applying all migrations once (network $DB_NETWORK)..."
    docker run --rm --network "$DB_NETWORK" \
        -e DATABASE_URL="postgresql://daatan:${POSTGRES_PASSWORD}@postgres-staging:5432/daatan_staging" \
        daatan-migrations:staging-latest
    echo "   ✅ Schema created"
else
    echo "   ✅ Existing schema — blue-green-deploy.sh handles any pending migrations"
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
