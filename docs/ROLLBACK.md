# Rollback Runbook

How to quickly restore a working version of Daatan when a bad deploy goes out.

---

## When to roll back

Roll back immediately if you observe any of the following:

- **Redirect loop** — browser shows "too many redirects" or nginx returns HTTP 307/308 in a loop
- **Health check failure** — `/api/health` returns non-200, or the watchdog fires repeatedly
- **Broken auth** — users cannot sign in; `/api/auth/providers` returns empty or errors
- **Crash loop** — container restarts repeatedly; `docker logs daatan-app --tail 50` shows startup exceptions
- **Blank / 500 pages** — key pages are broken for all users, not a data issue
- **Version drift alert** — Telegram reports staging is ahead of production for several hours and the gap is causing user-visible issues

A rollback does **not** fix the underlying bug. It only restores a known-good version while you prepare a proper fix.

A rollback also does **not** revert database migrations. On GCE (production since 2026-12-07) the rollback ships the version's own migrations image, whose `migrate status` reports the newer schema up to date, so it runs no migration (see "Production on GCE" below). On the AWS box, neither `rollback.yml` nor the manual commands below pull a migrations image, so Phase 5 of `blue-green-deploy.sh` runs whatever `daatan-migrations:latest` (prod) / `daatan-migrations:staging-latest` (staging) is already on the host. Either way the newer schema stays. Rolling back across a migration the old code can't handle needs a hand-written down-migration, or a restore of the pre-migrate dump the deploy took on the host (loses writes made since; see `docs/DEPLOYMENT.md` → "Pre-migrate DB dump"). Expand/contract discipline (same section) is what keeps this rare.

---

## Finding the right version to roll back to

**Check what's currently running:**

```bash
curl -s https://daatan.com/api/health | jq .version
curl -s https://staging.daatan.com/api/health | jq .version
```

