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

A rollback also does **not** revert database migrations. The rollback ships the version's own migrations image, whose `migrate status` reports the newer schema up to date, so it runs no migration (see "What the rollback does" below), and the newer schema stays. Rolling back across a migration the old code can't handle needs a hand-written down-migration, or a restore of the pre-migrate dump the deploy took on the host (loses writes made since; see `docs/DEPLOYMENT.md` → "Pre-migrate DB dump"). Expand/contract discipline (same section) is what keeps this rare.

---

## Finding the right version to roll back to

**Check what's currently running:**

```bash
curl -s https://daatan.com/api/health | jq .version
curl -s https://staging.daatan.com/api/health | jq .version
```

A rollback target is a released version: a `v*` tag (the workflow checks that it exists) from the release carrying the GCE job (daatan#2477) onward, with its `X.Y.Z` images in Artifact Registry. List the tags with `git tag --list 'v*' --sort=-v:refname | head -20`.

**Check git log** for what version a commit corresponds to:

```bash
git log --oneline -20
```

Version tags follow semver (e.g. `1.96.18`). Artifact Registry also holds images of versions that
only reached staging, but without a `v*` tag they are not a rollback target.

---

## What the rollback does

Production runs on the GCE VM `daatan-prod` (Daatan/platform#74). `rollback.yml`'s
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
  newer schema stays. Checked locally (daatan#2477): a database migrated with 136
  migrations, then the set without the last two (`migrate status` exit 0; `migrate deploy` run
  anyway: "No pending migrations to apply"). The older code must still work with the newer
  schema: expand/contract (`docs/DEPLOYMENT.md`) is what keeps that true.
- The repository variable `PROD_PLATFORM` must be `gce`: the older tag's own workflow checks it.
- A dispatch does not refuse a downgrade (a tag push does).
- To look at the VM itself:
  `gcloud compute ssh daatan-prod --project daatan --zone europe-west3-a --tunnel-through-iap`.
- There is no AWS box to roll back to (destroyed in Daatan/platform#76). Recovering
  the VM itself is the GCE runbook, Daatan/docs `runbooks/prod-restore-gce.md`.

## Option A: GitHub Actions rollback workflow (preferred)

1. Go to **GitHub → Actions → Rollback**
2. Click **Run workflow**
3. Fill in:
   - **Environment**: `production`. **`staging` is refused.** To put staging on an older version (v1.94.0 or later), dispatch `deploy-gcp.yml` from its tag: `gh workflow run deploy-gcp.yml -R Daatan/daatan --ref vX.Y.Z`. The next merge to `main` deploys `main` there again.
   - **Version**: the version number to restore (e.g. `1.7.140`) — its `v*` tag must exist (see "What the rollback does")
   - **Reason**: brief description for the Telegram notification (optional)
4. Click **Run workflow**
5. Monitor the run. The job `rollback-gce` will:
   - Check that the `vX.Y.Z` tag exists
   - Dispatch `deploy.yml` on that tag with `target=gce-active` and wait for it (up to 45 min)
   - Check that `daatan.com/api/health` reports `X.Y.Z`, and send a Telegram notification on success or failure

Total time: ~5–8 minutes.

### No Telegram `/rollback`

The Telegram `/rollback` and `/versions` commands were removed (daatan#2497): nobody used them.
Start Option A from the Actions UI or with
`gh workflow run rollback.yml -R Daatan/daatan -f environment=production -f version=X.Y.Z`.
The bot's webhook stays for the rating buttons and `/status`; see
[TELEGRAM_NOTIFICATIONS.md](TELEGRAM_NOTIFICATIONS.md#the-bots-webhook).

---

## Option B: Manual rollback (when GitHub Actions is unavailable)

> **Not rehearsed.** Written on 2026-12-23 from the workflow and the scripts; only the read-only parts
> (the image lookup, taking the script out of the action file) were tried. Rehearse it once before
> relying on it, and use Option A whenever GitHub works.

Run the deploy action's own script from your machine, on the older version's own files. This is what
Option A ends up doing, without GitHub.

You need: a local clone that already has the tag `vX.Y.Z`, `gcloud` signed in with an account that can
reach the VM and use `sudo` there (OS Admin Login) and read Artifact Registry, and GNU `tar`. The same
limits apply as in "What the rollback does": a released version from daatan#2477 on, and the database
schema stays as it is.

**1. Get the version's files and images.** Run everything in one `bash` shell, from the clone:

```bash
V=X.Y.Z
AR=europe-west3-docker.pkg.dev/daatan/daatan
DIR=$(mktemp -d)/daatan-$V
git worktree add --detach "$DIR" "v$V" && cd "$DIR"
digest() { gcloud artifacts docker images describe "$AR/$1:$V" --format='value(image_summary.digest)'; }
APP=$(digest daatan-app); MIG=$(digest daatan-migrations)
echo "app=$APP migrations=$MIG commit=$(git rev-parse HEAD)"
```

Both digests must start with `sha256:`. If one is empty, that version has no image: pick another.

**2. Deploy.** This changes production:

```bash
sed '1,/^      run: |$/d' .github/actions/gce-deploy/action.yml > "$DIR.sh"
VM=daatan-prod ENVIRONMENT=production VERSION=$V GITHUB_SHA=$(git rev-parse HEAD) \
  APP_IMAGE=$AR/daatan-app@$APP MIGRATIONS_IMAGE=$AR/daatan-migrations@$MIG \
  STOP_AFTER=0 REFUSE_DOWNGRADE_INPUT=false EXPECT_MODE=active \
  GCP_PROJECT=daatan GCP_ZONE=europe-west3-a \
  bash -eo pipefail "$DIR.sh"
```

The first line takes the script out of the action file (it is the last block there). Without
`REFUSE_DOWNGRADE_INPUT=false` the VM refuses the older version.

If the connection drops, the deploy goes on by itself. Don't start a second one (the VM refuses it);
follow the first:

```bash
gcloud compute ssh daatan-prod --project daatan --zone europe-west3-a --tunnel-through-iap \
  --command 'sudo tail -f /var/log/daatan-deploy.log'
```

**3. Check and clean up.** No Telegram message is sent, so tell the team yourself.

```bash
curl -s https://daatan.com/api/health | jq .version      # must print X.Y.Z
cd - && git worktree remove "$DIR"
```

When GitHub is back, don't push a `v*` tag until the bug is fixed: a newer tag deploys over the rollback.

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
