#!/bin/bash
#
# DAATAN Backup Verification
# Streams the latest DB backup from S3 into a throwaway, memory-capped Postgres
# container and runs a sanity query; sends a Telegram alert and exits 1 if
# anything fails.
# Executes ON the EC2 server (invoked via AWS SSM from backup.yml).
# DEPLOY_PLATFORM=gcp (the GCE VM daatan-prod, Daatan/platform#74) reads the latest backup from
# the GCS bucket GCS_BACKUP_BUCKET instead; unset, everything runs exactly as on AWS. Kept one
# self-contained file because backup.yml ships it alone.
#
# Why a separate container (#1808): restoring into a temp DB inside the live
# daatan-postgres pushed the ~1.1 GB dump (and ~2.5 GB of restored data)
# through the host page cache, starved the other containers and drove prod swap
# past the prod-ec2-swap-high alarm twice a day. A cgroup memory limit also
# bounds the page cache the container's writes create, so the restore reclaims
# its own cache instead of the app's memory. --memory-swap equal to --memory
# keeps the container itself out of swap. The dump is streamed, never written
# to the host disk.
#
# CPU (daatan#2495): on the GCE VM (e2-medium: 2 vCPUs, one sustained) the 21-min restore
# took a whole core next to the live site, and elections timed out. The container gets a
# hard cap (VERIFY_CPUS, default half a vCPU) and a CPU weight far below the live
# containers' default, so they win whenever both want the CPU. lz4 TOAST compression in
# the throwaway database cuts the restore's work: on that VM the cutover restore took 456 s
# with lz4, the rehearsal's 710 s with the default pglz. Nothing reads the copy afterwards.
#

set -euo pipefail

# Same lock as backup-db.sh: the EventBridge schedule and backup.yml can both
# fire for one slot, and two verifies share the fixed-name container below (the
# second one's cleanup would remove the first one's mid-restore).
LOCK_FILE="${BACKUP_LOCK_FILE:-/var/lock/daatan-db-backup.lock}"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
    echo "VERIFY_SKIPPED: another DB backup or restore verification is already running (lock $LOCK_FILE) — nothing to do"
    exit 0
fi

DEPLOY_PLATFORM="${DEPLOY_PLATFORM:-aws}"
S3_BUCKET="${S3_BACKUP_BUCKET:-daatan-db-backups-272007598366}"
GCS_BUCKET="${GCS_BACKUP_BUCKET:-daatan-prod-backups-654644841675}"
DB_CONTAINER="${DB_CONTAINER:-daatan-postgres}"
DB_USER="${DB_USER:-daatan}"
VERIFY_CONTAINER="daatan-backup-verify"
VERIFY_DB="daatan_verify"
VERIFY_MEMORY="${VERIFY_MEMORY:-768m}"
VERIFY_CPUS="${VERIFY_CPUS:-0.5}"

ENV_FILE=""
if [ -f ~/app/.env ]; then
    ENV_FILE=~/app/.env
elif [ -f .env ]; then
    ENV_FILE=.env
fi

# The app .env is read only here, in a subshell with -e/-u off, for the
# Telegram credentials: a value that doesn't parse cleanly in bash must not
# abort the verification (and with it the only alert), and nothing else in it
# may override this script's settings.
send_alert() {
    local reason="$1"
    echo "❌ Verification failed: $reason"
    [ -n "$ENV_FILE" ] || return 0
    (
        set +eu
        # shellcheck disable=SC1090
        source "$ENV_FILE" >/dev/null 2>&1
        if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
            MSG="🚨 <b>Backup Verification FAILED</b>%0AThe latest backup was uploaded but could not be restored successfully.%0AReason: <code>${reason}</code>%0A<b>Manual investigation required — backup may be corrupt.</b>"
            curl -s -X POST "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
                -d "chat_id=${TELEGRAM_CLEAN_CHAT_ID:-$TELEGRAM_CHAT_ID}" \
                -d "text=$MSG" \
                -d "parse_mode=HTML" > /dev/null
            echo "⚠️ Alert sent to Telegram"
        fi
    )
}

cleanup() {
    # -v also removes the anonymous data volume, so nothing is left on disk.
    docker rm -f -v "$VERIFY_CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup EXIT

case "$DEPLOY_PLATFORM" in
    aws | gcp) ;;
    *) send_alert "DEPLOY_PLATFORM must be aws or gcp, got '$DEPLOY_PLATFORM'"; exit 1 ;;
