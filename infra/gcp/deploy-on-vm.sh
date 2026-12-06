#!/bin/bash
# The on-box half of a daatan deploy to a Google Compute Engine VM (Daatan/platform#71 staging,
# #74 production): the same steps the AWS deploy sends over SSM (deploy.yml "Deploy to Staging
# (SSM)" / "Deploy to Production"), for a VM with no AWS credentials. The
# .github/actions/gce-deploy action unpacks the deploy files into /home/ubuntu/app and runs this
# as root over IAP + OS Login:
#
#   sudo env HOME=/home/ubuntu bash /home/ubuntu/app/infra/gcp/deploy-on-vm.sh \
#       staging|production <app-image@sha256:…> <migrations-image@sha256:…> <X.Y.Z> <git sha>
#
# Optional env: STOP_AFTER_MINUTES (staging: power the VM off N minutes after a successful
# deploy; 0/unset = leave it to the nightly 03:00 UTC stop), GCP_PROJECT (default daatan),
# ALLOW_TINY_DB_BACKUP=1 (staging only; see "Tiny staging database" below), REFUSE_DOWNGRADE=1
# (blue-green Phase 4a: refuse a version below the running container's; gce-deploy sets it for
# production unless it is a rollback), EXPECT_MODE=standby|rehearsal|active (production: refuse
# to run if the VM is in another mode; the deploy workflow always sets it, so a W4 dispatch with
# the marker forgotten fails instead of running standby green).
#
# Production runs only on the VM daatan-prod, and the VM's own state picks the mode. It prints
# one line `DAATAN_MODE=<mode>` first:
#   standby    neither flag below: bootstrap and pull the images, start nothing, read no secret.
#              The state from now until the cutover window (platform#74 W4).
#   rehearsal  /etc/daatan/rehearsal: a full deploy with the daatan-env-prod-rehearsal bundle,
#              which has no mail, push, Telegram, IndexNow or bot-runner keys
#              (scripts/fetch-secrets.sh checks), for the restore rehearsal on a copy of real
#              users while AWS is still production.
#   active     /etc/daatan/gce-live: a full deploy with daatan-env-prod, and the certificates must
#              be real. Written by hand in the window, before the deploy that starts production
#              here; scripts/fetch-secrets.sh refuses daatan-env-prod without it.
#   Both flags at once is an error. This script creates and removes neither.
#
# A dropped IAP session does not stop a deploy halfway (it could fall between the migrations and
# the traffic swap): SIGHUP is ignored and the output goes through `tee -p` into
# /var/log/daatan-deploy.log, which keeps being written after the session's end of the pipe is
# gone (`tee -p` ignores SIGPIPE itself). The pattern is news-indexer's deploy/gce_deploy.sh,
# except that SIGPIPE stays default here: ignored, it would turn the early exit of a `| head -1`
# into a write error that pipefail reports as a failure. Because a deploy outlives its session, a
# re-run job or the next merge could start a second one beside it: a lock refuses that.
set -euo pipefail

ENVIRONMENT="${1:-}"
APP_IMAGE="${2:-}"
MIGRATIONS_IMAGE="${3:-}"
EXPECTED_VERSION="${4:-}"
GIT_COMMIT="${5:-}"
STOP_AFTER_MINUTES="${STOP_AFTER_MINUTES:-0}"
ALLOW_TINY_DB_BACKUP="${ALLOW_TINY_DB_BACKUP:-0}"
REFUSE_DOWNGRADE="${REFUSE_DOWNGRADE:-0}"
EXPECT_MODE="${EXPECT_MODE:-}"

LOG_FILE=/var/log/daatan-deploy.log
LIVE_MARKER=/etc/daatan/gce-live
REHEARSAL_FLAG=/etc/daatan/rehearsal

die() { echo "❌ $*"; exit 1; }

