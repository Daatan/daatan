#!/bin/bash
# Prepare a Google Compute Engine VM to run the daatan stack (Daatan/platform#71).
#
# Idempotent: infra/gcp/deploy-on-vm.sh runs it at the start of every deploy. Run as root, from
# the unpacked deploy files: it runs install-host-jobs.sh from its own directory, so it cannot
# run alone (as a GCE startup-script, say).
#
#   sudo bash infra/gcp/vm-bootstrap.sh staging|production
#   sudo REQUIRE_REAL_CERTS=1 bash infra/gcp/vm-bootstrap.sh production   # the live box (platform#74)
#
# What it ensures:
#   - Docker Engine + compose plugin, and the Google Cloud CLI (skipped when present: the
#     platform base startup script and Ubuntu's GCE image already provide them);
#   - containers cannot reach the VM's metadata server (systemd/daatan-block-metadata.service);
#   - /home/ubuntu/app, the path every deploy/backup script and the AWS boxes use, so the
#     compose project (and its `app_default` network) is named exactly as on AWS;
#   - /etc/hosts maps this environment's hostnames to 127.0.0.1, so the deploy's own health
#     checks (blue-green-deploy.sh Phase 7/8 curl https://staging.daatan.com) reach THIS box
#     wherever public DNS points;
#   - a self-signed placeholder certificate for each hostname with no certificate yet, so
#     nginx can start, trusted by this host only (CA:FALSE, so it cannot sign anything else).
#     Once a real (not self-signed) certificate is at that path, the trust entry is dropped;
#   - production only: the systemd timers for backup, snapshot strip and market sync
#     (install-host-jobs.sh), stopped unless /etc/daatan/gce-live says production runs here;
#   - staging only: the nightly 03:00 UTC power-off. A guest power-off stops a GCE instance (TERMINATED).
#     Production never powers off: the timer is removed if a staging-style run left one there.
#
# REQUIRE_REAL_CERTS=1 (deploy-on-vm.sh sets it on the live production box, the one with
# /etc/daatan/gce-live): each certificate must be a real one, not the placeholder, valid for 7
# more days, and cover its hostnames. Otherwise this fails: daatan.com sends HSTS with
# includeSubDomains, so a browser will not click through a bad certificate.
set -euo pipefail

ENVIRONMENT="${1:-staging}"
REQUIRE_REAL_CERTS="${REQUIRE_REAL_CERTS:-0}"
# DOMAINS: the hostnames pinned to this box. CERT_SANS: one entry per certificate directory
# (certbot/conf/live/<name>, as the nginx config reads it) and the names it must cover.
declare -A CERT_SANS
case "$ENVIRONMENT" in
    staging)
        DOMAINS=(staging.daatan.com next.daatan.com)
        CERT_NAMES=(staging.daatan.com next.daatan.com)
        CERT_SANS=([staging.daatan.com]="staging.daatan.com" [next.daatan.com]="next.daatan.com")
        ;;
    production)
        # The names nginx-prod-ssl.conf serves, plus prod.daatan.com, which the daatan.com
        # certificate also covers on AWS. api.daatan.com has no certificate (Mark, 2026-12-06).
        DOMAINS=(daatan.com www.daatan.com prod.daatan.com elections.daatan.com)
        CERT_NAMES=(daatan.com elections.daatan.com)
        CERT_SANS=([daatan.com]="daatan.com www.daatan.com prod.daatan.com" [elections.daatan.com]="elections.daatan.com")
        ;;
    *) echo "❌ vm-bootstrap.sh: environment must be staging or production (got '$ENVIRONMENT')"; exit 1 ;;
esac
[[ "$REQUIRE_REAL_CERTS" =~ ^[01]$ ]] || { echo "❌ REQUIRE_REAL_CERTS must be 0 or 1"; exit 1; }

[ "$(id -u)" = 0 ] || { echo "❌ vm-bootstrap.sh must run as root"; exit 1; }

APP_DIR=/home/ubuntu/app
APT=(apt-get -o DPkg::Lock::Timeout=600 -yq)
export DEBIAN_FRONTEND=noninteractive

echo "🧰 vm-bootstrap ($ENVIRONMENT)"

