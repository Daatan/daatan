#!/bin/bash
# How old is the newest production DB backup, or snapshot-strip archive? Run by watchdog.yml
# (daatan#1957, #2434), which alerts on the answer.
#
#   check-backup-freshness.sh backup|strip
#
# It looks at the GCS backup bucket, the only one there is (production is the GCE VM since
# 2026-12-07, Daatan/platform#74; the S3 bucket is deleted, Daatan/platform#76). PROD_PLATFORM and
# ONLY_GCS, which workflows still pass, are not read.
#
# Writes state=fresh|stale|error to $GITHUB_OUTPUT (stdout without it), and for stale and error
# also alert_key and detail. A listing that fails, or a timestamp it cannot read, is
# state=error: a watchdog problem, not proof the backups are stale. Exits 0 except on bad usage.
# Env: MAX_AGE_HOURS (default 14 for backup, 72 for strip; a positive whole number, anything else
# is bad usage), GCS_BUCKET, NOW (epoch seconds, for tests).
set -uo pipefail

KIND="${1:-}"
GCS_BUCKET="${GCS_BUCKET:-daatan-prod-backups-654644841675}"
NOW="${NOW:-$(date -u +%s)}"
OUT="${GITHUB_OUTPUT:-/dev/stdout}"

case "$KIND" in
  backup)
    # Exactly the glob backup-db.sh lists: backups/incoming/ holds dumps not yet verified, and
    # GCS's `*` never crosses a `/`.
    GCS_GLOB="gs://$GCS_BUCKET/backups/*.sql.gz"
    MAX_AGE_HOURS="${MAX_AGE_HOURS:-14}"
    ;;
  strip)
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
ERR=$(mktemp)
trap 'rm -f "$ERR"' EXIT

emit() { printf '%s\n' "$@" >> "$OUT"; }
error() {
  echo "::warning::$1"
  emit "state=error" "alert_key=$KIND-freshness-error-$(date -u -d "@$NOW" +%Y%m%d)" "detail=$1"
  exit 0
}

# Prints "<time><TAB><url>" for the newest object, or nothing when there is none.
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

NEWEST=0
NEWEST_URL=""
FOUND=$(newest_gcs) || error "could not list $GCS_GLOB: $(head -c 200 "$ERR" | tr '\n' ' ')"
if [ -n "$FOUND" ]; then
  t="${FOUND%%$'\t'*}"
  url="${FOUND#*$'\t'}"
  NEWEST=$(date -u -d "$t" +%s 2>/dev/null) || error "unreadable timestamp '$t' for $url"
  NEWEST_URL=$url
  echo "Newest in gs: $url ($t)"
fi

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
