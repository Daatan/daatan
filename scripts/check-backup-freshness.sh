#!/bin/bash
# How old is the newest production DB backup, or snapshot-strip archive? Run by watchdog.yml
# (daatan#1957, #2434), which alerts on the answer.
#
#   check-backup-freshness.sh backup|strip
#
# Where it looks:
#   - PROD_PLATFORM unset (production on AWS): S3 only, as always.
#   - PROD_PLATFORM=gce (Daatan/platform#74): the newer of S3 and GCS. Production stops writing
#     to S3 at the window's W1 and starts on GCS at W7, so S3 covers the hours in between. A GCS
#     that never gets a backup still shows, once the last S3 one passes the limit.
#   - ONLY_GCS=1 (backup.yml with production on GCE, daatan#2466): GCS alone, whatever
#     PROD_PLATFORM says, and S3 is never asked. Since the cutover no S3 object can be a backup
#     of the live database, and a release gate must not go red because the AWS bucket or role
#     is gone (Daatan/platform#76).
#
# Writes state=fresh|stale|error to $GITHUB_OUTPUT (stdout without it), and for stale and error
# also alert_key and detail. A listing that fails, or a timestamp it cannot read, is
# state=error: a watchdog problem, not proof the backups are stale. Exits 0 except on bad usage.
# Env: MAX_AGE_HOURS (default 14 for backup, 72 for strip; a positive whole number, anything else
# is bad usage), S3_BUCKET, GCS_BUCKET, PROD_PLATFORM, ONLY_GCS, NOW (epoch seconds, for tests).
set -uo pipefail

KIND="${1:-}"
S3_BUCKET="${S3_BUCKET:-daatan-db-backups-272007598366}"
GCS_BUCKET="${GCS_BUCKET:-daatan-prod-backups-654644841675}"
NOW="${NOW:-$(date -u +%s)}"
OUT="${GITHUB_OUTPUT:-/dev/stdout}"

case "$KIND" in
  backup)
    S3_PREFIX=backups/
    # Exactly the glob backup-db.sh lists: backups/incoming/ holds dumps not yet verified, and
    # GCS's `*` never crosses a `/`.
    GCS_GLOB="gs://$GCS_BUCKET/backups/*.sql.gz"
    MAX_AGE_HOURS="${MAX_AGE_HOURS:-14}"
    ;;
  strip)
    S3_PREFIX=archive/context-snapshot-sources/
    GCS_GLOB="gs://$GCS_BUCKET/archive/context-snapshot-sources/*"
    MAX_AGE_HOURS="${MAX_AGE_HOURS:-72}"
    ;;
  *) echo "usage: check-backup-freshness.sh backup|strip (got '$KIND')" >&2; exit 2 ;;
esac
# `[ "$AGE_H" -ge "$MAX_AGE_HOURS" ]` is false, not an error, for a limit that is not a number,
# and every backup would then read as fresh.
case "$MAX_AGE_HOURS" in
  '' | *[!0-9]* | 0*) echo "MAX_AGE_HOURS must be a positive whole number (got '$MAX_AGE_HOURS')" >&2; exit 2 ;;
esac
case "${ONLY_GCS:-}" in
  '' | 0 | 1) ;;
  *) echo "ONLY_GCS must be 1, 0 or unset (got '$ONLY_GCS')" >&2; exit 2 ;;
esac

ERR=$(mktemp)
trap 'rm -f "$ERR"' EXIT

emit() { printf '%s\n' "$@" >> "$OUT"; }
error() {
  echo "::warning::$1"
  emit "state=error" "alert_key=$KIND-freshness-error-$(date -u -d "@$NOW" +%Y%m%d)" "detail=$1"
  exit 0
}

# Each prints "<time><TAB><url>" for its newest object, or nothing when there is none.
newest_s3() {
  local json
  # JSON, not text: with --output text the CLI applies --query to each 1000-key page.
  json=$(aws s3api list-objects-v2 --bucket "$S3_BUCKET" --prefix "$S3_PREFIX" \
    --query 'sort_by(Contents || `[]`, &LastModified)[-1].[LastModified, Key]' \
    --output json 2>"$ERR") || return 1
  printf '%s' "$json" | jq -r --arg b "$S3_BUCKET" \
    'if . == null then empty else "\(.[0])\ts3://\($b)/\(.[1])" end'
}
newest_gcs() {
  local list
  if ! list=$(gcloud storage objects list "$GCS_GLOB" --format='value(update_time,name)' 2>"$ERR"); then
    grep -q 'matched no objects' "$ERR" || return 1
    list=""
  fi
  # update_time is ISO 8601 in UTC, so the text order is the time order.
  printf '%s\n' "$list" | sort | tail -n 1 |
    awk -F'\t' -v b="$GCS_BUCKET" 'NF == 2 && $1 != "" { print $1 "\tgs://" b "/" $2 }'
}

CANDIDATES=()
if [ "${ONLY_GCS:-}" = 1 ]; then
  echo "ONLY_GCS=1: GCS only, S3 not asked"
elif S3=$(newest_s3); then
  [ -z "$S3" ] || CANDIDATES+=("$S3")
else
  error "could not list s3://$S3_BUCKET/$S3_PREFIX: $(head -c 200 "$ERR" | tr '\n' ' ')"
fi
if [ "${ONLY_GCS:-}" = 1 ] || [ "${PROD_PLATFORM:-}" = gce ]; then
  if GCS=$(newest_gcs); then
    [ -z "$GCS" ] || CANDIDATES+=("$GCS")
  else
    error "could not list $GCS_GLOB: $(head -c 200 "$ERR" | tr '\n' ' ')"
  fi
else
  echo "PROD_PLATFORM is not gce: S3 only"
fi

NEWEST=0
NEWEST_URL=""
for c in "${CANDIDATES[@]}"; do
  t="${c%%$'\t'*}"
  url="${c#*$'\t'}"
  # `date -d ""` succeeds with today's midnight, so an empty time would read as fresh.
  [ -n "$t" ] && [ "$t" != None ] && [ "$t" != null ] || error "no timestamp for $url"
  epoch=$(date -u -d "$t" +%s 2>/dev/null) || error "unreadable timestamp '$t' for $url"
  echo "Newest in ${url%%://*}: $url ($t)"
  if [ "$epoch" -gt "$NEWEST" ]; then
    NEWEST=$epoch
    NEWEST_URL=$url
  fi
done

if [ -z "$NEWEST_URL" ]; then
  AGE_H=999
  DETAIL="no $KIND objects found"
  KEY=none
else
  AGE_H=$(( (NOW - NEWEST) / 3600 ))
  DETAIL="$NEWEST_URL is ${AGE_H} h old"
  KEY="${NEWEST_URL//[^A-Za-z0-9._-]/_}"
fi
echo "Newest $KIND: ${NEWEST_URL:-none}, age ${AGE_H} h (limit ${MAX_AGE_HOURS} h)"
if [ "$AGE_H" -ge "$MAX_AGE_HOURS" ]; then
  emit "state=stale" "alert_key=$KIND-freshness-stale-$KEY" "detail=$DETAIL"
else
  emit "state=fresh"
fi