# ── Docker Engine + compose plugin ─────────────────────────────────────────────
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
    echo "   Installing Docker Engine + compose plugin..."
    "${APT[@]}" update
    "${APT[@]}" install ca-certificates curl gnupg
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    # shellcheck disable=SC1091
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
        > /etc/apt/sources.list.d/docker.list
    "${APT[@]}" update
    "${APT[@]}" install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker >/dev/null 2>&1 || true
echo "   ✅ $(docker --version) / compose $(docker compose version --short)"

# ── Containers off the metadata server (Daatan/platform#58) ────────────────────
BLOCK_UNIT=daatan-block-metadata.service
BLOCK_SRC="$(dirname "${BASH_SOURCE[0]}")/systemd/$BLOCK_UNIT"
if ! cmp -s "$BLOCK_SRC" "/etc/systemd/system/$BLOCK_UNIT"; then
    install -m 0644 "$BLOCK_SRC" "/etc/systemd/system/$BLOCK_UNIT"
    systemctl daemon-reload
fi
systemctl enable "$BLOCK_UNIT" >/dev/null 2>&1
# restart, not start: the unit stays "active" even if something removed the rule.
systemctl restart "$BLOCK_UNIT"
iptables -C DOCKER-USER -d 169.254.169.254/32 -p tcp -m tcp ! --dport 53 -j REJECT --reject-with icmp-port-unreachable ||
    { echo "❌ the metadata server is still open to containers"; exit 1; }
echo "   ✅ containers cannot reach the metadata server"

# ── Google Cloud CLI (Secret Manager reads, Artifact Registry token) ───────────
if ! command -v gcloud >/dev/null 2>&1; then
    echo "   Installing the Google Cloud CLI..."
    "${APT[@]}" update
    "${APT[@]}" install apt-transport-https ca-certificates gnupg curl
    curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg | gpg --dearmor --yes -o /usr/share/keyrings/cloud.google.gpg
    echo "deb [signed-by=/usr/share/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main" \
        > /etc/apt/sources.list.d/google-cloud-sdk.list
    "${APT[@]}" update
    "${APT[@]}" install google-cloud-cli
fi
echo "   ✅ $(gcloud --version 2>/dev/null | head -1)"

# ── App directory ──────────────────────────────────────────────────────────────
mkdir -p "$APP_DIR/scripts" "$APP_DIR/infra/nginx" "$APP_DIR/certbot/www" "$APP_DIR/certbot/conf" "$APP_DIR/backups"

# ── Hostnames → this box ───────────────────────────────────────────────────────
HOSTS_BEGIN="# BEGIN daatan vm-bootstrap"
HOSTS_END="# END daatan vm-bootstrap"
HOSTS_BLOCK=$(printf '%s\n127.0.0.1 %s\n%s' "$HOSTS_BEGIN" "${DOMAINS[*]}" "$HOSTS_END")
if ! grep -qxF "127.0.0.1 ${DOMAINS[*]}" /etc/hosts; then
    sed -i "/^$HOSTS_BEGIN\$/,/^$HOSTS_END\$/d" /etc/hosts
    printf '%s\n' "$HOSTS_BLOCK" >> /etc/hosts
    echo "   ✅ /etc/hosts: ${DOMAINS[*]} → 127.0.0.1"
fi

