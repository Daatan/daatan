#!/bin/bash
# Install the production VM's scheduled host jobs (Daatan/platform#74): the systemd units in
# infra/gcp/systemd/ for backup + verify (04:00 UTC), the backup without verify (16:00 UTC,
# daatan#2495), the snapshot strip (10:00 UTC), the uploads copy (02:30 UTC, daatan#2563), the market sync (hourly at :47), the disk check
# (every 15 min) and the memory/CPU check (every 5 min), each with an OnFailure= Telegram alert.
# vm-bootstrap.sh runs it on every deploy. Run as root.
#
#   install-host-jobs.sh production|staging
#
# The timers run only where production is live, and they are never turned on here:
#   - production without /etc/daatan/gce-live (standby, rehearsal): the units are installed and
#     the timers stopped and disabled. A rehearsal holds a copy of real users, and a backup or
#     strip from it would write undeletable objects to the production bucket.
#   - production with the marker: the units are refreshed, and the timers left as they are, with
#     a warning for each one that is off. They are enabled by hand in the cutover window (W7),
#     the strip only after the archive sync (docs/GCP_MIGRATION.md).
#   - staging: none of these units; any found are removed. Staging has no scheduled jobs, as on AWS.
# Optional env (tests): SYSTEMD_DIR (default /etc/systemd/system), LIVE_MARKER.
set -euo pipefail

ENVIRONMENT="${1:-}"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/systemd"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
LIVE_MARKER="${LIVE_MARKER:-/etc/daatan/gce-live}"
TIMERS=(daatan-backup.timer daatan-backup-dump.timer daatan-snapshot-strip.timer
        daatan-market-sync.timer daatan-disk-check.timer daatan-health-check.timer
        daatan-uploads-backup.timer)
UNITS=("${TIMERS[@]}" daatan-backup.service daatan-backup-dump.service daatan-snapshot-strip.service
       daatan-market-sync.service daatan-disk-check.service daatan-health-check.service
       daatan-uploads-backup.service daatan-job-failed@.service)

die() { echo "❌ install-host-jobs: $*" >&2; exit 1; }

case "$ENVIRONMENT" in
  staging)
    found=()
    for u in "${UNITS[@]}"; do [ ! -e "$SYSTEMD_DIR/$u" ] || found+=("$u"); done
    [ ${#found[@]} != 0 ] || exit 0
    systemctl disable --now "${TIMERS[@]}" >/dev/null 2>&1 || true
    for u in "${found[@]}"; do rm -f "$SYSTEMD_DIR/$u"; done
    systemctl daemon-reload
    echo "   ✅ host-job units removed: staging has no scheduled jobs"
    exit 0
    ;;
  production) ;;
  *) die "environment must be staging or production (got '$ENVIRONMENT')" ;;
esac

changed=0
for u in "${UNITS[@]}"; do
  [ -f "$SRC/$u" ] || die "$SRC/$u is missing (gce-deploy ships infra/gcp/systemd)"
  if ! cmp -s "$SRC/$u" "$SYSTEMD_DIR/$u"; then
    install -m 0644 "$SRC/$u" "$SYSTEMD_DIR/$u"
    changed=1
  fi
done
[ "$changed" = 0 ] || systemctl daemon-reload

if [ ! -e "$LIVE_MARKER" ]; then
  systemctl disable --now "${TIMERS[@]}" >/dev/null 2>&1 || die "could not stop the host-job timers"
  for t in "${TIMERS[@]}"; do
    if systemctl is-active --quiet "$t" || systemctl is-enabled --quiet "$t"; then
      die "$t is still on without $LIVE_MARKER"
    fi
  done
  echo "   ✅ host-job timers installed and off: no $LIVE_MARKER (standby or rehearsal)"
  exit 0
fi

for t in "${TIMERS[@]}"; do
  if systemctl is-enabled --quiet "$t"; then
    echo "   ✅ $t: next $(systemctl show "$t" -p NextElapseUSecRealtime --value)"
  else
    echo "   ⚠️ $t is OFF, and production runs here: enable it (docs/GCP_MIGRATION.md, W7)"
  fi
done
