Run the production release checklist for the daatan project. Follow every step in order. Stop and report if anything fails.

## Pre-flight checks

1. Run `git checkout main && git pull --ff-only` — confirm main is up to date.
2. Run `gh pr list --state open` — if any open PRs exist, list them and ask the user whether to proceed or merge them first.
3. Run `cat package.json | grep '"version"'` to confirm the version to be released.
4. Run `git tag --list 'v*' | sort -V | tail -5` to confirm this version hasn't been tagged yet.

## Check the DB backup

5. Run the backup workflow before touching production, and wait for its result:
   ```
   gh workflow run backup.yml -R Daatan/daatan
   ```
   Wait 10 seconds, take the newest run's id from `gh run list -R Daatan/daatan --workflow=backup.yml --limit=1`, then `gh run watch <RUN_ID> -R Daatan/daatan --exit-status`.
   - **Production on GCE** (repository variable `PROD_PLATFORM=gce`, since 2026-12-07): the run takes no backup. It is green when the newest backup in GCS is under 13 h old; the VM's own timers take them at 04:00 and 16:00 UTC (daatan#2466). If it is red, stop and report: taking a backup on the VM (the command is in the run's summary) is a production action and needs the user's go. Then dispatch it again and continue only when it is green. A release that brings a migration also gets a dump on the VM's own disk just before it migrates (`blue-green-deploy.sh` Phase 4b).
   - **Production on EC2** (variable unset, e.g. after a rollback to AWS): the run takes a backup over SSM and restore-verifies it, which takes up to ~30 min.

## Tag and deploy

6. Create and push the production tag:
   ```
   git tag v<VERSION>
   git push origin v<VERSION>
   ```
   This triggers deploy.yml on the tag. It does **not** rebuild: `resolve-release` waits (up to 30 min) for this commit's `main` run to finish `Deploy to Staging` successfully, then `deploy-production-gce` ("Deploy to Production (GCE)"; production is the GCE VM `daatan-prod`, `PROD_PLATFORM=gce`) checks that Artifact Registry's `X.Y.Z` images are the ones built from this commit (`sha-<short>`) and ships those exact digests. (On the AWS box, `deploy-production` did the same against ECR.) The tag must be on a `main` commit whose staging deploy succeeded (normally the current HEAD) and must equal `package.json`'s version there. `resolve-release` also refuses a tag lower than the version live on `https://daatan.com/api/health` (daatan#2188) — if another session already released a higher version, tag the current `main` HEAD with a version above it.

## Monitor CI/CD

7. Run `gh run list --workflow=deploy.yml --limit=3` every 30 seconds until the production deploy job (`Deploy to Production (GCE)` while `PROD_PLATFORM=gce`) shows `completed`. Report status after each check.
8. If the run fails, run `gh run view <RUN_ID> --log-failed` and report the error.

## Verify production

9. Run: `curl -s https://daatan.com/api/health` and confirm the returned JSON shows the expected `version`, `env: "production"`, and `db: true` (HTTP 200; 503 with `status: "degraded"` if the DB is unhealthy, or `status: "memory-pressure"` if RSS is above 1600 MB).
10. Run: `curl -o /dev/null -s -w "%{http_code}" https://daatan.com/` and confirm HTTP 200.

## Done

11. Report: version deployed, tag created, HTTP status confirmed.