# ── TLS: placeholder certificate where none exists ─────────────────────────────
# A Let's Encrypt certificate is never self-signed; the placeholder always is.
is_self_signed() {
    [ "$(openssl x509 -in "$1" -noout -issuer 2>/dev/null | sed 's/^issuer=//')" = \
      "$(openssl x509 -in "$1" -noout -subject 2>/dev/null | sed 's/^subject=//')" ]
}
TRUST_CHANGED=0
CERT_PROBLEMS=()
for d in "${CERT_NAMES[@]}"; do
    LIVE="$APP_DIR/certbot/conf/live/$d"
    TRUST="/usr/local/share/ca-certificates/daatan-placeholder-$d.crt"
    read -r -a SANS <<< "${CERT_SANS[$d]}"
    if [ ! -s "$LIVE/fullchain.pem" ] || [ ! -s "$LIVE/privkey.pem" ]; then
        [ "$REQUIRE_REAL_CERTS" = 0 ] || { echo "❌ $d: no certificate at $LIVE"; exit 1; }
        mkdir -p "$LIVE"
        SAN_EXT=$(printf 'DNS:%s,' "${SANS[@]}")
        openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
            -keyout "$LIVE/privkey.pem" -out "$LIVE/fullchain.pem" \
            -subj "/CN=$d" -addext "subjectAltName=${SAN_EXT%,}" \
            -addext "basicConstraints=critical,CA:FALSE" \
            -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
            -addext "extendedKeyUsage=serverAuth" 2>/dev/null
        chmod 600 "$LIVE/privkey.pem"
        echo "   ⚠️  $d: no certificate, created a self-signed placeholder (see docs/GCP_MIGRATION.md)"
    fi
    if [ "$REQUIRE_REAL_CERTS" = 1 ]; then
        if is_self_signed "$LIVE/fullchain.pem"; then
            CERT_PROBLEMS+=("$d: the self-signed placeholder")
        elif ! openssl x509 -in "$LIVE/fullchain.pem" -noout -checkend 604800 >/dev/null; then
            CERT_PROBLEMS+=("$d: expires within 7 days")
        fi
        for h in "${SANS[@]}"; do
            openssl x509 -in "$LIVE/fullchain.pem" -noout -checkhost "$h" 2>/dev/null | grep -q ' does match ' ||
                CERT_PROBLEMS+=("$d: does not cover $h")
        done
    fi
    if is_self_signed "$LIVE/fullchain.pem"; then
        if ! cmp -s "$LIVE/fullchain.pem" "$TRUST"; then
            cp "$LIVE/fullchain.pem" "$TRUST"
            TRUST_CHANGED=1
        fi
    elif [ -f "$TRUST" ]; then
        rm -f "$TRUST"
        TRUST_CHANGED=1
        echo "   ✅ $d: real certificate in place, placeholder trust removed"
    fi
done
if [ "$TRUST_CHANGED" = 1 ]; then
    update-ca-certificates --fresh >/dev/null
fi
if [ "${#CERT_PROBLEMS[@]}" -gt 0 ]; then
    printf '❌ certificate: %s\n' "${CERT_PROBLEMS[@]}"
    echo "❌ REQUIRE_REAL_CERTS=1: the live box needs real certificates (docs/GCP_MIGRATION.md)"
    exit 1
fi
[ "$REQUIRE_REAL_CERTS" = 0 ] || echo "   ✅ certificates: real, valid 7+ days, cover ${DOMAINS[*]}"

# ── Scheduled host jobs (production only; off unless /etc/daatan/gce-live) ──────
bash "$(dirname "${BASH_SOURCE[0]}")/install-host-jobs.sh" "$ENVIRONMENT"

# ── Nightly power-off (staging only) ───────────────────────────────────────────
if [ "$ENVIRONMENT" != staging ]; then
    if [ -e /etc/systemd/system/daatan-staging-stop.timer ] || [ -e /etc/systemd/system/daatan-staging-stop.service ]; then
        systemctl disable --now daatan-staging-stop.timer >/dev/null 2>&1 || true
        rm -f /etc/systemd/system/daatan-staging-stop.timer /etc/systemd/system/daatan-staging-stop.service
        systemctl daemon-reload
        echo "   ✅ daatan-staging-stop.timer removed: $ENVIRONMENT never powers off on a timer"
    fi
    echo "✅ vm-bootstrap done"
    exit 0
fi
cat > /etc/systemd/system/daatan-staging-stop.service <<'UNIT'
[Unit]
Description=Power off daatan staging nightly (mirrors the AWS EventBridge staging stop)

[Service]
Type=oneshot
ExecStart=/usr/bin/systemctl poweroff
UNIT
cat > /etc/systemd/system/daatan-staging-stop.timer <<'UNIT'
[Unit]
Description=Nightly 03:00 UTC power-off of daatan staging

[Timer]
OnCalendar=*-*-* 03:00:00 UTC

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now daatan-staging-stop.timer >/dev/null
echo "   ✅ daatan-staging-stop.timer: next $(systemctl show daatan-staging-stop.timer -p NextElapseUSecRealtime --value)"

echo "✅ vm-bootstrap done"
