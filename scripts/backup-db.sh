#!/bin/bash
# Backup PostgreSQL database to S3 (the AWS box) or GCS (the GCE VM)
#
# Runs ON the prod EC2 box (as root, via SSM Run Command) from two triggers:
#  - EventBridge Scheduler (terraform/backup_schedule.tf) — the primary
#    schedule, 04:00/16:00 UTC; runs the copy deploy.yml ships to ~/app/scripts.
#  - GitHub Actions backup.yml — manual dispatch only, which ships this file
#    inline to /tmp.
# Both can fire for the same slot, so the lock below lets only one run at a
# time; the other exits 0 with BACKUP_SKIPPED (backup.yml checks for it).
#
# DEPLOY_PLATFORM=gcp (the GCE VM daatan-prod, Daatan/platform#74) writes to the GCS bucket
# GCS_BACKUP_BUCKET instead; unset, everything below runs exactly as on AWS. The script stays one
# self-contained file because backup.yml ships it alone. The bucket keeps every object 14 days
# (retention) and refuses to delete it, so on GCS a dump is written to backups/incoming/ first
# and copied into backups/ only once it is checked: a truncated dump never becomes the latest
# backup. incoming/ expires with backups/'s 30-day lifecycle rule, which also replaces the
# keep-60 prune below.
set -eo pipefail

LOCK_FILE="${BACKUP_LOCK_FILE:-/var/lock/daatan-db-backup.lock}"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "BACKUP_SKIPPED: another DB backup or restore verification is already running (lock $LOCK_FILE) — nothing to do"
  exit 0
fi

TIMESTAMP=$(date -u +%Y%m%dT%H%M%SZ)
DEPLOY_PLATFORM="${DEPLOY_PLATFORM:-aws}"
S3_BUCKET="${S3_BACKUP_BUCKET:-daatan-db-backups-272007598366}"
S3_KEY="backups/${TIMESTAMP}.sql.gz"
GCS_BUCKET="${GCS_BACKUP_BUCKET:-daatan-prod-backups-654644841675}"
GCS_INCOMING="backups/incoming/${TIMESTAMP}.sql.gz"
# Set once the upload has started: from then on a failure must take the object back
# out of backups/, or a truncated dump would become the "latest" one.
UPLOAD_STARTED=0
DB_CONTAINER="${DB_CONTAINER:-daatan-postgres}"
DB_NAME="${DB_NAME:-daatan}"
DB_USER="${DB_USER:-daatan}"

# The scheduled run has no GitHub failure step, so it sets
# BACKUP_ALERT_ON_FAILURE=1 and the script posts its own Telegram alert.
# backup.yml leaves it unset (its own failure step alerts), so there is no
# double message. Credentials come from ~/app/.env, read in a subshell so
# nothing else in it changes this script's settings.
on_exit() {
  local rc=$?
  if [ "$rc" -ne 0 ] && [ "$UPLOAD_STARTED" = 1 ] && [ "$DEPLOY_PLATFORM" = gcp ]; then
    echo "ℹ️ Nothing was added to backups/; the incomplete dump stays in gs://${GCS_BUCKET}/${GCS_INCOMING} until the lifecycle rule removes it"
  elif [ "$rc" -ne 0 ] && [ "$UPLOAD_STARTED" = 1 ]; then
    # Object Lock keeps the version for its retention; the delete marker hides it from
    # `aws s3 ls`, so neither verify-backup.sh nor the keep-60 prune sees it.
    aws s3 rm "s3://${S3_BUCKET}/${S3_KEY}" >/dev/null 2>&1 \
      && echo "🗑️ Removed incomplete s3://${S3_BUCKET}/${S3_KEY}"
  fi
  if [ "$rc" -ne 0 ] && [ "${BACKUP_ALERT_ON_FAILURE:-0}" = 1 ] && [ -f "$HOME/app/.env" ]; then
    (
      set +eu
      # shellcheck disable=SC1091
      source "$HOME/app/.env" >/dev/null 2>&1
      if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
        curl -s -X POST "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
          -d "chat_id=${TELEGRAM_CLEAN_CHAT_ID:-$TELEGRAM_CHAT_ID}" \
          -d "text=🚨 <b>DB Backup FAILED</b> (scheduled run, exit $rc)%0ATime: $(date -u +%Y-%m-%dT%H:%M:%SZ)%0A$LOG_HINT" \
          -d "parse_mode=HTML" > /dev/null
        echo "⚠️ Alert sent to Telegram"
      fi
    )
  fi
}
LOG_HINT="See the SSM command output."
[ "$DEPLOY_PLATFORM" != gcp ] || LOG_HINT="See the journal on $(hostname)."
trap on_exit EXIT

case "$DEPLOY_PLATFORM" in
  aws | gcp) ;;
  *) echo "❌ DEPLOY_PLATFORM must be aws or gcp, got '$DEPLOY_PLATFORM'"; exit 1 ;;
esac

