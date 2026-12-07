#!/bin/bash
#
# DAATAN System Health Watchdog
# Checks CPU load and memory usage; alerts Telegram if above thresholds.
# Executes ON the server: the EC2 box via AWS SSM from watchdog.yml, or the GCE VM from its
# daatan-health-check.timer (Daatan/platform#74).
#

set -e

MEM_THRESHOLD=90     # percent used
LOAD_MULTIPLIER=2    # alert if load1 > cores × this
ENVIRONMENT=${1:-staging}
# The EC2 instance id; elsewhere (the GCE VM) the metadata server refuses this path, and -f keeps
# its error page out of the HTML-mode alert.
INSTANCE_ID=$(curl -sf --max-time 3 http://169.254.169.254/latest/meta-data/instance-id 2>/dev/null) ||
    INSTANCE_ID=$(hostname)
# On the GCE timer (every 5 min, ALERT_COOLDOWN_SECONDS set by host-job.sh) a lasting condition
# would alert every run: at most one memory and one CPU alert per cooldown while it lasts. 0, the
# default, alerts every run, as on AWS where watchdog.yml runs this a few times a day.
ALERT_COOLDOWN_SECONDS=${ALERT_COOLDOWN_SECONDS:-0}
STATE_DIR="${CHECK_STATE_DIR:-/var/tmp/daatan-checks}"

# Sourced with -e off, as check-disk-space.sh does (daatan#2168): one unparseable line must not
# end the check before it can alert.
ENV_FILE=~/app/.env
[ -f "$ENV_FILE" ] || ENV_FILE=.env
if [ -f "$ENV_FILE" ]; then
    set +e
    # shellcheck disable=SC1090
    source "$ENV_FILE" >/dev/null 2>&1
    set -e
fi
# Overridable for the tests only.
MEMINFO="${PROC_MEMINFO:-/proc/meminfo}"
LOADAVG="${PROC_LOADAVG:-/proc/loadavg}"

# cooled_down NAME: true unless NAME alerted within the cooldown.
cooled_down() {
    local stamp="$STATE_DIR/$1-alert"
    [ "$ALERT_COOLDOWN_SECONDS" -gt 0 ] && [ -f "$stamp" ] || return 0
    [ $(( $(date +%s) - $(cat "$stamp") )) -ge "$ALERT_COOLDOWN_SECONDS" ]
}
mark_alerted() {
    [ "$ALERT_COOLDOWN_SECONDS" -gt 0 ] || return 0
    mkdir -p "$STATE_DIR" && date +%s > "$STATE_DIR/$1-alert"
}

# send_alert MSG: true only when Telegram accepted it. Called under && or ||, where set -e is
# off, so every failure here is an explicit return.
UNDELIVERED=0
send_alert() {
    local msg="$1" code
    if [ -z "${TELEGRAM_BOT_TOKEN:-}" ] || [ -z "${TELEGRAM_CHAT_ID:-}" ]; then
        echo "⚠️ Telegram not configured — alert suppressed"
        UNDELIVERED=1
        return 1
    fi
    code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST \
        "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
        -d "chat_id=${TELEGRAM_CLEAN_CHAT_ID:-$TELEGRAM_CHAT_ID}" \
        -d "text=$msg" \
        -d "parse_mode=HTML") || code=000
    if [ "$code" != 200 ]; then
        echo "❌ Telegram did not accept the alert (HTTP $code)"
        UNDELIVERED=1
        return 1
    fi
    echo "✅ Alert sent to Telegram"
}

# ── Memory ──────────────────────────────────────────────────────────────────
TOTAL_KB=$(grep MemTotal "$MEMINFO" | awk '{print $2}')
AVAIL_KB=$(grep MemAvailable "$MEMINFO" | awk '{print $2}')
USED_KB=$((TOTAL_KB - AVAIL_KB))
USED_PCT=$((USED_KB * 100 / TOTAL_KB))
USED_MB=$((USED_KB / 1024))
TOTAL_MB=$((TOTAL_KB / 1024))

echo "Memory: ${USED_MB}MB / ${TOTAL_MB}MB (${USED_PCT}%)"

if [ "$USED_PCT" -gt "$MEM_THRESHOLD" ]; then
    if cooled_down memory; then
        echo "⚠️ Memory usage high — sending alert..."
        MSG="🧠 <b>[${ENVIRONMENT}] Critical: Memory Pressure</b>%0AInstance: <code>${INSTANCE_ID}</code>%0AMemory: <b>${USED_MB} MB / ${TOTAL_MB} MB (${USED_PCT}%)</b>%0AHigh memory usage may cause OOM kills or severe slowdowns."
        send_alert "$MSG" && mark_alerted memory
    else
        echo "⚠️ Memory usage high; already alerted within the cooldown"
    fi
else
    echo "✅ Memory OK"
    rm -f "$STATE_DIR/memory-alert"
fi