esac

# The backup named $1, to stdout.
read_backup() {
    if [ "$DEPLOY_PLATFORM" = gcp ]; then
        gcloud storage cp --no-user-output-enabled "gs://${GCS_BUCKET}/backups/$1" -
    else
        aws s3 cp --no-progress "s3://${S3_BUCKET}/backups/$1" -
    fi
}

# Same image as the live database, so the restore runs on the exact server
# version and extensions (pgvector) the dump came from. No pull needed.
IMAGE=$(docker inspect -f '{{.Config.Image}}' "$DB_CONTAINER")

# Find latest backup
if [ "$DEPLOY_PLATFORM" = gcp ]; then
    # Only checked dumps: backup-db.sh copies one into backups/ after checking it in incoming/.
    echo "Looking for latest backup in gs://${GCS_BUCKET}/backups/ ..."
    LATEST_LINE=$(gcloud storage objects list "gs://${GCS_BUCKET}/backups/*.sql.gz" --format='value(name,size)' | sort | tail -1)
    LATEST=$(cut -f1 <<< "$LATEST_LINE")
    LATEST=${LATEST#backups/}
    SIZE_BYTES=$(cut -s -f2 <<< "$LATEST_LINE")
else
    echo "Looking for latest backup in s3://${S3_BUCKET}/backups/ ..."
    LATEST_LINE=$(aws s3 ls "s3://${S3_BUCKET}/backups/" | sort | tail -1)
    LATEST=$(awk '{print $4}' <<< "$LATEST_LINE")
    SIZE_BYTES=$(awk '{print $3}' <<< "$LATEST_LINE")
fi
if [ -z "$LATEST" ]; then
    send_alert "No backup files found in the $DEPLOY_PLATFORM backup bucket"
    exit 1
fi
[[ "$SIZE_BYTES" =~ ^[0-9]+$ ]] || SIZE_BYTES=0
SIZE_MIB=$(( SIZE_BYTES / 1048576 ))
echo "Latest backup: $LATEST ($SIZE_MIB MiB)"

# A container left over from a killed run would make `docker run` fail.
cleanup

echo "Starting $VERIFY_CONTAINER ($IMAGE, memory $VERIFY_MEMORY, cpus $VERIFY_CPUS)..."
if ! docker run -d --name "$VERIFY_CONTAINER" \
    --memory "$VERIFY_MEMORY" --memory-swap "$VERIFY_MEMORY" \
    --cpus "$VERIFY_CPUS" --cpu-shares 64 \
    --network none \
    -e POSTGRES_USER="$DB_USER" \
    -e POSTGRES_DB="$VERIFY_DB" \
    -e POSTGRES_HOST_AUTH_METHOD=trust \
    "$IMAGE" \
    -c shared_buffers=128MB \
    -c maintenance_work_mem=128MB \
    -c max_parallel_maintenance_workers=0 \
    -c default_toast_compression=lz4 \
    -c fsync=off -c synchronous_commit=off -c full_page_writes=off >/dev/null; then
    send_alert "could not start verify container from $IMAGE"
    exit 1
fi

# The image's entrypoint runs initdb on a temporary socket-only server, stops
# it, logs "init process complete" and starts the real one. A query can succeed
# against the temporary server, so check the log line first, then the query.
READY=0
for _ in $(seq 1 60); do
    if docker logs "$VERIFY_CONTAINER" 2>&1 | grep -q 'PostgreSQL init process complete' \
        && docker exec "$VERIFY_CONTAINER" psql -U "$DB_USER" -d "$VERIFY_DB" -Atc 'SELECT 1' >/dev/null 2>&1; then
        READY=1
        break
    fi
    sleep 2
done
if [ "$READY" -ne 1 ]; then
    send_alert "verify container did not become ready"
    exit 1
fi

# Roles are cluster-wide, so pg_dump doesn't carry them, but the dump GRANTs to
# them (e.g. elections_ro) and ON_ERROR_STOP fails on a missing one. Mirror the
# live cluster's role names as NOLOGIN roles.
ROLES=$(docker exec "$DB_CONTAINER" psql -U "$DB_USER" -d postgres -Atc \
    "SELECT rolname FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' AND rolname <> current_user")
for role in $ROLES; do
    docker exec "$VERIFY_CONTAINER" psql -U "$DB_USER" -d "$VERIFY_DB" -q \
        -c "CREATE ROLE \"$role\" NOLOGIN;"
done

# Restore time budget (daatan#2303). The scheduled SSM command passes
# VERIFY_DEADLINE, the epoch second by which the whole command must be done
# (terraform/backup_schedule.tf). The restore gets what is left of it minus a
# margin for the alert and cleanup, so a slow restore stops and alerts here.
# Without the budget, SSM's executionTimeout SIGKILLed the run mid-restore:
# no trap ran, no alert fired, and every scheduled run from 2026-11-20 ended
# TimedOut unnoticed. Manual runs (backup.yml) pass no deadline and get the
# fixed default. The default must not cap a scheduled run: the first version
# did, so the 120-min SSM limit still left the restore only 50 min.
if [ -n "${VERIFY_DEADLINE:-}" ]; then
    RESTORE_TIMEOUT=$(( VERIFY_DEADLINE - $(date +%s) - 120 ))
    if [ -n "${VERIFY_RESTORE_TIMEOUT:-}" ] && [ "$VERIFY_RESTORE_TIMEOUT" -lt "$RESTORE_TIMEOUT" ]; then
        RESTORE_TIMEOUT=$VERIFY_RESTORE_TIMEOUT
    fi
else
    RESTORE_TIMEOUT="${VERIFY_RESTORE_TIMEOUT:-3000}"
fi
if [ "$RESTORE_TIMEOUT" -lt 60 ]; then
    send_alert "no time left to restore $LATEST before the SSM time limit (budget ${RESTORE_TIMEOUT}s): the backup step ran long"
    exit 1
fi

# Restore, streamed from S3. ON_ERROR_STOP: without it psql exits 0 even when
# statements fail, so a "successful" restore proved nothing. timeout stops only
# the docker exec client; the restore still running inside the container is
# stopped by cleanup (docker rm -f) on exit.
echo "Restoring $LATEST into $VERIFY_CONTAINER (time budget ${RESTORE_TIMEOUT}s)..."
START=$(date +%s)
if ! read_backup "$LATEST" \
    | gunzip -c \
    | timeout --kill-after=30 "$RESTORE_TIMEOUT" \
        docker exec -i "$VERIFY_CONTAINER" psql -U "$DB_USER" -d "$VERIFY_DB" -q -v ON_ERROR_STOP=1 >/dev/null; then
    ELAPSED=$(( $(date +%s) - START ))
    if [ "$ELAPSED" -ge "$RESTORE_TIMEOUT" ]; then
        send_alert "restore of $LATEST ($SIZE_MIB MiB) did not finish within its ${RESTORE_TIMEOUT}s budget; stopped before the SSM time limit"
        exit 1
    fi
    OOM=$(docker inspect -f '{{.State.OOMKilled}}' "$VERIFY_CONTAINER" 2>/dev/null || echo unknown)
    send_alert "pg restore failed for $LATEST (container OOMKilled=$OOM, limit $VERIFY_MEMORY)"
    exit 1
fi
ELAPSED=$(( $(date +%s) - START ))
# Seconds per GiB of compressed dump: the number to watch as the DB grows.
if [ "$SIZE_MIB" -gt 0 ]; then
    echo "Restore took ${ELAPSED}s for $SIZE_MIB MiB (~$(( ELAPSED * 1024 / SIZE_MIB ))s per GiB of dump, budget ${RESTORE_TIMEOUT}s)"
else
    echo "Restore took ${ELAPSED}s (budget ${RESTORE_TIMEOUT}s)"
fi

# Sanity check: users table must have at least one row. The Prisma model is
# User but the table is mapped to "users". `|| true` so a query error reaches
# send_alert instead of tripping set -e/pipefail first.
ROW_COUNT=$(docker exec "$VERIFY_CONTAINER" psql -U "$DB_USER" -d "$VERIFY_DB" \
    -t -c 'SELECT COUNT(*) FROM users;' 2>&1 | tr -d ' \n' || true)

if ! [[ "$ROW_COUNT" =~ ^[0-9]+$ ]] || [ "$ROW_COUNT" -eq 0 ]; then
    send_alert "Sanity check failed — User count was '${ROW_COUNT}' (expected > 0) in $LATEST"
    exit 1
fi

echo "Verify container memory after restore: $(docker stats --no-stream --format '{{.MemUsage}}' "$VERIFY_CONTAINER" 2>/dev/null || echo n/a)"
echo "✅ Backup verified: $ROW_COUNT users in restored DB ($LATEST)"