[ "$(id -u)" = 0 ] || die "deploy-on-vm.sh must run as root"
case "$ENVIRONMENT" in
    staging)
        EXPECT_VM=daatan-staging
        COMPOSE=(docker compose -f docker-compose.staging.yml -f docker-compose.staging.gcp.yml)
        LOCAL_TAG=staging-latest
        HEALTH_HOST=staging.daatan.com
        ;;
    production)
        EXPECT_VM=daatan-prod
        COMPOSE=(docker compose -f docker-compose.prod.yml -f docker-compose.prod.gcp.yml)
        LOCAL_TAG=latest
        HEALTH_HOST=daatan.com
        ;;
    *) die "environment must be staging or production (got '$ENVIRONMENT')" ;;
esac
IMAGE_RE='^[a-z0-9.-]+-docker\.pkg\.dev/[a-z0-9-]+/[a-z0-9-]+/[a-z0-9-]+@sha256:[0-9a-f]{64}$'
[[ "$APP_IMAGE" =~ $IMAGE_RE ]] || die "app image must be an Artifact Registry digest ref, got '$APP_IMAGE'"
[[ "$MIGRATIONS_IMAGE" =~ $IMAGE_RE ]] || die "migrations image must be an Artifact Registry digest ref, got '$MIGRATIONS_IMAGE'"
[[ "$EXPECTED_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version must be X.Y.Z, got '$EXPECTED_VERSION'"
[[ "$GIT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "commit must be a 40-char sha, got '$GIT_COMMIT'"
[[ "$STOP_AFTER_MINUTES" =~ ^[0-9]+$ ]] || die "STOP_AFTER_MINUTES must be a whole number, got '$STOP_AFTER_MINUTES'"
[[ "$ALLOW_TINY_DB_BACKUP" =~ ^[01]$ ]] || die "ALLOW_TINY_DB_BACKUP must be 0 or 1, got '$ALLOW_TINY_DB_BACKUP'"
[[ "$REFUSE_DOWNGRADE" =~ ^[01]$ ]] || die "REFUSE_DOWNGRADE must be 0 or 1, got '$REFUSE_DOWNGRADE'"
if [ "$ENVIRONMENT" = production ]; then
    [ "$STOP_AFTER_MINUTES" = 0 ] || die "production never powers off on a timer (STOP_AFTER_MINUTES=$STOP_AFTER_MINUTES)"
    [ "$ALLOW_TINY_DB_BACKUP" = 0 ] || die "ALLOW_TINY_DB_BACKUP is for the empty staging database only"
fi

# The VM's own name, from the metadata server: never run one environment's deploy on the other's
# box, and never anywhere but GCE.
THIS_VM=$(curl -fsS -m 5 -H 'Metadata-Flavor: Google' \
    http://metadata.google.internal/computeMetadata/v1/instance/name 2>/dev/null || true)
[ "$THIS_VM" = "$EXPECT_VM" ] || die "$ENVIRONMENT deploys only to the VM $EXPECT_VM; this is '${THIS_VM:-not a GCE VM}'"

if [ "$ENVIRONMENT" = production ]; then
    if [ -e "$LIVE_MARKER" ] && [ -e "$REHEARSAL_FLAG" ]; then
        die "both $LIVE_MARKER and $REHEARSAL_FLAG exist: remove one by hand (docs/GCP_MIGRATION.md)"
    elif [ -e "$LIVE_MARKER" ]; then
        MODE=active
    elif [ -e "$REHEARSAL_FLAG" ]; then
        MODE=rehearsal
    else
        MODE=standby
    fi
else
    MODE=active
fi
case "$EXPECT_MODE" in
    "" | "$MODE") ;;
    standby | rehearsal | active)
        echo "DAATAN_MODE=$MODE"
        die "this deploy expects mode $EXPECT_MODE, but $THIS_VM is in mode $MODE (docs/GCP_MIGRATION.md)" ;;
    *) die "EXPECT_MODE must be standby, rehearsal or active, got '$EXPECT_MODE'" ;;
esac

main() {
    echo "DAATAN_MODE=$MODE"
    echo "=== $(date -u +%FT%TZ) deploy v$EXPECTED_VERSION (${GIT_COMMIT:0:8}) to $ENVIRONMENT on $THIS_VM, mode $MODE ==="

    export HOME=/home/ubuntu
    cd "$HOME/app"
    chmod +x scripts/*.sh infra/gcp/*.sh

    export DEPLOY_PLATFORM=gcp
    export GCP_PROJECT="${GCP_PROJECT:-daatan}"

    if [ "$MODE" = active ] && [ "$ENVIRONMENT" = production ]; then
        REQUIRE_REAL_CERTS=1 bash infra/gcp/vm-bootstrap.sh "$ENVIRONMENT"
    else
        bash infra/gcp/vm-bootstrap.sh "$ENVIRONMENT"
    fi

    if [ "$MODE" = rehearsal ]; then
        # blue-green-deploy.sh runs fetch-secrets.sh again; the exported name reaches it too.
        export DAATAN_ENV_SECRET=daatan-env-prod-rehearsal
    fi
    if [ "$MODE" != standby ]; then
        echo ""
        echo "🔐 Environment from Secret Manager..."
        ./scripts/fetch-secrets.sh "$ENVIRONMENT"
    fi

    echo ""
    echo "🔐 Logging in to Artifact Registry as the VM's service account..."
    REGISTRY="${APP_IMAGE%%/*}"
    gcloud auth print-access-token | docker login --username oauth2accesstoken --password-stdin "https://$REGISTRY"

    if [ "$MODE" != standby ]; then
        echo ""
        echo "🔄 Testing and reloading nginx config..."
        if docker exec daatan-nginx nginx -t 2>/dev/null; then
            docker exec daatan-nginx nginx -s reload || true
        fi
    fi

    echo ""
    echo "🧹 Pruning old Docker images before pull..."
    IMAGE_REPO="${APP_IMAGE%@*}" ./scripts/cleanup-docker-images.sh 3 || echo "  ⚠️ Cleanup failed (non-fatal, continuing)"
    IMAGE_REPO="${MIGRATIONS_IMAGE%@*}" ./scripts/cleanup-docker-images.sh 3 || echo "  ⚠️ Cleanup failed (non-fatal, continuing)"

    echo ""
    echo "⬇️ Pulling $APP_IMAGE ..."
    docker pull "$APP_IMAGE"
    docker tag "$APP_IMAGE" "daatan-app:$LOCAL_TAG"
    echo "⬇️ Pulling $MIGRATIONS_IMAGE ..."
    docker pull "$MIGRATIONS_IMAGE"
    docker tag "$MIGRATIONS_IMAGE" "daatan-migrations:$LOCAL_TAG"

    if [ "$MODE" = standby ]; then
        echo ""
        echo "✅ standby: v$EXPECTED_VERSION pulled and tagged daatan-app:$LOCAL_TAG; nothing started, no secret read"
        return 0
    fi

    if [ "$ENVIRONMENT" = staging ]; then
        tiny_staging_db
    fi

    echo ""
    echo "🚀 Executing blue-green deployment..."
    export GIT_COMMIT EXPECTED_VERSION REFUSE_DOWNGRADE
    export SKIP_BUILD=true
    ./scripts/blue-green-deploy.sh "$ENVIRONMENT"

    echo ""
    echo "🔍 Health through nginx on this box:"
    curl -fsS --max-time 15 "https://$HEALTH_HOST/api/health" || die "no health from https://$HEALTH_HOST on this box"
    echo ""

    if [ "$STOP_AFTER_MINUTES" -gt 0 ]; then
        shutdown -h "+$STOP_AFTER_MINUTES" "daatan staging: deploy-gcp stop timer" >/dev/null 2>&1
        echo "⏲️ VM powers off in $STOP_AFTER_MINUTES min (cancel: sudo shutdown -c)"
    fi
}

# ── Tiny staging database (opt-in) ──────────────────────────────────────────────
# blue-green-deploy.sh Phase 4b dumps the DB before a pending migration and refuses to migrate
# when the dump is under 256 KiB. GCE staging is built from migrations alone (no data is
# restored into it, by decision), so its dump is always that small and every deploy that
# brings a migration, the very first included, would stop there. With ALLOW_TINY_DB_BACKUP=1,
# which gce-deploy sets for staging only, a pending migration on such a database is applied
# here instead, after keeping that small dump; Phase 4b then finds nothing pending. A dump of
# 256 KiB or more is a real database and is left to Phase 4b. Staging on GCP only: the
# threshold in blue-green-deploy.sh, which guards production, is not touched.
tiny_staging_db() {
    local TINY_DUMP_BYTES=262144 # blue-green-deploy.sh Phase 4b
    local DB_CONTAINER=daatan-postgres-staging
    echo ""
    echo "🗄️ Checking the database for pending migrations..."
    # Sourced the way blue-green-deploy.sh sources it: without -u, which a `$` in a value would trip.
    set +u -a
    # shellcheck disable=SC1091
    source .env
    set -u +a
    local DB_URL="postgresql://daatan:${POSTGRES_PASSWORD}@postgres-staging:5432/daatan_staging"
    docker network inspect daatan-edge >/dev/null 2>&1 || docker network create daatan-edge >/dev/null
    "${COMPOSE[@]}" up -d postgres-staging
    # Over TCP: during first-boot initdb the entrypoint's temporary server listens on the unix
    # socket only, so a socket probe would report ready before the real server is up.
    local i
    for i in $(seq 1 60); do
        docker exec "$DB_CONTAINER" pg_isready -q -h 127.0.0.1 -U daatan -d daatan_staging && break
        [ "$i" = 60 ] && die "postgres did not become ready in 120 s"
        sleep 2
    done
    local DB_NETWORK
    DB_NETWORK=$(docker inspect "$DB_CONTAINER" \
        --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' | grep -vx daatan-edge | head -1)
    if docker run --rm --network "$DB_NETWORK" -e DATABASE_URL="$DB_URL" daatan-migrations:staging-latest \
            node node_modules/prisma/build/index.js migrate status >/dev/null 2>&1; then
        echo "   ✅ Schema up to date"
    elif [ "$ALLOW_TINY_DB_BACKUP" = 1 ] && [ "$ENVIRONMENT" = staging ] && [ "$DEPLOY_PLATFORM" = gcp ]; then
        local DUMP_DIR="$PWD/backups/pre-migrate"
        local DUMP_FILE
        DUMP_FILE="$DUMP_DIR/${ENVIRONMENT}-${EXPECTED_VERSION}-tiny-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
        mkdir -p "$DUMP_DIR"
        ( set -o pipefail; docker exec "$DB_CONTAINER" pg_dump -U daatan daatan_staging | gzip > "$DUMP_FILE" ) ||
            { rm -f "$DUMP_FILE"; die "pg_dump failed; not migrating"; }
        local DUMP_BYTES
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
}

# One deploy at a time on this VM: GitHub's concurrency group cannot see a deploy whose session
# dropped. The lock is held until this script and everything it started have exited.
exec 9>/run/daatan-deploy.lock
flock -n 9 || die "another deploy is running on this VM; follow it with: sudo tail -f $LOG_FILE"

# Keep one older log; a deploy writes ~100 KB.
if [ "$(stat -c %s "$LOG_FILE" 2>/dev/null || echo 0)" -gt 10485760 ]; then
    mv -f "$LOG_FILE" "$LOG_FILE.1"
fi
trap '' HUP
# pipefail: the script exits with main's status, not tee's.
main 2>&1 | tee -p -a "$LOG_FILE"