# The dump as stored, to stdout: the object this run uploaded (on GCS, still in incoming/).
read_upload() {
  if [ "$DEPLOY_PLATFORM" = gcp ]; then
    gcloud storage cp --no-user-output-enabled "gs://${GCS_BUCKET}/${GCS_INCOMING}" -
  else
    aws s3 cp --no-progress "s3://${S3_BUCKET}/${S3_KEY}" -
  fi
}

echo "📦 Starting DB backup at $TIMESTAMP"

# Size of the newest existing backup, only for the log line below.
if [ "$DEPLOY_PLATFORM" = gcp ]; then
  PREV_BYTES=$(gcloud storage objects list "gs://${GCS_BUCKET}/backups/*.sql.gz" --format='value(name,size)' | sort | tail -1 | cut -f2)
else
  PREV_BYTES=$(aws s3 ls "s3://${S3_BUCKET}/backups/" | sort | tail -1 | awk '{print $3}')
fi
PREV_BYTES=${PREV_BYTES:-0}

# Dump, compress and stream straight to S3 — nothing touches the local disk
# (daatan#2168: staging a ~4 GB dump in /tmp failed every backup for ~42 h once the
# root disk filled). pipefail: a failed pg_dump fails the run, and on_exit then removes
# the object the upload completed from the truncated stream. A single-stream upload
# is limited to 10,000 parts (80 GB at the CLI's 8 MB default); pass --expected-size
# before the dump gets anywhere near that.
# gzip -1 (daatan#2495): on a slice of the 2026-12-08 dump it used 55% less CPU than the
# default -6 for a 28% bigger file. On the GCE VM the dump shares one sustained vCPU with
# the live site.
UPLOAD_STARTED=1
if [ "$DEPLOY_PLATFORM" = gcp ]; then
  docker exec "$DB_CONTAINER" pg_dump -U "$DB_USER" "$DB_NAME" | gzip -1 \
    | gcloud storage cp --no-user-output-enabled - "gs://${GCS_BUCKET}/${GCS_INCOMING}"
else
  docker exec "$DB_CONTAINER" pg_dump -U "$DB_USER" "$DB_NAME" | gzip -1 \
    | aws s3 cp --no-progress - "s3://${S3_BUCKET}/${S3_KEY}"
fi

# A dump that errored early still gzips to a small valid file: under 256 KiB means
# something is missing.
if [ "$DEPLOY_PLATFORM" = gcp ]; then
  BYTES=$(gcloud storage objects describe "gs://${GCS_BUCKET}/${GCS_INCOMING}" --format='value(size)')
else
  BYTES=$(aws s3api head-object --bucket "$S3_BUCKET" --key "$S3_KEY" --query ContentLength --output text)
fi
if [ "$BYTES" -lt 262144 ]; then
  echo "❌ Uploaded dump is $BYTES bytes (previous backup: $PREV_BYTES) — treating it as incomplete"
  exit 1
fi
# pg_dump writes this comment at the very end, only once the whole database is out.
# Reading the object back from S3 also proves the stored gzip decompresses. This
# replaced "under half the previous backup": size can't tell a cut-off dump from a
# database that shrank, and the daily snapshot strip (daatan#2434) took the dump from
# 7.3 GB to 0.7 GB, so the 2026-12-02 04:00 backup was thrown away as incomplete.
# Matched anywhere in the last 4 KiB: pg_dump 16.10+ adds a `\unrestrict` line after it.
if ! read_upload | gunzip | tail -c 4096 \
     | grep -qF -- '-- PostgreSQL database dump complete'; then
  echo "❌ Uploaded dump ($BYTES bytes) does not decompress to a complete pg_dump — treating it as incomplete"
  exit 1
fi
if [ "$BYTES" -lt $(( PREV_BYTES / 2 )) ]; then
  echo "ℹ️ Complete, but under half the previous backup ($PREV_BYTES bytes): expected after a snapshot strip"
fi
if [ "$DEPLOY_PLATFORM" = gcp ]; then
  # Checked: now it may become the latest backup. A server-side copy, all or nothing.
  gcloud storage cp --no-user-output-enabled "gs://${GCS_BUCKET}/${GCS_INCOMING}" "gs://${GCS_BUCKET}/${S3_KEY}"
  UPLOAD_STARTED=0
  echo "✅ Uploaded gs://${GCS_BUCKET}/${S3_KEY} ($(( BYTES / 1048576 )) MiB)"
else
  UPLOAD_STARTED=0
  echo "✅ Uploaded s3://${S3_BUCKET}/${S3_KEY} ($(( BYTES / 1048576 )) MiB)"

  # Keep only the newest 60 backups (30 days at two a day)
  aws s3 ls "s3://${S3_BUCKET}/backups/" | awk '{print $4}' | sort | head -n -60 | while read -r key; do
    aws s3 rm "s3://${S3_BUCKET}/backups/$key"
    echo "🗑️ Removed old backup: $key"
  done
fi

echo "✅ Backup completed successfully"