**On GCE** a rollback target is a released version: a `v*` tag (the workflow checks that it exists) from the release carrying the GCE job (daatan#2477) onward, with its `X.Y.Z` images in Artifact Registry. List the tags with `git tag --list 'v*' --sort=-v:refname | head -20`.

**AWS box only — list available ECR image tags (most recent 20):**

```bash
aws ecr describe-images \
  --repository-name daatan-app \
  --region eu-central-1 \
  --query 'sort_by(imageDetails,&imagePushedAt)[-20:].imageTags' \
  --output json
```

**Check git log** for what version a commit corresponds to:

```bash
git log --oneline -20
```

Version tags follow semver (e.g. `1.7.140`). ECR stores images tagged with the version number from `package.json` at build time — pushed on every merge to `main`, not only on releases, so a staging-only version is also a valid rollback target. The workflow's "List available versions" step prints the newest ones.

**Retention (`terraform/ecr.tf`):** each production deploy also tags its images `release-X.Y.Z` / `release-X.Y.Z-migrations`; the last 30 releases are kept. Version images that never reached prod expire after 7 days, untagged ones after 1 day. To see every rollback target: `aws ecr list-images --repository-name daatan-app --filter tagStatus=TAGGED --query 'imageIds[?starts_with(imageTag,\`release-\`)].imageTag'`.

---

## Production on GCE (since the 2026-12-07 cutover)

Production runs on the GCE VM `daatan-prod` (repository variable `PROD_PLATFORM=gce`,
Daatan/platform#74), so Option A takes a different path. `rollback.yml`'s
`rollback-gce` job dispatches `deploy.yml` on the older version's own tag with
`target=gce-active`, waits for that run, and checks that `daatan.com/api/health` reports the
version. By hand, the same thing is:

```bash
gh workflow run deploy.yml -R Daatan/daatan --ref vX.Y.Z -f environment=production -f target=gce-active
```

- The target must be a release from the one that carries the GCE job (daatan#2477) onward. An
  older tag has no `target` input, so GitHub refuses the dispatch, and Artifact Registry has no
  `X.Y.Z` tag for it.
- That run skips the `build` job (no dependency install, no `npm audit`): the version's image
  was tested when it was released.
- It ships the version's own deploy files and its own migrations image. That image's
  `migrate status` checks only the migrations it has, so against the newer database it reports
  the schema up to date: the deploy takes no pre-migrate dump and runs no migration, and the
  newer schema stays, as on AWS. Checked locally (daatan#2477): a database migrated with 136
  migrations, then the set without the last two (`migrate status` exit 0; `migrate deploy` run
  anyway: "No pending migrations to apply"). The older code must still work with the newer
  schema: expand/contract (`docs/DEPLOYMENT.md`) is what keeps that true.
- `rollback.yml` takes this path only once `PROD_PLATFORM=gce`, so it could not be tried before
  the cutover. Its first run was planned as a drill in the week after it (platform#74), not an
  incident.
- A dispatch does not refuse a downgrade (a tag push does).
- Option B (SSM) does not apply: reach the VM with
  `gcloud compute ssh daatan-prod --project daatan --zone europe-west3-a --tunnel-through-iap`.
- Rolling production back to AWS is no longer possible: the AWS box was destroyed in
  Daatan/platform#76. Recovering the VM itself is the GCE runbook, Daatan/docs
  `runbooks/prod-restore-gce.md`.

## Option A: GitHub Actions rollback workflow (preferred)

1. Go to **GitHub → Actions → Rollback**
2. Click **Run workflow**
3. Fill in:
   - **Environment**: `production`. **`staging` is refused**: the workflow's staging path still drives the old AWS box, and staging has run on the GCE VM since 2026-12-04. To put staging on an older version (v1.94.0 or later), dispatch `deploy-gcp.yml` from its tag: `gh workflow run deploy-gcp.yml -R Daatan/daatan --ref vX.Y.Z`. The next merge to `main` deploys `main` there again.
   - **Version**: the version number to restore (e.g. `1.7.140`) — on GCE a `v*` tag must exist (see "Production on GCE"); on the AWS box it must exist in ECR
   - **Reason**: brief description for the Telegram notification (optional)
4. Click **Run workflow**
5. Monitor the run. On GCE (job `rollback-gce`) it will:
   - Check that the `vX.Y.Z` tag exists
   - Dispatch `deploy.yml` on that tag with `target=gce-active` and wait for it (up to 45 min)
   - Check that `daatan.com/api/health` reports `X.Y.Z`, and send a Telegram notification on success or failure

   On the AWS box (job `rollback`, only while `PROD_PLATFORM` is not `gce`) it will:
   - Verify the ECR image exists before touching the server
   - Pull the image and run `blue-green-deploy.sh` with `SKIP_BUILD=true`
   - Send a Telegram notification on success or failure

Total time: ~5–8 minutes.

### No Telegram `/rollback`

The Telegram `/rollback` and `/versions` commands were removed (daatan#2497): nobody used them.
Start Option A from the Actions UI or with
`gh workflow run rollback.yml -R Daatan/daatan -f environment=production -f version=X.Y.Z`.
The bot's webhook stays for the rating buttons and `/status`; see
[TELEGRAM_NOTIFICATIONS.md](TELEGRAM_NOTIFICATIONS.md#the-bots-webhook).

---

## Option B: Manual SSM rollback (when CI is unavailable)

> **Historical (AWS era):** this option drives the AWS box `i-04ea44d4243d35624` (destroyed in
> Daatan/platform#76) over SSM and
> pulls from ECR; it no longer applies to production, which is the GCE VM `daatan-prod` (reached
> with `gcloud compute ssh daatan-prod --project daatan --zone europe-west3-a
> --tunnel-through-iap`, and with no AWS credentials, so it cannot pull from ECR). A manual GCE
> rollback without GitHub Actions is still to be written (daatan#2503).

Use this if GitHub Actions is down or the Actions runner cannot reach the instance.

**Via AWS console:**

1. Open AWS Systems Manager → Run Command
2. Document: `AWS-RunShellScript`
3. Target: instance `i-04ea44d4243d35624` (prod). Staging is not on AWS any more (the GCE VM since 2026-12-04): use `deploy-gcp.yml --ref vX.Y.Z` as in Option A, or reach the VM with `gcloud compute ssh daatan-staging --project daatan --zone europe-west3-a --tunnel-through-iap`.
4. Commands (adjust `VERSION`, `ENV`, and `LOCAL_TAG` as needed):

```bash
set -e
export HOME=/home/ubuntu
export PATH=$PATH:/usr/local/bin:/usr/bin
cd ~/app

VERSION="1.7.140"           # <-- version to restore
ENV="production"            # <-- "production" or "staging"
LOCAL_TAG="daatan-app:latest"  # staging: "daatan-app:staging-latest"
ECR="272007598366.dkr.ecr.eu-central-1.amazonaws.com"
FULL_IMAGE="$ECR/daatan-app:$VERSION"

aws ecr get-login-password --region eu-central-1 | docker login --username AWS --password-stdin "$ECR"
docker pull "$FULL_IMAGE"
docker tag "$FULL_IMAGE" "$LOCAL_TAG"

export GIT_COMMIT="rollback-$VERSION"
export SKIP_BUILD=true
export ECR_REGISTRY="$ECR"
export IMAGE_TAG="$VERSION"
./scripts/blue-green-deploy.sh "$ENV"
```

**Via AWS CLI (from your machine):**

```bash
INSTANCE_ID="i-04ea44d4243d35624"   # prod (staging is a GCE VM now: see Option A)
aws ssm send-command \
  --document-name "AWS-RunShellScript" \
  --targets "Key=instanceids,Values=$INSTANCE_ID" \
  --parameters commands='["cd ~/app && export SKIP_BUILD=true && export IMAGE_TAG=1.7.140 && export ECR_REGISTRY=272007598366.dkr.ecr.eu-central-1.amazonaws.com && aws ecr get-login-password --region eu-central-1 | docker login --username AWS --password-stdin $ECR_REGISTRY && docker pull $ECR_REGISTRY/daatan-app:$IMAGE_TAG && docker tag $ECR_REGISTRY/daatan-app:$IMAGE_TAG daatan-app:latest && ./scripts/blue-green-deploy.sh production"]' \
  --region eu-central-1 \
  --output text --query "Command.CommandId"
```

Then poll status:

```bash
aws ssm get-command-invocation \
  --command-id "<COMMAND_ID>" \
  --instance-id "$INSTANCE_ID" \
  --query "{Status:Status,Output:StandardOutputContent}" \
  --region eu-central-1
```

---

## Option C: Auto-rollback (built into blue-green-deploy.sh)

`blue-green-deploy.sh` now auto-rolls back if Phase 7 (external health check) fails after a swap.

Before the traffic swap (Phase 6), the script captures the old container's image:

```bash
OLD_IMAGE=$(docker inspect $CONTAINER --format '{{.Image}}' ...)
```

It must be the image **ID**. Until daatan#1955 this read `.Config.Image` — the name the old
container was started from (`daatan-app:latest` / `:staging-latest`), which the deploy's pull had
already re-pointed at the new image, so the "rollback" restarted the broken image.

If `verify-health.sh` fails after the swap, the script:
1. Stops and removes the new (broken) container
2. Starts a fresh container from `$OLD_IMAGE` with the same name, and gives it the service alias on the `daatan-edge` network
3. Reloads nginx
4. Exits with code 1 (so CI marks the deploy as failed)

Phase 7 checks `$EXPECTED_VERSION` (exported by `deploy.yml`) as well as health, so a deploy that
came up on the wrong version also rolls back. This means a bad deploy will be automatically
corrected within seconds of Phase 7 running. The Telegram failure notification will still fire.

Note: auto-rollback only covers Phase 7 failure. Failures in Phase 4 (new container health) or Phase 5 (migrations) abort before any swap occurs — the old container is never touched.

---

## After rollback

1. **Confirm the rollback worked:**
   ```bash
   curl -s https://daatan.com/api/health | jq '{status,version,db}'
   ```
   Version should match the one you rolled back to.

2. **Check nginx is serving correctly:**
   ```bash
   curl -I https://daatan.com
   # Expect: HTTP/2 200, no redirect
   ```

3. **Tell the team** — the broken code is still on `main`. Do not deploy again until the bug is fixed and tested on staging.

4. **Find and fix the root cause** — check container logs:
   ```bash
   gcloud compute ssh daatan-prod --project daatan --zone europe-west3-a --tunnel-through-iap \
     --command 'sudo docker logs daatan-app --tail 100'
   ```
   The containers also log to Google Cloud Logging (`docs/DEPLOYMENT.md`, "Logs that survive a deploy").

5. **Create a fix PR**, verify it passes on staging, then re-deploy to production using the normal release process.
