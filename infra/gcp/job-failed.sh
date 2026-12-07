#!/bin/bash
# OnFailure= handler for the production VM's host jobs (infra/gcp/systemd/daatan-job-failed@.service):
# one plain-text Telegram message to the clean channel, with the failed run's last journal lines.
#
#   job-failed.sh <unit>      e.g. job-failed.sh daatan-backup.service
#
# backup-db.sh, verify-backup.sh and the strip post their own alerts, so a failure there can
# bring two messages. This one also covers what they cannot: market-sync (no alert of its own),
# a kill at the unit's time limit, and an error before a script's own alert.
# Plain text, not HTML: a journal line with a `<` would get an HTML message refused. The lines are
# cut to 3000 bytes (Telegram takes 4096 characters), and iconv drops a character the cut split.
# Credentials come from ~/app/.env, read in a subshell as the backup scripts do. Without them
# (standby, rehearsal) it prints the message to the journal instead. It never fails.
# One message per unit per JOB_FAILED_COOLDOWN seconds (default 6 h): the checks run every 5 and
# 15 min and market-sync hourly, so a lasting fault would otherwise post on every run. Later
# failures within the cooldown are printed to the journal only. The backups and the strip run
# 12 h and 24 h apart, so every one of their failures still posts.
UNIT="${1:-}"
[ -n "$UNIT" ] || { echo "usage: job-failed.sh <unit>" >&2; exit 0; }
HOST=$(hostname)

# The failed run's own lines: its output (_SYSTEMD_INVOCATION_ID) and systemd's lines about it,
# such as "Failed with result 'timeout'" (INVOCATION_ID). All of the unit's lines if systemd has
# no invocation id for it.
INVOCATION=$(systemctl show -p InvocationID --value "$UNIT" 2>/dev/null)
if [ -n "$INVOCATION" ]; then
  JOURNAL=$(journalctl _SYSTEMD_INVOCATION_ID="$INVOCATION" + INVOCATION_ID="$INVOCATION" \
    -n 15 --no-pager -o cat 2>&1)
else
  JOURNAL=$(journalctl -u "$UNIT" -n 15 --no-pager -o cat 2>&1)
fi
TEXT="🚨 [production] $UNIT FAILED on $HOST at $(date -u +%Y-%m-%dT%H:%M:%SZ)
$(printf '%s\n' "$JOURNAL" | tail -c 3000 | iconv -c -f UTF-8 -t UTF-8)
Full output: journalctl -u $UNIT on $HOST"

STAMP="${JOB_FAILED_STATE_DIR:-/var/tmp/daatan-job-failed}/$UNIT"
COOLDOWN="${JOB_FAILED_COOLDOWN:-21600}"
if [ -f "$STAMP" ]; then
  AGO=$(( $(date +%s) - $(cat "$STAMP" 2>/dev/null || echo 0) ))
  if [ "$AGO" -lt "$COOLDOWN" ]; then
    echo "$UNIT failed again; last alert ${AGO} s ago, within the cooldown, so not posted:"
    printf '%s\n' "$TEXT"
    exit 0
  fi
fi

ENV_FILE="${HOME:-/home/ubuntu}/app/.env"
(
  set +eu
  # shellcheck disable=SC1090
  [ -f "$ENV_FILE" ] && source "$ENV_FILE" >/dev/null 2>&1
  if [ -z "${TELEGRAM_BOT_TOKEN:-}" ] || [ -z "${TELEGRAM_CHAT_ID:-}" ]; then
    echo "No Telegram credentials in $ENV_FILE; the alert would have been:"
    printf '%s\n' "$TEXT"
    exit 0
  fi
  if curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST \
    "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
    --data-urlencode "chat_id=${TELEGRAM_CLEAN_CHAT_ID:-$TELEGRAM_CHAT_ID}" \
    --data-urlencode "text=$TEXT" | grep -qx 200; then
    echo "⚠️ Alert sent to Telegram for $UNIT"
    mkdir -p "$(dirname "$STAMP")" && date +%s > "$STAMP"
  else
    echo "❌ Telegram did not accept the alert for $UNIT; it was:"
    printf '%s\n' "$TEXT"
  fi
)
exit 0
