#!/bin/bash
# Fetch environment variables from AWS Secrets Manager, or from Google Secret Manager with
# DEPLOY_PLATFORM=gcp (production and staging both run on GCE VMs today), and write to .env
# On AWS, falls back silently if the secret is inaccessible (deploy continues with existing .env)
# Usage: ./scripts/fetch-secrets.sh [staging|prod]
#
# DEPLOY_PLATFORM=gcp (opt-in, Daatan/platform#71): read the same-named secret from Google
# Secret Manager instead, as the VM's service account. There a failed read is fatal: a GCE
# box has no older .env worth falling back to. On GCP only (platform#74):
#   - DAATAN_ENV_SECRET names another secret (infra/gcp/deploy-on-vm.sh: the rehearsal bundle).
#   - daatan-env-prod is read only on the live box, the one with /etc/daatan/gce-live. Before the
#     cutover the production VM holds a restored copy of real users, and the real keys would let
#     it mail them, push to them and post to Telegram while AWS is still production.
#   - A *-rehearsal secret must leave the outbound keys below empty; otherwise no .env is written.

ENVIRONMENT=${1:-prod}

# Map deploy environment names to Secrets Manager names.
# blue-green-deploy.sh uses "production" but the secret is named "daatan-env-prod".
case "$ENVIRONMENT" in
  production) SECRET_SUFFIX="prod" ;;
  *)          SECRET_SUFFIX="$ENVIRONMENT" ;;
esac
SECRET_NAME="daatan-env-${SECRET_SUFFIX}"

# Keys that reach real people or outside services: mail, Telegram, web push, search-engine
# pings, the bot runner, and the GitHub token that Telegram /rollback used (removed in daatan#2497;
# kept here while the key can still sit in a secret blob).
REHEARSAL_EMPTY_KEYS=(RESEND_API_KEY TELEGRAM_BOT_TOKEN VAPID_PRIVATE_KEY INDEXNOW_KEY
  GOOGLE_INDEXING_PRIVATE_KEY BOT_RUNNER_SECRET GH_ROLLBACK_TOKEN)

if [ "${DEPLOY_PLATFORM:-aws}" = "gcp" ]; then
  GCP_PROJECT="${GCP_PROJECT:-daatan}"
  SECRET_NAME="${DAATAN_ENV_SECRET:-$SECRET_NAME}"
  LIVE_MARKER="${DAATAN_LIVE_MARKER:-/etc/daatan/gce-live}"
  if [ "$SECRET_NAME" = daatan-env-prod ] && [ ! -e "$LIVE_MARKER" ]; then
    echo "❌ Refusing to read daatan-env-prod: no $LIVE_MARKER, so this is not the live box (docs/GCP_MIGRATION.md)"
    exit 1
  fi
  echo "🔐 Fetching secrets from Google Secret Manager: ${GCP_PROJECT}/${SECRET_NAME}"
  # To a temp file first, so a failed read never truncates an existing .env.
  if ! gcloud secrets versions access latest --secret="$SECRET_NAME" --project="$GCP_PROJECT" \
      --out-file=.env.fetch 2>.env.fetch.err || [ ! -s .env.fetch ]; then
    echo "❌ Could not fetch ${SECRET_NAME} from Secret Manager:"
    cat .env.fetch.err
    rm -f .env.fetch .env.fetch.err
    exit 1
  fi
  chmod 600 .env.fetch
  if [[ "$SECRET_NAME" == *-rehearsal ]]; then
    # Key names only; a value is never printed. `KEY=`, `KEY=""` and `KEY=''` count as empty.
    SET_KEYS=$(grep -E "^($(IFS='|'; echo "${REHEARSAL_EMPTY_KEYS[*]}"))=" .env.fetch |
      grep -vE "^[A-Z_]+=(\"\"|'')?[[:space:]]*$" | cut -d= -f1 | sort -u | tr '\n' ' ' || true)
    if [ -n "$SET_KEYS" ]; then
      echo "❌ ${SECRET_NAME} sets outbound keys a rehearsal must not have: ${SET_KEYS}"
      rm -f .env.fetch .env.fetch.err
      exit 1
    fi
    echo "✅ ${SECRET_NAME}: no outbound keys (${REHEARSAL_EMPTY_KEYS[*]})"
  fi
  mv .env.fetch .env
  rm -f .env.fetch.err
  echo "✅ .env written from ${SECRET_NAME} (Secret Manager)"
  exit 0
fi

echo "🔐 Fetching secrets from AWS Secrets Manager: ${SECRET_NAME}"

SECRET_VALUE=$(aws secretsmanager get-secret-value \
  --secret-id "$SECRET_NAME" \
  --query "SecretString" \
  --output text 2>&1)

if [ $? -ne 0 ] || [ -z "$SECRET_VALUE" ]; then
  echo "⚠️ Could not fetch ${SECRET_NAME} from Secrets Manager — falling back to existing .env"
  exit 0
fi

echo "$SECRET_VALUE" > .env
echo "✅ .env written from ${SECRET_NAME}"
