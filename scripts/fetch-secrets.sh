#!/bin/bash
# Fetch environment variables from AWS Secrets Manager and write to .env
# Falls back silently if the secret is inaccessible (deploy continues with existing .env)
# Usage: ./scripts/fetch-secrets.sh [staging|prod]
#
# DEPLOY_PLATFORM=gcp (opt-in, Daatan/platform#71): read the same-named secret from Google
# Secret Manager instead, as the VM's service account. There a failed read is fatal: a GCE
# box has no older .env worth falling back to.

ENVIRONMENT=${1:-prod}

# Map deploy environment names to Secrets Manager names.
# blue-green-deploy.sh uses "production" but the secret is named "daatan-env-prod".
case "$ENVIRONMENT" in
  production) SECRET_SUFFIX="prod" ;;
  *)          SECRET_SUFFIX="$ENVIRONMENT" ;;
esac
SECRET_NAME="daatan-env-${SECRET_SUFFIX}"

if [ "${DEPLOY_PLATFORM:-aws}" = "gcp" ]; then
  GCP_PROJECT="${GCP_PROJECT:-daatan}"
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
