#!/bin/bash
# Prepare a Google Compute Engine VM to run the daatan stack (Daatan/platform#71).
#
# Idempotent: infra/gcp/deploy-on-vm.sh runs it at the start of every deploy, and it is safe
# as a GCE startup-script too. Run as root. Staging only for now.
#
#   sudo bash infra/gcp/vm-bootstrap.sh staging
#
# What it ensures:
#   - Docker Engine + compose plugin, and the Google Cloud CLI (skipped when present: the
#     platform base startup script and Ubuntu's GCE image already provide them);
#   - /home/ubuntu/app, the path every deploy/backup script and the AWS boxes use, so the
#     compose project (and its `app_default` network) is named exactly as on AWS;
#   - /etc/hosts maps this environment's hostnames to 127.0.0.1, so the deploy's own health
#     checks (blue-green-deploy.sh Phase 7/8 curl https://staging.daatan.com) reach THIS box
#     while public DNS still points at AWS staging;
#   - a self-signed placeholder certificate for each hostname with no certificate yet, so
#     nginx can start, trusted by this host only (CA:FALSE, so it cannot sign anything else).
#     Once a real (not self-signed) certificate is at that path, the trust entry is dropped;
#   - the nightly 03:00 UTC power-off that EventBridge does for AWS staging
#     (terraform/staging_schedule.tf). A guest power-off stops a GCE instance (TERMINATED).
set -euo pipefail

ENVIRONMENT="${1:-staging}"
case "$ENVIRONMENT" in
    staging) DOMAINS=(staging.daatan.com next.daatan.com) ;;
    *) echo "❌ vm-bootstrap.sh: only 'staging' is supported so far (got '$ENVIRONMENT')"; exit 1 ;;
esac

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
for d in "${DOMAINS[@]}"; do
    LIVE="$APP_DIR/certbot/conf/live/$d"
    TRUST="/usr/local/share/ca-certificates/daatan-placeholder-$d.crt"
    if [ ! -s "$LIVE/fullchain.pem" ] || [ ! -s "$LIVE/privkey.pem" ]; then
        mkdir -p "$LIVE"
        openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
            -keyout "$LIVE/privkey.pem" -out "$LIVE/fullchain.pem" \
            -subj "/CN=$d" -addext "subjectAltName=DNS:$d" \
            -addext "basicConstraints=critical,CA:FALSE" \
            -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
            -addext "extendedKeyUsage=serverAuth" 2>/dev/null
        chmod 600 "$LIVE/privkey.pem"
        echo "   ⚠️  $d: no certificate, created a self-signed placeholder (see docs/GCP_MIGRATION.md)"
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

# ── Nightly power-off (staging) ────────────────────────────────────────────────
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
