# Terraform

Flat, single-environment layout: one set of `.tf` files, two backends (`backend-prod.hcl`,
`backend-staging.hcl`), variable overrides via `-var="environment=..."`. See `TECH.md` for
the full directory listing and the standard init/plan/apply commands.

## No EC2 instance left, so no replacement guardrail

`scripts/check-no-replace.sh` used to plan `aws_instance.production` and fail if a drifted
local tfvars value (an immutable `key_name`, daatan#1194) would destroy and recreate the box.
The prod box was destroyed in Daatan/platform#76 (production runs on the GCE VM `daatan-prod`),
so the script went with it. The lesson stays: `terraform/*.tfvars` are gitignored and never
reviewed, so read the whole targeted plan, not just its resource count, before any `apply`.

## Manual apply procedure (from `TECH.md`)

```bash
cd terraform

# Staging — always name the resource; never a blanket apply
terraform init -reconfigure -backend-config=backend-staging.hcl
terraform plan  -var="environment=staging" -target=<resource>
terraform apply -var="environment=staging" -target=<resource>

# Production
terraform init -reconfigure -backend-config=backend-prod.hcl
terraform plan  -var="environment=prod" -target=<resource>
terraform apply -var="environment=prod" -target=<resource>
```

In practice, never run a blanket `apply`: add `-target=<resource>` to both `plan` and `apply`
and read the whole plan (see the targeted example in [`docs/SECRETS.md`](../docs/SECRETS.md#adding-a-secret)).
Always pass `-var="environment=..."` explicitly — it defaults to `prod`, and a local
gitignored `terraform.tfvars` is auto-loaded — and run `terraform init -reconfigure
-backend-config=...` when switching between the two backends.
