#!/bin/bash

# Restore Secrets to AWS Secrets Manager from Local Files
# Used to refresh secrets after local changes (e.g. rotating API keys in .env).
#
# (The former `daatan-deploy-key-<env>` SSH secret is gone — EC2 bootstrap clones
# over HTTPS with `daatan-github-token`; see Daatan/docs#122.)
#
# Usage:
#   ./scripts/restore_secrets.sh staging
#   ./scripts/restore_secrets.sh prod

REGION="eu-central-1"
ENV=${1:-staging}

# Repo root, derived from this script's location — path-independent so the
# workspace can move without breaking this script.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "$ENV" != "staging" && "$ENV" != "prod" ]]; then
  echo "Usage: $0 [staging|prod]"
  exit 1
fi

# Environment Variables (.env)
echo "Uploading .env variables for $ENV..."
aws secretsmanager put-secret-value \
    --secret-id "daatan-env-$ENV" \
    --secret-string "file://$REPO_ROOT/.env" \
    --region "$REGION"

echo "✅ Secrets restored for $ENV!"
echo "Nothing reads this AWS secret any more: both environments run on GCE VMs."
if [[ "$ENV" == "prod" ]]; then
  # Production is the GCE VM daatan-prod since 2026-12-07 and reads Google Secret Manager. The
  # AWS box this used to restart over SSM was destroyed (Daatan/platform#76).
  echo "  Production runs on the GCE VM and reads Google Secret Manager, not this AWS secret."
  echo "  Copy it across, then redeploy (deploy.yml dispatch with target gce-active, or the next release):"
  echo "  aws secretsmanager get-secret-value --secret-id daatan-env-prod --query SecretString --output text \\"
  echo "    | gcloud secrets versions add daatan-env-prod --project daatan --data-file=-"
else
  # Staging is the GCE VM since 2026-12-04 and reads Google Secret Manager, not this
  # AWS secret (docs/GCP_MIGRATION.md). Restoring here changes nothing staging reads.
  echo "  Staging runs on the GCE VM and reads Google Secret Manager, not this AWS secret."
  echo "  Copy it across, then redeploy (merge to main, or dispatch deploy-gcp.yml from main):"
  echo "  aws secretsmanager get-secret-value --secret-id daatan-env-staging --query SecretString --output text \\"
  echo "    | gcloud secrets versions add daatan-env-staging --project daatan --data-file=-"
fi
