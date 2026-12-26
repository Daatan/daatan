#!/bin/bash
# One scheduled host job on the production GCE VM (Daatan/platform#74), run by its systemd unit
# in infra/gcp/systemd/. Each job sets DEPLOY_PLATFORM=gcp so the scripts use the GCS bucket:
#
#   host-job.sh backup        DB backup, then restore verification (04:00 UTC)
#   host-job.sh backup-dump   DB backup only (16:00 UTC, daatan#2495)
#   host-job.sh strip         snapshot strip with APPLY=1
#   host-job.sh uploads       copy of the uploads volume (avatars) to the backup bucket (daatan#2563)
#   host-job.sh market-sync   linked Polymarket/Kalshi price sync
#   host-job.sh disk-check    disk space alert
#   host-job.sh health-check  memory/CPU alerts, memory-pressure restart of daatan-app
#
# The two checks ran from GitHub over SSM on AWS, a few times a day at best (GitHub's cron runs
# hours late). Here they run on their timers, so their alerts repeat at most once per
# ALERT_COOLDOWN_SECONDS (default 6 h) while a condition lasts.
#
# The units run it as root with HOME=/home/ubuntu, so the scripts find ~/app/.env for their
# Telegram alerts, and with JOB_TIMEOUT equal to the unit's TimeoutStartSec. A deploy rewrites
# ~/app while a job may be running: the job scripts run from private copies, and bash has read
# this whole file before it runs anything (main, then exit, on the last line).
# Optional env: STATE_ROOT (strip, default /root/strip-runs, as on AWS), MARKET_SYNC_URL.
# market-sync goes to https://daatan.com, which /etc/hosts on the VM points at this box.
set -euo pipefail

die() { echo "❌ host-job: $*" >&2; exit 1; }

# Copy the named scripts from ~/app/scripts into RUN_DIR.
private_copies() {
  RUN_DIR=$(mktemp -d)
  trap 'rm -rf "$RUN_DIR"' EXIT
  local f
  for f in "$@"; do
    cp "scripts/$f" "$RUN_DIR/" || die "scripts/$f is missing from $PWD"
  done
}

backup() {
  # Taken first, so the deadline counts the backup's time too: 60 s short of the unit's time
  # limit, for the alert and container cleanup.
  [ -n "${JOB_TIMEOUT:-}" ] || die "JOB_TIMEOUT is unset: the unit sets it to its TimeoutStartSec"
  export VERIFY_DEADLINE=$(($(date +%s) + JOB_TIMEOUT - 60))
  private_copies backup-db.sh verify-backup.sh
  BACKUP_ALERT_ON_FAILURE=1 bash "$RUN_DIR/backup-db.sh"
  bash "$RUN_DIR/verify-backup.sh"
}

backup_dump() {
  private_copies backup-db.sh
  BACKUP_ALERT_ON_FAILURE=1 bash "$RUN_DIR/backup-db.sh"
}

snapshot_strip() {
  private_copies strip-snapshot-sources.sh
  # STATE_ROOT: the same small id lists the AWS runs keep.
  APPLY=1 STRIP_NOTIFY=1 STATE_ROOT="${STATE_ROOT:-/root/strip-runs}" bash "$RUN_DIR/strip-snapshot-sources.sh"
}

# Uploaded files to gs://<bucket>/uploads/ (daatan#2563). The copy only ever grows: rsync gets no
# --delete-unmatched-destination-objects, so a wiped volume cannot wipe it, and a missing or empty
# volume fails the job. --no-clobber: a key is the hash of its content, and the bucket's retention
# refuses an overwrite, which a restored file (new mtime) would otherwise attempt.
# --ignore-symlinks (gcloud's default, kept explicit): the job runs as root and the app can write
# the volume, so a link there must not pull a host file into the bucket.
uploads() {
  local volume="daatan-uploads-production" bucket="${GCS_BACKUP_BUCKET:-daatan-prod-backups-654644841675}"
  local src local_list remote_list missing
  src=$(docker volume inspect -f '{{.Mountpoint}}' "$volume") || die "no docker volume $volume"
  [ -d "$src" ] || die "$volume: its directory '$src' does not exist"
  local_list=$(cd "$src" && find . -type f -printf 'uploads/%P\t%s\n' | LC_ALL=C sort) || die "cannot read $src"
  [ -n "$local_list" ] || die "$volume holds no files: nothing copied, the copies in gs://$bucket/uploads/ are untouched"
  gcloud storage rsync --recursive --no-clobber --ignore-symlinks "$src" "gs://$bucket/uploads"
  # Every file listed before the copy must be there now, with its size.
  remote_list=$(gcloud storage objects list "gs://$bucket/uploads/**" --format='value(name,size)' | LC_ALL=C sort) ||
    die "cannot list gs://$bucket/uploads/"
  missing=$(LC_ALL=C comm -23 <(printf '%s\n' "$local_list") <(printf '%s\n' "$remote_list"))
  [ -z "$missing" ] || die "not in gs://$bucket/ with the same size: $(printf '%s\n' "$missing" | head -n 5)"
  echo "✅ uploads: $(printf '%s\n' "$local_list" | wc -l) file(s) in the volume, all in gs://$bucket/uploads/"
}

market_sync() {
  local secret out http
  secret=$(grep -m1 '^BOT_RUNNER_SECRET=' .env | cut -d= -f2-) || true
  [ -n "$secret" ] || die "BOT_RUNNER_SECRET missing from $PWD/.env"
  # The header goes in on stdin (-H @-), so the secret is not in curl's argv.
  out=$(printf 'x-cron-secret: %s\n' "$secret" |
    curl -sS --max-time 120 -H @- -w '\n%{http_code}' \
      "${MARKET_SYNC_URL:-https://daatan.com/api/cron/external-market-sync}")
  http=$(printf '%s\n' "$out" | tail -n 1)
  echo "HTTP $http"
  printf '%s\n' "$out" | sed '$d' | head -c 2000
  echo
  [ "$http" = 200 ] || die "market sync answered HTTP $http"
}

check() {
  private_copies "$1"
  ALERT_COOLDOWN_SECONDS="${ALERT_COOLDOWN_SECONDS:-21600}" bash "$RUN_DIR/$1" production
}

main() {
  export DEPLOY_PLATFORM=gcp
  cd "${HOME:?}/app" || die "no $HOME/app"
  case "${1:-}" in
    backup) backup ;;
    backup-dump) backup_dump ;;
    strip) snapshot_strip ;;
    uploads) uploads ;;
    market-sync) market_sync ;;
    disk-check) check check-disk-space.sh ;;
    health-check) check check-system-health.sh ;;
    *) die "usage: host-job.sh backup|backup-dump|strip|uploads|market-sync|disk-check|health-check (got '${1:-}')" ;;
  esac
}

main "$@"; exit