# ── CPU load ────────────────────────────────────────────────────────────────
CPU_CORES=$(nproc)
LOAD1=$(cut -d' ' -f1 "$LOADAVG")
LOAD5=$(cut -d' ' -f2 "$LOADAVG")
LOAD_THRESHOLD=$(( CPU_CORES * LOAD_MULTIPLIER ))

echo "CPU load: $LOAD1 (1m) / $LOAD5 (5m) — Cores: $CPU_CORES — Threshold: $LOAD_THRESHOLD"

# awk, not bc: the GCE image has no bc, and under set -e its absence would end the check here.
if awk -v l="$LOAD1" -v t="$LOAD_THRESHOLD" 'BEGIN { exit !(l > t) }'; then
    if cooled_down cpu; then
        echo "⚠️ High CPU load — sending alert..."
        MSG="🔥 <b>[${ENVIRONMENT}] Critical: High CPU Load</b>%0AInstance: <code>${INSTANCE_ID}</code>%0ALoad avg: <b>${LOAD1} (1m) / ${LOAD5} (5m)</b>%0ACPU cores: ${CPU_CORES} — sustained load above ${LOAD_THRESHOLD}x normal."
        send_alert "$MSG" && mark_alerted cpu
    else
        echo "⚠️ High CPU load; already alerted within the cooldown"
    fi
else
    echo "✅ CPU load OK"
    rm -f "$STATE_DIR/cpu-alert"
fi

# ── App container memory-pressure restart (daatan#1725 proposal 5) ──────────
# /api/health returns status:"memory-pressure" (HTTP 503) once RSS crosses
# 1600 MB (src/app/api/health/route.ts) -- below the 2 GiB cgroup limit
# (blue-green-deploy.sh's `docker run --memory 2g`). That alone changes
# nothing: `--restart unless-stopped` restarts on process *exit*, not on a
# failed check, so this is the piece that closes the loop. `docker restart`
# sends SIGTERM first (graceful, drains in-flight requests) before SIGKILL,
# well ahead of the cgroup's hard limit.
#
# Scoped to memory-pressure only: a plain "degraded" status means the DB
# check failed, which restarting the app container cannot fix and could
# turn into a restart loop for no benefit.
#
# Requires 2 consecutive 5-min readings (a state file surviving between runs,
# reset by a healthy reading or after acting) before restarting, so one
# transient GC-pause spike doesn't recycle the app for nothing.
case "$ENVIRONMENT" in
    production) CONTAINER=daatan-app ;;
    staging)    CONTAINER=daatan-app-staging ;;
    *)          CONTAINER="" ;;
esac

if [ -n "$CONTAINER" ]; then
    STATE_FILE="${PRESSURE_STATE_FILE:-/tmp/daatan-${ENVIRONMENT}-memory-pressure-count}"
    # daatan-app runs on a private Docker bridge network with no published host
    # port, so a curl from the EC2 host itself always gets connection-refused --
    # exec into the container's own network namespace instead, same as
    # blue-green-deploy.sh's own working health check.
    HEALTH_BODY=$(docker exec "$CONTAINER" wget -qO- --timeout=5 http://127.0.0.1:3000/api/health 2>/dev/null || echo "")
    HEALTH_STATUS=$(echo "$HEALTH_BODY" | grep -oE '"status"[[:space:]]*:[[:space:]]*"[^"]*"' | sed 's/.*"\([^"]*\)"$/\1/')

    echo "App health status (${CONTAINER}): ${HEALTH_STATUS:-unreachable}"

    if [ "$HEALTH_STATUS" = "memory-pressure" ]; then
        COUNT=$(( $(cat "$STATE_FILE" 2>/dev/null || echo 0) + 1 ))
        echo "$COUNT" > "$STATE_FILE"
        echo "⚠️ Memory pressure observed (${COUNT} consecutive reading(s))"

        if [ "$COUNT" -ge 2 ]; then
            echo "⚠️ Sustained memory pressure — restarting ${CONTAINER}..."
            rm -f "$STATE_FILE"
            if docker restart "$CONTAINER" > /dev/null; then
                MSG="♻️ <b>[${ENVIRONMENT}] Restarted ${CONTAINER}</b>%0AReason: sustained memory pressure (RSS above 1600 MB for 2 consecutive checks)%0AInstance: <code>${INSTANCE_ID}</code>"
                send_alert "$MSG" || true
            else
                MSG="🔴 <b>[${ENVIRONMENT}] Failed to restart ${CONTAINER}</b>%0AMemory pressure persists and the restart itself failed — manual intervention needed.%0AInstance: <code>${INSTANCE_ID}</code>"
                send_alert "$MSG" || true
            fi
        fi
    else
        rm -f "$STATE_FILE"
    fi
fi

# An alert that did not go out fails the run: on the GCE timer, daatan-job-failed@ then posts these
# journal lines as plain text. Nothing reads the exit status of the SSM run on AWS.
exit "$UNDELIVERED"
