#!/bin/bash
#
# DAATAN Disk Space Watchdog
# Checks disk usage and alerts Telegram if above threshold
#

set -e

# 85, not 90: a scheduled backup still needs ~4 GB and a migrating deploy ~2x the last
# pre-migrate dump; at 90% of 38 GB neither fits (daatan#2168).
THRESHOLD=${DISK_ALERT_THRESHOLD:-85}
ENVIRONMENT=${1:-staging}
# The EC2 instance id; elsewhere (the GCE VM, Daatan/platform#74) the metadata server refuses this
# path, and -f keeps its error page out of the HTML-mode alert.
INSTANCE_ID=$(curl -sf --max-time 3 http://169.254.169.254/latest/meta-data/instance-id 2>/dev/null) ||
    INSTANCE_ID=$(hostname)
# On a timer (the GCE unit sets ALERT_COOLDOWN_SECONDS) a full disk would alert every run: at most
# one alert per cooldown while it lasts. 0, the default, alerts every run, as on AWS where
# watchdog.yml runs this a few times a day.
ALERT_COOLDOWN_SECONDS=${ALERT_COOLDOWN_SECONDS:-0}
STAMP="${CHECK_STATE_DIR:-/var/tmp/daatan-checks}/disk-alert"

# Get usage of root partition
USAGE=$(df / | tail -1 | awk '{print $5}' | sed 's/%//')

echo "Disk usage: $USAGE% (Threshold: $THRESHOLD%)"

if [ "$USAGE" -gt "$THRESHOLD" ]; then
    if [ "$ALERT_COOLDOWN_SECONDS" -gt 0 ] && [ -f "$STAMP" ] &&
        [ $(( $(date +%s) - $(cat "$STAMP") )) -lt "$ALERT_COOLDOWN_SECONDS" ]; then
        echo "⚠️ Disk usage high; alerted $(( $(date +%s) - $(cat "$STAMP") )) s ago, within the cooldown"
        exit 0
    fi
    echo "⚠️ Disk usage high! Sending Telegram alert..."
    
    # We use direct curl here because this script runs on the server where we might
    # not have the full Node.js environment easily available for a simple check.
    # The environment variables should be available if sourced.
    
    # Prefer the app's .env by absolute path: run via SSM as root, ~ and the cwd may not
    # be /home/ubuntu (daatan#2168). Sourced with -e off so one unparseable line cannot
    # abort the only alert.
    ENV_FILE=/home/ubuntu/app/.env
    [ -f "$ENV_FILE" ] || ENV_FILE=.env
    if [ -f "$ENV_FILE" ]; then
        set +e
        # shellcheck disable=SC1090
        source "$ENV_FILE" >/dev/null 2>&1
        set -e
    fi

    if [ -n "$TELEGRAM_BOT_TOKEN" ] && [ -n "$TELEGRAM_CHAT_ID" ]; then
        MESSAGE="💾 <b>[$ENVIRONMENT] Critical: Disk Space Low</b>%0AInstance: <code>$INSTANCE_ID</code>%0AUsage: <b>$USAGE%</b> (Threshold: $THRESHOLD%)%0AImmediate action required!"
        
        CODE=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST \
            "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
            -d "chat_id=${TELEGRAM_CLEAN_CHAT_ID:-$TELEGRAM_CHAT_ID}" \
            -d "text=$MESSAGE" \
            -d "parse_mode=HTML") || CODE=000
        # Only a delivered alert starts the cooldown; one Telegram refused fails the run (on the
        # GCE timer, daatan-job-failed@ then posts the journal as plain text).
        if [ "$CODE" != 200 ]; then
            echo "❌ Telegram did not accept the alert (HTTP $CODE)"
            exit 1
        fi
        echo "✅ Alert sent to Telegram"
        if [ "$ALERT_COOLDOWN_SECONDS" -gt 0 ]; then
            mkdir -p "$(dirname "$STAMP")" && date +%s > "$STAMP"
        fi
    else
        echo "❌ Telegram not configured (missing env vars)"
        exit 1
    fi
else
    echo "✅ Disk space OK"
    rm -f "$STAMP"
fi
