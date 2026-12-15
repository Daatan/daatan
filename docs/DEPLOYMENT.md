# Deployment Guide

## Overview

Daatan uses a blue-green deployment strategy on two Google Compute Engine VMs (project
`daatan`, zone `europe-west3-a`) — `daatan-prod` for **production** (since 2026-12-07,
Daatan/platform#74) and `daatan-staging` for **staging** (since 2026-12-04). Images are pushed
to Artifact Registry (`europe-west3-docker.pkg.dev/daatan/daatan`) and, in the same push, to
Amazon ECR. Server access is IAP + OS Login (`gcloud compute ssh <vm> --project daatan --zone
europe-west3-a --tunnel-through-iap`); there is no SSM on the VMs. How a GCE deploy runs is in
[`GCP_MIGRATION.md`](./GCP_MIGRATION.md).

```
GitHub → CI/CD (GitHub Actions) → Artifact Registry → VM via IAP (gce-deploy) → Blue-green swap → Health check
```

> **AWS era.** Until the cutover, production was the EC2 box `i-04ea44d4243d35624`, deployed
> over SSM from ECR. That box was destroyed in the AWS exit (Daatan/platform#76); the sections
> below that describe SSM, ECR or the EC2 host are historical and marked where they apply only to it.

---

## Environments

| Environment | URL                        | Trigger              | Image tag         | Server                  |
|-------------|----------------------------|----------------------|-------------------|-------------------------|
| Staging     | https://staging.daatan.com | Push to `main`       | this run's digest | GCE VM `daatan-staging` |
| Production  | https://daatan.com         | Git tag `v*`         | digest of `X.Y.Z`, built on `main` (never rebuilt) | GCE VM `daatan-prod` |

Each environment has its own server, Postgres container, nginx, and SSL certificate. Staging
moved to Google Compute Engine on 2026-12-04 (Daatan/platform#71) and production on 2026-12-07
(Daatan/platform#74, repo variable `PROD_PLATFORM=gce`); how they deploy is in
[`GCP_MIGRATION.md`](./GCP_MIGRATION.md).

---

## Standard Release Flow

### 1. Develop on a feature branch

```bash
git checkout -b feat/my-feature
# ... make changes ...
git commit -m "feat: add something"
git push -u origin feat/my-feature
```

### 2. Open and merge a PR

Create a PR targeting `main`. When merged:
- CI builds **two** Docker images in parallel with the tests and pushes them to ECR and Artifact Registry as `sha-<commit>`; once the tests pass, `deploy-staging` adds `X.Y.Z` and `staging-latest`:
  - the production-slim app image
  - the full-node_modules migrations image (same tags with a `-migrations` suffix)
- The staging environment is updated automatically, pulling the images **by digest**
- This is the only build of that commit: a later `v*` tag ships these exact images
- Monitor: https://staging.daatan.com/api/health

### 3. Release to production

When staging looks good, push a version tag:

```bash
git checkout main && git pull
git tag vX.Y.Z        # the version in package.json
git push origin vX.Y.Z
```

(`./scripts/release.sh` does the same interactively and also creates the GitHub release.)

The tag push does **not** rebuild anything, re-run the tests (they passed on `main`, #1990) or redeploy staging. Instead:
1. `resolve-release` waits for this commit's `main` run to finish `Deploy to Staging`
   successfully (up to 30 min)
2. `deploy-production-gce` (with `PROD_PLATFORM=gce`, i.e. since 2026-12-07) checks that
   Artifact Registry's `X.Y.Z` app and migrations images are the ones built from this commit
   (`sha-<short>` digests) and runs the full blue-green deploy on the VM `daatan-prod`. On the
   AWS box, `deploy-production` did the same against ECR's `X.Y.Z` / `X.Y.Z-migrations`.

So tag a `main` commit whose staging deploy succeeded — normally the current HEAD. A commit
whose `main` build was cancelled by a newer merge was never on staging and cannot be released.

> **Version**: `package.json`'s `version` field is the only place it's edited.
> `src/lib/version.ts` reads it at runtime via `NEXT_PUBLIC_APP_VERSION` — no
> comment to keep in sync there.

---

## Version Management

- **Single source of truth**: `package.json` → `version` field
- **Runtime value**: `NEXT_PUBLIC_APP_VERSION` build arg (set by CI from `package.json`), read by `src/lib/version.ts`
- **Pre-commit hook**: `scripts/check-version-bump.sh` — verifies the branch's `package.json` version advances past `origin/main`'s

### Bump commands

```bash
npm version patch --no-git-tag-version   # 1.30.8 → 1.30.9  (bug fixes, small changes)
npm version minor --no-git-tag-version   # 1.30.9 → 1.31.0  (new features)
npm version major --no-git-tag-version   # 1.31.0 → 2.0.0   (breaking changes)
```

`--no-git-tag-version` matters: plain `npm version` also creates a commit **and a `v*` git
tag**, and pushing a `v*` tag is a production deploy. The bump is required on every commit on
a non-`main` branch (see [VERSIONING.md](../VERSIONING.md)); CI's `Version bump` check
(`.github/workflows/version.yml`) re-runs `check-version-bump.sh` on each PR.

---

## CI/CD Pipeline (`deploy.yml`)

### Jobs

```
typecheck ───┐
lint ────────┤
unit-test* ──┼──► build ──┬──► build-app-image ────────┬──► deploy-staging   (push to main)
integration ─┘ (Build &   └──► build-migrations-image ─┘
                Test)
                  build ─────► resolve-release ──┬──► deploy-production-gce   (tag push v*; PROD_PLATFORM=gce)
                                                 └──► deploy-production       (AWS box: tag push only without PROD_PLATFORM=gce)

unit-test*  = `unit-test` on PRs (related tests only, scripts/run-related-tests.sh)
              or `unit-test-full` on push/tag (full suite, 4 shards)

integration = `npm run test:integration` against the dockerized test postgres
              from docker-compose.test.yml (required since daatan#1960)
```

`build` ("Build & Test") is the required status check. It runs whenever the workflow wasn't
cancelled (except a GCE production dispatch, `target: gce-*`, which deploys an already tested
image: see `docs/GCP_MIGRATION.md`) and its first step fails it unless typecheck, lint, integration and the unit job
for the event all succeeded — a skipped required check would count as passing on GitHub, so
it must fail instead of skipping.

The image builds and deploys are skipped on PRs. The `Version bump` check is a separate
workflow (`.github/workflows/version.yml`). A PR that touches `Dockerfile` or `.dockerignore`
also gets `Docker build (no push)` (`.github/workflows/docker-build-check.yml`, daatan#1960):
both images built with placeholder build args, nothing pushed, not a required check.

### `build` job

1. Build Next.js app with a dummy DB URL — **PRs only** (on push/tag the Docker build does it)
2. Security audit (`npm audit --audit-level=critical`)
3. Check env var parity between `blue-green-deploy.sh` and `docker-compose.prod.yml`
   (`scripts/check-env-parity.sh` — extracts `-e KEY` tokens from `blue-green-deploy.sh`'s
   `ENV_ARGS` bash array and compares against the compose file's `environment:` block per
   service; doesn't catch a var missing from *both*, only drift between them)
4. Resolve `NEXT_PUBLIC_APP_VERSION` (tag name on `v*` pushes, else `package.json`) — baked into the image, so a tag must match `package.json`'s version at the tagged commit

### `build-app-image` / `build-migrations-image` jobs

Run in parallel with each other **and with the tests** (they don't wait for `build`, daatan#1992),
on `main` pushes and staging dispatches only — **never on `v*` tags** (daatan#1954: tag rebuilds
overwrote `staging-latest` and raced the main deploy, putting an older commit on staging; they also
meant production ran bytes staging never saw):
- **app image** (`sha-<commit>`) — the only one that writes the BuildKit cache
- **migrations image** (`sha-<commit>-migrations`, `migrations` Dockerfile target) — reads the
  cache only

Both jobs push each build to ECR and Artifact Registry in one push, so the digest is the same in
both, and both output it; deploys pull by digest, not by tag. Because they start before
the tests finish, they push only the `sha-` tags: `deploy-staging` (which requires `build`, the
test gate) adds `X.Y.Z` / `staging-latest` (+ `-migrations`) by digest on `main`, so a version tag
always names an image whose tests passed.

### `deploy-staging` job

1. Configure AWS credentials (OIDC) and add the `X.Y.Z` / `staging-latest` tags in ECR
2. Authenticate to Google Cloud (Workload Identity, `main` only)
3. Start the `daatan-staging` VM if it is off and wait for SSH over IAP
   (`.github/actions/gce-vm-up`; see [Staging is normally off](#staging-is-normally-off))
4. Ship the deploy files over IAP and run `infra/gcp/deploy-on-vm.sh`
   (`.github/actions/gce-deploy`). It pulls both images from Artifact Registry **by the digests
   this run pushed** and runs `blue-green-deploy.sh staging` with `EXPECTED_VERSION` set
   (checked before the swap and in Phase 7). The checks run on the VM, where the staging
   hostnames resolve to `127.0.0.1`, so they do not depend on public DNS.
5. Send Telegram notification

### `resolve-release` job (tag / production dispatch)

1. Resolve the version from the tag (or the required `version` input on a production dispatch)
2. **Tag only:** refuse a tag **lower** than the version live on `https://daatan.com/api/health`
   (daatan#2188: a stale `v1.67.10` tag pushed after `v1.67.11` silently downgraded prod). An
   equal version passes, so re-running the live tag still restores it. Deliberate downgrades
   use the Rollback workflow or a manual production dispatch, which are not gated. Fails open
   (warning only) if the live version can't be read. The rules live in
   `scripts/refuse-downgrade.sh`, and the check runs twice more later on (see `deploy-production`
   below), because this one runs before the job queues for the deploy slot (daatan#2304).
3. **Tag only:** wait (up to 30 min) for this commit's `main` run to finish `Deploy to Staging`
   successfully. Fails if it failed, was cancelled or superseded by a newer merge — tag the
   current `main` HEAD instead. Does not touch staging itself, so releases work while staging
   is off. Needs no AWS credentials.

### `deploy-production-gce` job ("Deploy to Production (GCE)", `environment: production`)

With `PROD_PLATFORM=gce` this is the production deploy. It runs on a `v*` tag push, or on a
dispatch with `target` `gce-standby` / `gce-rehearsal` / `gce-active` on the version's own tag
(`--ref vX.Y.Z`). See `.github/workflows/deploy.yml` and `docs/GCP_MIGRATION.md`, "Which workflow
run deploys what".

1. Refuse unless the run is on `refs/tags/vX.Y.Z` and `package.json` at that commit says `X.Y.Z`;
   decide the VM mode this run expects (`infra/gcp/prod-deploy-gate.sh`).
2. Authenticate to Google Cloud (workload identity), check that `daatan-prod` is running, and read
   its mode over IAP.
3. Look up the Artifact Registry digests of `sha-<short>` and `X.Y.Z` (app and migrations); they
   must be equal, i.e. the tested image built from this very commit.
4. Deploy through `.github/actions/gce-deploy` (`infra/gcp/deploy-on-vm.sh` on the VM), with
   downgrade refusal on a tag push and none on a dispatch.

### `deploy-production` job (`environment: production`)

> **AWS box only, now dead code.** With `PROD_PLATFORM=gce` this job does not run on a tag push; a
> dispatch reaches it only with `target: ec2` and `confirm: EC2-ROLLBACK`. The box was destroyed in
> Daatan/platform#76, so it has no target; its removal is #2564.

1. **Tag only:** read the live version again and refuse a downgrade (`scripts/refuse-downgrade.sh`).
   The job waits for the `deploy-production` concurrency slot. On 2026-11-24 `v1.84.0` waited behind
   `v1.85.0`, ran after it and downgraded prod, because the only check had passed before the wait
   (daatan#2304). Cancelling the queued run did not stop it.
2. Configure AWS credentials (the OIDC role trusts only `main` and this environment; the
   `production` environment itself accepts deployments only from `main` and `v*` tags)
3. Look up the ECR digests of `X.Y.Z` and `X.Y.Z-migrations`; on a tag, require they equal
   `sha-<commit>` / `sha-<commit>-migrations` (i.e. the images built from this very commit)
4. Check EC2 SSM health (`Environment=prod` instance)
5. SSM command:
   - Pull the app and migrations images by those digests
   - Run `blue-green-deploy.sh production` with `EXPECTED_VERSION` set, plus `REFUSE_DOWNGRADE=1`
     on tag runs (Phase 4a)
6. Poll + verify (via `.github/actions/ssm-deploy`)
7. Send Telegram notification (to `TELEGRAM_CLEAN_CHAT_ID`, falling back to `TELEGRAM_CHAT_ID`)

### Composite action: `.github/actions/ssm-deploy`

Eliminates the duplicate SSM polling loop and health check used by both deploy jobs.
Inputs: `command-id`, `health-url`, `app-version`.

---

## Blue-Green Deployment Flow

```
                        TRAFFIC
                           │
                     daatan-nginx
                           │
              ┌────────────▼────────────┐
              │   daatan-app-staging     │  ← serving traffic (old)
              │   (old container)        │
              └──────────────────────────┘
                           │ Phase 6: alias swap
                           ▼
Phase 1  DB up       postgres-staging (always running)
Phase 1b Certbot     docker compose up -d certbot (re-asserts the TLS renewal loop; non-fatal)
Phase 1c nginx       creates the `daatan-edge` network if missing, converges nginx, makes sure nginx is on it
Phase 2  Skip build  (SKIP_BUILD=true, image pre-pulled)
Phase 3  Start new   daatan-app-staging-new  (no alias, no traffic)
Phase 4  Health ✓    wget 127.0.0.1:3000/api/health inside new container
                     (+ version == $EXPECTED_VERSION when set — a wrong image never gets traffic)
Phase 4a Downgrade   REFUSE_DOWNGRADE=1 (tag runs): the running container's version must not
                     exceed $EXPECTED_VERSION, or the new container is removed (#2304)
Phase 4b Dump        if `prisma migrate status` ≠ up to date: pg_dump → ~/app/backups/pre-migrate/
                     (dump fails or looks truncated → abort, old container untouched)
Phase 5  Migrate     docker run --rm daatan-migrations:staging-latest  ← isolated
                     (skipped when Phase 4b's `migrate status` said up to date)
Phase 6  Swap        new container joins `daatan-edge` with the alias, old one leaves both networks:
                     nginx now resolves to the new container
Phase 7  Verify      verify-health.sh https://staging.daatan.com (+ $EXPECTED_VERSION)
Phase 8  Auth ✓      curl https://staging.daatan.com/api/auth/providers
         Rollback?   if Phase 7 fails → restart the old image (by image ID), swap back
                     (Phase 8 failure: exit 1 — no rollback)
```

Every phase header in the deploy log carries the elapsed time (`[+83s] 🏥 Phase 4: …`),
so the SSM command output shows where a slow deploy spent its time (daatan#1992).

**Why a separate `daatan-edge` network (daatan#1998).** nginx reaches the app by the service
alias (`app` / `app-staging` / `app-next`), and Docker can only give a running container an
alias by connecting it to a network. Until 2026-10-21 the swap disconnected the new container
from the compose network it shares with Postgres and reconnected it with the alias — which
tore down its interface and silently killed the DB connections it had opened in Phases 3–4.
The first request to check one out of the pg Pool hung until nginx's `proxy_read_timeout`
(120 s): every deploy's Phase 7 took ~125 s, and real users in the seconds after a swap could
hit the same. Now the alias lives only on `daatan-edge` (nginx + the live app), so the swap
only *adds* an interface to the new container and its DB network is never touched. The
network is created by the deploy script and declared `external` in both compose files.

**Zero-downtime guarantee**: old container serves all traffic until Phase 6. Phases 3–5
run in parallel with live traffic. If anything in Phases 3–5 fails, the old container
is untouched and the new container is removed.

### Memory budget of the app container (since #1725)

The app is started by a bare `docker run` in `scripts/blue-green-deploy.sh` (both the
Phase 3 start and the rollback), **not** by `docker-compose.prod.yml` — resource limits
must live in the script or they silently never apply. Both `docker run` calls pass:

| Setting | Value | Why |
|---|---|---|
| `NODE_OPTIONS=--max-old-space-size=1280` | 1280 MB heap | V8 sizes its default heap limit from **host** RAM (2108 MB on the 3.7 GiB prod box, shared with the `elections` container and postgres). With the cap V8 collects earlier and a runaway dies with a heap-OOM trace instead of dragging the host into an hour of page-cache thrash. |
| `--memory 2g --memory-swap 2g` | cgroup hard limit, no swap | A runaway kills only this container. Equal swap value keeps it off swap should the host get some (#1726). |
| `--memory-reservation 1g` | soft limit | Kernel reclaims from this container first under host pressure. |

Sized from measurements: fresh container ~380 MB RSS, day-old plateau ~1.4 GB, bursts
to ~1.85 GB under scanner traffic. `/api/health` now returns `memory` (rss, heapUsed,
heapTotal, heapLimit, external in MB) and the app logs the same once a minute
(`[memory] process.memoryUsage`), so the plateau question can be answered from logs.

These land on prod only with the next tagged release (the script runs at deploy time);
until then the same cgroup limits can be applied to a running container with
`docker update --memory 2g --memory-swap 2g --memory-reservation 1g daatan-app`
(non-disruptive) — the heap cap needs a container recreate.

nginx pairs this with a `page_limit` zone on `location /` of daatan.com and
elections.daatan.com (`infra/nginx/nginx-prod-ssl.conf`: 120 r/m, burst 200, 429 on
excess; `/_next/static/` is outside the budget). A backup-file scanner sent 4 078
requests in 3 min on 2026-09-04, each a full root-layout render of a 404, and that was
the burst behind one of the kills. Credentials sign-in
(`location = /api/auth/callback/credentials`) has its own `signin_limit` zone: 10 r/m
per IP, burst 5, 429 on excess.

nginx config changes go live with the next deploy of that environment (staging: merge
to `main`, which wakes the box; prod: a `v*` tag). `deploy.yml` downloads the env's
`infra/nginx/*-ssl.conf` at the deployed commit over the bind-mounted file and runs
`nginx -t && nginx -s reload || true`, so a config that fails `nginx -t` is skipped
silently and the old one keeps serving. Run `nginx -t` on a changed config before
merging (`scripts/verify-nginx-config.sh` covers `nginx-ssl.conf` only).

nginx mounts its config as a single file, and such a bind mount holds the inode it found
when the container started: a file replaced on the host (new inode) is never seen again, by a
reload or by an in-place edit such as the maintenance page. AWS writes the file in place
(`curl -o`). The GCE deploy (`.github/actions/gce-deploy`) unpacks with `tar -x`, which
replaces files, so it ships the config as `<name>.next` and copies it over the old one in
place (#2491). `blue-green-deploy.sh` Phase 1c recreates nginx (a few seconds of 502s) when
the container still sees another inode or other content than the host file, and only if the
host file passes `nginx -t` inside the running container; the first GCE deploy after #2491
does this once.

**Swap (proposal 2)**: `terraform/ec2.tf`'s prod `user_data` now provisions a 2 GiB
swapfile on first boot — a shock absorber, not a leak fix, so `prod-ec2-swap-high`
(≥25% for 15 min, `terraform/monitoring.tf`) gets a chance to fire as an early warning
instead of the box going straight from healthy to OOM-killed. `ignore_changes = [ami,
user_data]` on that resource means this never touches the already-running prod
instance — to add swap on that (AWS-era, now stopped) box, run this once over SSM (`aws ssm send-command`,
document root or the `/ssm` skill):

```bash
if [ ! -f /swapfile ]; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
fi
free -m
```

**Recycle on sustained memory pressure (proposal 5)**: `/api/health` returns HTTP 503
with `status: "memory-pressure"` once RSS crosses 1600 MB (`src/app/api/health/route.ts`)
— below the 2048 MB cgroup limit, above the ~1.4 GB day-old plateau. This alone changes
nothing: Docker's `--restart unless-stopped` restarts on process *exit*, not on a failed
healthcheck. `.github/workflows/watchdog.yml`'s disk-watchdog job (scheduled every 5 min; GitHub runs it a few times a day; production only) is what
closes the loop — it runs `scripts/check-system-health.sh` over SSM, which reads
`/api/health` from inside the app container (`docker exec … wget`; the app has no published
host port) and, after **2 consecutive** `memory-pressure` readings, issues
`docker restart daatan-app` (`daatan-app-staging` on staging) and posts to Telegram. On the
GCE VM (Daatan/platform#74) `daatan-health-check.timer` runs the same script every 5 minutes
instead (`docs/GCP_MIGRATION.md`), so there the restart follows within ~10 minutes. A
restart sends SIGTERM (graceful, drains in-flight requests) before SIGKILL, well ahead of
the cgroup's hard 2 GiB limit. A plain `degraded` (DB) status never triggers a restart.

### The dedicated migrations container (since v1.8.32)

Migrations no longer run inside the app container. Instead, a dedicated short-lived
container (`daatan-migrations:staging-latest`) is run with `docker run --rm`.

**Why**: Prisma v7's CLI (`@prisma/dev`, `effect`, `pathe`, ~50 deps) requires a full
`node_modules` that is too large to include in the slim production image. The migrations
container is built `FROM builder` and has complete `node_modules`.

**Safety**: The migrations container runs before the traffic swap (Phase 5), connects
to Postgres via the Docker network, applies migrations, then exits. When Phase 4b's
`prisma migrate status` reports the schema up to date, Phase 5 doesn't start it at all. It has no DNS alias
and cannot receive application traffic.

See `docs/PRISMA_MIGRATE_DEPLOY_DEPS.md` for full background.

### Migrations must be expand/contract

Phase 5 migrates the live database **while the old container is still serving traffic**,
and the old container keeps serving for a few more seconds until the Phase 6 swap — or
for good, if Phase 7 auto-rolls back to it. Neither that auto-rollback nor `rollback.yml`
undoes a migration (see `docs/ROLLBACK.md`). So every migration must be safe for the
**previous** release's code to run against:

- **Expand (any release):** add tables, add nullable columns or columns with a default,
  add indexes, add enum values. Old code ignores what it doesn't know about.
- **Contract (a later release):** drop or rename a column/table, add `NOT NULL` to an
  existing column, drop an enum value, tighten a constraint — only after a release that
  no longer reads or writes the old shape has been deployed to production.
- **A rename is three steps:** add the new column and write both (release N), backfill and
  switch reads (N+1), drop the old column (N+2).
- **Long locks block the live app.** Prisma runs each migration file in a transaction, so
  `CREATE INDEX CONCURRENTLY` cannot go in a normal migration; on a large table, put it in
  its own migration file with nothing else in it (it must be the only statement) or build
  the index by hand before the deploy and make the migration `IF NOT EXISTS`.

Reviewers: a migration that drops, renames or narrows something in the same PR that
stops using it is the pattern to reject.

### Pre-migrate DB dump (#1958)

Phase 4b runs `prisma migrate status` in the migrations image. Exit 0 (schema up to date —
most deploys) skips the dump. Anything else (pending migrations, diverged history, DB
unreachable) dumps first:

- **Where:** `~/app/backups/pre-migrate/<env>-<version>-<UTC timestamp>.sql.gz` on the host
  (`pg_dump -U daatan <db> | gzip` via `docker exec` into the postgres container). Staging
  and `next` share the staging DB and the same directory.
- **Retention:** the newest `PRE_MIGRATE_DUMP_KEEP` (default 1) files; older ones are
  pruned before each new dump, so with the default the previous dump is deleted before the
  new one is written. Prod's dump was ~5.6 GB compressed on 2026-11-24 and grows with the DB.
  The default was 2 until daatan#2421: two dumps (~11 GB) plus the full-size restore check
  filled the 58 GB root disk to 100% on 2026-12-01. The disk alarm fires at 85%, so raise
  the count only when the disk has room for it. Older restore points live in the S3 backups.
  The free-space check below uses the newest dump on disk, read before pruning. When no dump
  is on disk (the first migrating deploy after a manual cleanup), it falls back to 3 GiB.
- **Abort, before migrating or swapping traffic, when:** the postgres container can't be
  found; free disk is under twice the previous dump (3 GiB if there is none); `pg_dump`
  exits non-zero; the result is under 256 KiB; or it does not decompress to pg_dump's
  closing `-- PostgreSQL database dump complete` comment. Size alone no longer counts: until
  v1.93.7 a dump under half the previous one also aborted, which the daily snapshot strip
  (daatan#2434) would trip on a dump that was fine.
- **Cost:** the status check is one short container run (seconds). The dump itself only
  happens on migration deploys; on prod it took about 9.5 min in v1.66.38 and grows with
  the DB. On the AWS box it ran inside the 25 min wait in `.github/actions/ssm-deploy`; if a
  deploy outlasted that wait, the run reported failure while the host kept going: check
  the SSM command's own result, and if it succeeded add the skipped `release-X.Y.Z` ECR
  tags by hand (see the "Mark images as released" step in `deploy.yml`). On the GCE VMs the
  same dump runs inside the `gce-deploy` session (`infra/gcp/deploy-on-vm.sh`).

These are separate from, and do not replace, the twice-daily backups (on GCE, the VM's
timers write them to GCS; see [DB backups (S3)](#db-backups-s3)).

**Restoring** (writes made between the dump and the restore are lost; prefer a forward
fix or a hand-written down-migration when the data is intact). On the host, production names
shown (staging: `daatan-app-staging`, `daatan-postgres-staging`, DB `daatan_staging`). On the
GCE VMs that is an IAP session (`gcloud compute ssh daatan-prod --project daatan --zone
europe-west3-a --tunnel-through-iap`), as root in `/home/ubuntu/app`.

> **Read the whole procedure before the first command.** The site is down from `docker stop`
> on, and the database is gone after `DROP DATABASE`, until the matching version is back. On
> GCE the way back is the GCE Rollback below, which could not be tried before the cutover
> (`docs/ROLLBACK.md`, "Production on GCE"). The ECR block under it is for the AWS box only:
> the GCE VM has no AWS credentials and cannot pull from ECR.

```bash
cd ~/app && ls -lt backups/pre-migrate/            # pick the dump taken before the bad deploy
DUMP=backups/pre-migrate/<file>.sql.gz
docker stop daatan-app                              # stop writes (site is down from here)
docker exec daatan-postgres psql -U daatan -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE daatan WITH (FORCE)" -c "CREATE DATABASE daatan OWNER daatan"
gunzip -c "$DUMP" | docker exec -i daatan-postgres psql -U daatan -d daatan -v ON_ERROR_STOP=1 -q
docker exec daatan-postgres psql -U daatan -d daatan -c "SELECT count(*) FROM users"
```

Then bring back the version that matches the restored schema.

- **GCE (production and staging today):** run the **Rollback** workflow for `X.Y.Z`
  (`docs/ROLLBACK.md`). Its `rollback-gce` job deploys `X.Y.Z` from its own tag, and
  `deploy-on-vm.sh` pulls that version's migrations image by digest and tags it
  `daatan-migrations:latest` before Phase 5 (`infra/gcp/deploy-on-vm.sh`), so there is no
  manual re-tag. For staging, `rollback.yml` refuses; dispatch `deploy-gcp.yml --ref vX.Y.Z`
  instead (`docs/ROLLBACK.md`, Option A).
- **AWS box only** (`PROD_PLATFORM` not `gce`): **first re-point the local migrations tag at
  that version** — the AWS Rollback path does not pull a migrations image, so its Phase 5 would
  run the newer `daatan-migrations:latest` and re-apply the very migrations you just rolled back
  (the dump's `_prisma_migrations` doesn't list them):

```bash
ECR=272007598366.dkr.ecr.eu-central-1.amazonaws.com
aws ecr get-login-password --region eu-central-1 | docker login --username AWS --password-stdin $ECR
docker pull $ECR/daatan-app:release-X.Y.Z-migrations     # the version you are rolling back to
docker tag  $ECR/daatan-app:release-X.Y.Z-migrations daatan-migrations:latest
```

(AWS-era staging: pull `X.Y.Z-migrations` — `release-` tags exist only for prod releases — and
tag it `daatan-migrations:staging-latest`.)

then run the **Rollback** workflow for `X.Y.Z` (`docs/ROLLBACK.md`). On either path, Phase 4b/5
then find the schema up to date. If a collation-sensitive index looks wrong afterwards, see
`docs/DATABASE_COLLATION.md`.

---

## Docker Images

### ECR Repository

- Registry: `272007598366.dkr.ecr.eu-central-1.amazonaws.com`
- Repository: `daatan-app`

`deploy.yml` pushes every `main` build to Artifact Registry as well, in the same push
(`docs/GCP_MIGRATION.md`, "AWS dependencies"): `europe-west3-docker.pkg.dev/daatan/daatan`
(`AR_REPO` in `deploy.yml`), repositories `daatan-app` and `daatan-migrations`. The GCE VMs pull
from there; the migrations image is `daatan-migrations:X.Y.Z` / `sha-<commit>` rather than an
`-migrations` suffix. The table below gives the ECR names.

### Image Tags

| Tag | Purpose | Built from |
|---|---|---|
| `staging-latest` | Latest `main` app image (informational — deploys pull by digest) | `runner` stage |
| `staging-latest-migrations` | Latest `main` migrations image (informational) | `migrations` stage |
| `X.Y.Z` | Versioned app image, tagged by `deploy-staging` (after the tests passed) on the `main` build of the commit carrying that `package.json` version; a `v*` tag promotes it, never rebuilds it. Production and rollbacks pull this | `runner` stage |
| `X.Y.Z-migrations` | Versioned migrations image | `migrations` stage |
| `sha-<commit>` | Per-commit reference (7-char SHA); a release checks `X.Y.Z` has the same digest | `runner` stage |
| `sha-<commit>-migrations` | Per-commit migrations reference | `migrations` stage |
| `buildcache` | BuildKit layer cache | — |

### Dockerfile Stages

```
manifests ──► builder  ──► runner      (slim production app image, ~200MB)
                       └──► migrations  (full node_modules for prisma CLI, ~700MB)
```

- **`manifests`**: copies `package.json` / `package-lock.json` with the root version pinned to `0.0.0`, so the per-commit version bump doesn't invalidate `builder`'s `npm ci` layer (daatan#1992)
- **`builder`**: Full build environment — `npm ci`, Prisma generate, Next.js build
- **`runner`**: Slim production image — only `.next/standalone`, static files, and runtime node_modules
- **`migrations`**: `FROM builder`, removes `.next/public` — retains full `node_modules` for `prisma migrate deploy`

**Gotcha: dot-prefixed `public/` paths 404 in standalone mode.** Next.js's
`output: 'standalone'` static file server refuses to serve any `public/`
request path with a dot-prefixed path segment (a built-in security
default) — e.g. `public/.well-known/assetlinks.json` returned a live 404
for 4 days (2026-07-21 to 2026-07-25, see
[daatan#1176](https://github.com/Daatan/daatan/issues/1176)) despite being
committed, correct, and passing local `next dev` checks that didn't hit the
standalone runner. Sibling non-dotted `public/` files served fine the whole
time, which is what isolated it. If you ever need to serve another
`.well-known/*` file (Apple's `apple-app-site-association`, `security.txt`,
etc.), don't rely on `public/` — add a `next.config.js` `rewrites()` entry
pointing the dotted path at a normal API route that reads the file from
disk, same pattern as `src/app/api/well-known/assetlinks/route.ts`. Always
verify with a live `curl -sD -` against the deployed URL, not just a local
build — the standalone runner is the only place this bites.

---

## Deploy Time

| Scenario | CI time | Server time |
|---|---|---|
| Standard code-only deploy | +30–60s (migrations image) | +5–30s (incremental pull) |
| After a dependency or Prisma schema change (not a version bump) | +30–60s | +1–3 min (npm ci layer) |
| First deploy after PR #620 | +30–60s | +2–5 min (one-time: builder layers pulled) |

---

## Infrastructure

> On Google Cloud (Daatan/platform#71, #74): staging has been the GCE VM `daatan-staging` since
> 2026-12-04 and production the GCE VM `daatan-prod` since 2026-12-07, both reached over IAP +
> OS Login. How they deploy and the full list of AWS dependencies are in
> [GCP_MIGRATION.md](./GCP_MIGRATION.md). The EC2 table below is the AWS era: the prod box is
> stopped and kept for an EC2 rollback; the staging box is destroyed.

### EC2 Instances

| Role        | Instance ID             | IP               | Tag                   | IAM Role                    |
|-------------|-------------------------|------------------|-----------------------|-----------------------------|
| Production (destroyed with its EIP, Daatan/platform#76) | `i-04ea44d4243d35624`   | —  | `Environment=prod`    | `daatan-ec2-role-prod`      |
| Staging (destroyed with its EIP, Daatan/platform#76) | `i-0406d237ca5d92cdf` | — | `Environment=staging` | `daatan-ec2-role-staging` |

- **Access**: AWS SSM only — port 22 is closed
- **SSL**: Each instance has its own Let's Encrypt certificate via `certbot/dns-route53`. The GCE
  VMs renew over HTTP-01 through nginx's `/.well-known/acme-challenge/` instead
  (`docker-compose.prod.gcp.yml`).

### Staging is normally off

Staging runs only when something needs it (#2089). It is the GCE VM `daatan-staging`
(Daatan/platform#71). Its static address survives every stop, and so do the disk and database.
`staging.daatan.com` and `next.daatan.com` point at it (`terraform/route53.tf`). The old AWS
staging box no longer receives deploys and stays off.

**To use it, run one command:**

```bash
gh workflow run staging-up.yml -R Daatan/daatan            # on for 3 hours
gh workflow run staging-up.yml -R Daatan/daatan -f hours=6 # 1 to 12 hours
```

The run finishes when the app answers and prints how long that took. Staging already has the
latest `main`, because every merge deploys there.

- **A merge** starts the VM, deploys and verifies it there. It sets no stop of its own, so the VM
  stays on until the nightly stop.
- **A merge never shortens a manual session.** `staging-up.yml` sets `shutdown -h +N` on the VM;
  a merge's deploy leaves that timer alone.
- **The timers live on the VM** (`shutdown`, and the systemd timer `daatan-staging-stop.timer`
  that `infra/gcp/vm-bootstrap.sh` installs), so a cancelled run or a GitHub outage still stops it.
- **Nightly stop:** the VM powers off at 03:00 UTC every day, including during a manual session.
- **`watchdog.yml` and `cert-expiry.yml`** read the GCE VM's state (daatan#2463) and probe staging
  only while it is `RUNNING` (the page probes after 5 minutes of uptime). GitHub runs both a few
  times a day, so most staging sessions get no outside probe: the deploy's own health check on the
  VM is still the main signal. The on-box disk/CPU/memory checks cover production only (SSM does
  not reach the VM). Every deploy also starts the `certbot` renewal loop.
- **Rollback:** `rollback.yml` refuses `environment: staging`. To put staging on an older
  version, dispatch `deploy-gcp.yml` from that version's tag (`v1.94.0` or later; older tags
  have no `deploy-gcp.yml`).
- **`search-health.yml` checks production.** It used to call staging, so while staging was off
  every hourly run timed out and failed. The Oracul's search providers are shared, so prod reports
  the same credits. A manual run can still pick `target: staging`.
- **No cron or timer of ours runs on the box**, so nothing is lost while it is off.
- **Releases are unaffected.** A tag waits for that commit's `Deploy to Staging` to succeed, and
  that job starts the VM.

### DB backups (S3)

> **Production backs up on the GCE VM since the 2026-12-07 cutover.** The systemd timers
> `daatan-backup.timer` (04:00 UTC, backup + restore check) and `daatan-backup-dump.timer`
> (16:00 UTC, dump only) write to `gs://daatan-prod-backups-654644841675` ("On the GCE VM"
> below, and `docs/GCP_MIGRATION.md`, "Scheduled host jobs"); `backup.yml` only checks their
> freshness. The S3 bucket, the EventBridge schedule (now `DISABLED` in
> `terraform/backup_schedule.tf`) and the SSM paths described first are the AWS era, kept for an
> EC2 rollback.

The prod database is dumped twice a day, at **04:00 and 16:00 UTC** (RPO ≤ 12 h), to
`s3://daatan-db-backups-272007598366/backups/<UTC timestamp>.sql.gz`; the newest 60 are
kept, and every backup is restore-verified in a throwaway, memory-capped container. On the GCE
VM (below) only the 04:00 backup is (daatan#2495).

- **AWS-era trigger: EventBridge Scheduler → SSM Run Command** (`terraform/backup_schedule.tf`,
  schedule `daatan-prod-db-backup`, #1957; `DISABLED` since the cutover). It runs `scripts/backup-db.sh` and then
  `scripts/verify-backup.sh` from `~/app/scripts` on the prod box. Those copies are shipped
  by `deploy-production` (`DEPLOY_FILES` in `deploy.yml`), so a change to either script
  reaches the scheduled run only with the next `v*` release. GitHub's cron fired 4–5 h late
  on average, which is why the schedule moved off it.
- **With production on GCE (`PROD_PLATFORM=gce`), `backup.yml` takes no backup** (daatan#2466).
  It runs from `main`, which has no access to the prod VM on purpose (Daatan/platform#84). Its
  `check-gce` job signs in as `gha-deploy` (list-only on the bucket) and runs
  `ONLY_GCS=1 scripts/check-backup-freshness.sh backup`: green when the newest
  `backups/*.sql.gz` in GCS is younger than the `max_age_hours` input (13 by default), red when
  it is older or the listing fails. A red run's summary has the command that takes a backup on
  the VM: `daatan-backup-dump.service`, the dump alone, about 9 min. That is a production action.
  S3 is not asked: nothing there is a backup of the live database any more. The SSM job below
  runs only while the variable is unset.
- **Manual path: `backup.yml`** (`workflow_dispatch` only). Its cron fallback was retired on
  2026-10-27 after 12/12 on-time EventBridge runs: the late cron found the lock free and took
  a second full backup each time, so keep-newest-60 covered ~12.5 days instead of ~30. It ships
  the script inline from the checkout, so it does not depend on what is on the box.
- **Streamed, nothing staged on disk.** `backup-db.sh` pipes `pg_dump | gzip | aws s3 cp -`
  straight to S3 (daatan#2168: staging the ~4 GB dump in `/tmp` failed every backup for ~42 h
  once the root disk filled). A failed `pg_dump` fails the run and the partial object is
  removed; so is a result under 256 KiB, or one that, read back from S3, does not decompress to
  pg_dump's closing `-- PostgreSQL database dump complete` comment. Until v1.93.7 the check was
  "under half the newest existing backup" instead. After the 2026-12-01 snapshot strip
  (daatan#2434) took the dump from 7.3 GB to 0.7 GB, that rule threw away the 2026-12-02 04:00
  backup as incomplete. The deleted object stays as a noncurrent version under Object Lock.
  `backup.yml` waits up to 25 min for the dump and 55 min for the restore verification, and
  fails if either runs out. Each wait runs on its own 60-min AWS session: the job re-assumes
  the role before the verify step, because the role's `MaxSessionDuration` is 3600 s and the
  two waits together run longer. Keep the verify wait under 60 min. On 2026-11-26 a single
  session expired mid-wait: the job failed and alerted, and the restore check passed 3 min later.
- **Time limits (daatan#2303).** The scheduled SSM command may run 120 min
  (`db_backup_execution_timeout` in `backup_schedule.tf`). It exports `VERIFY_DEADLINE`, and
  `verify-backup.sh` gives the restore whatever is left of it (50 min on manual runs, which pass
  no deadline; the 50-min default does not cap scheduled runs). A restore that runs out of
  budget stops and alerts. Before this, SSM's limit
  SIGKILLed the run mid-restore: no trap ran, nothing alerted, and every scheduled verification
  from 2026-11-20 ended `TimedOut` for days. Each successful run logs seconds per GiB of dump,
  the number to watch as the DB grows.
- **No double runs.** Both scripts take the same box-side `flock`
  (`/var/lock/daatan-db-backup.lock`). Whichever run comes second exits 0 with
  `BACKUP_SKIPPED` / `VERIFY_SKIPPED`; `backup.yml` reports that as a green no-op and skips its
  own verify step.
- **Alerts.** On the scheduled path the scripts alert Telegram themselves (credentials from
  `~/app/.env`): `backup-db.sh` because the run sets `BACKUP_ALERT_ON_FAILURE=1`,
  `verify-backup.sh` always. `backup.yml` keeps its own failure step. Independently,
  `watchdog.yml` (`metric-alarm-watchdog` job) alerts the clean channel when the newest
  `backups/` object is older than 14 h — this catches a schedule that never fires.
- **Object Lock (GOVERNANCE, 14 d default retention)** since 2026-10-27 (#1957 B1,
  `aws_s3_bucket_object_lock_configuration.backups` in `terraform/s3.tf`). Every backup
  version is undeletable for 14 days except by a principal holding
  `s3:BypassGovernanceRetention` — so a compromised box or CI role cannot wipe the history.
  The keep-60 prune (`aws s3 rm`, no version id) still works: it only adds a delete marker.
  Uploads must carry a checksum header, which AWS CLI v2 ≥ 2.23 sends by default. Enabling
  Object Lock on a bucket is permanent; the retention rule itself can be changed or removed.
  Staging's bucket is not locked. No cross-region copy (B2/B3 not chosen).
- **The lock has one more user.** The daily snapshot-pool strip at 10:00 UTC
  (`terraform/snapshot_strip_schedule.tf`, daatan#2434; on the GCE VM the
  `daatan-snapshot-strip.timer`, enabled only once the S3 archive is synced to GCS,
  `docs/GCP_MIGRATION.md`) takes the same lock, and so do its
  manual runs. A backup that fires during one skips its slot, so start manual runs well clear of
  04:00 and 16:00. The strip writes to `archive/context-snapshot-sources/` in this bucket. The
  lifecycle rule doesn't touch that prefix; only `backups/` objects expire. Runbook: `docs/DATABASE.md`
  "Stripping superseded snapshot pools".
- **Run one now:** on EC2, `gh workflow run backup.yml -R Daatan/daatan`. On GCE that only checks; take one on the VM with `gcloud compute ssh daatan-prod --project daatan --zone europe-west3-a --tunnel-through-iap --command 'sudo systemctl start daatan-backup-dump.service'` (the dump alone, about 9 min; prescribed by `backup.yml`). `daatan-backup.service` is the heavier option: its restore check slows the site for about half an hour (daatan#2495). Either is a production action. To confirm it worked, look in `journalctl -u daatan-backup-dump.service` for `Uploaded gs://daatan-prod-backups-654644841675/backups/<ts>.sql.gz` timestamped after the start: a run that finds another backup holding the lock prints `BACKUP_SKIPPED` and exits 0 (`scripts/backup-db.sh`), and a green `backup.yml` only means some backup is under 13 h old.
- **Checking the schedule:** on the GCE VM, `systemctl list-timers 'daatan-*'` and
  `journalctl -u daatan-backup.service` (or `daatan-backup-dump.service`), and the newest
  `backups/` objects in GCS. AWS era: the 04:00/16:00 objects in S3 and the SSM command history
  for comment "Scheduled DB backup (EventBridge, #1957)". A missed run also trips the watchdog's
  14 h freshness alert (`scripts/check-backup-freshness.sh`: S3, and also GCS once
  `PROD_PLATFORM=gce`).
- **On the GCE VM (`DEPLOY_PLATFORM=gcp`, Daatan/platform#74).** Both scripts, and the snapshot
  strip (`docs/DATABASE.md`), also work against
  GCS: `gs://daatan-prod-backups-654644841675` by default, another bucket via `GCS_BACKUP_BUCKET`.
  Without the variable they run exactly as above. They stay single self-contained files, because
  `backup.yml` ships `backup-db.sh` alone. On GCS:
  - The bucket keeps every object 14 days and refuses to delete it (retention policy). So
    `backup-db.sh` streams the dump to `backups/incoming/<timestamp>.sql.gz`, runs the same
    checks on it there, and only then copies it server-side to `backups/<timestamp>.sql.gz`. A
    failed dump never becomes the newest backup; it stays in `incoming/` and expires.
  - There is no keep-60 prune: the bucket's lifecycle rule deletes `backups/` objects, `incoming/`
    included, after 30 days. `archive/` is kept.
  - Both scripts list `backups/*.sql.gz`, which matches only objects directly under `backups/`,
    so `verify-backup.sh` never restores a dump still in `incoming/`.
  - The failure alert points to the VM's journal instead of SSM.
  - `gce-deploy` ships all three scripts to `~/app/scripts` on the VM. There the systemd timer
    `daatan-backup.timer` runs backup and verify at 04:00 UTC and `daatan-backup-dump.timer` the
    backup alone at 16:00 (daatan#2495: a daytime restore check starved the site), through
    `infra/gcp/host-job.sh` with the same environment and time limit as the SSM command, and a
    failed run alerts from its `OnFailure=` unit. Both run with a low CPU weight and quota, the
    verify container with its own CPU cap (`VERIFY_CPUS`, default 0.5). The timers are installed
    off and are turned on by hand in the cutover window (`docs/GCP_MIGRATION.md`, "Scheduled host
    jobs"); on production they take the backups described at the top of this section.

---

## Secrets Bootstrap (`fetch-secrets.sh`)

Runtime environment variables are stored as two bundles — `daatan-env-prod` and
`daatan-env-staging`, each holding a full `.env` blob. They are pulled onto the instance at
deploy time by `scripts/fetch-secrets.sh` (called from `scripts/blue-green-deploy.sh`).

> **On the GCE VMs (both environments today) the bundles come from Google Secret Manager**,
> project `daatan`: with `DEPLOY_PLATFORM=gcp`, `fetch-secrets.sh` writes the latest version to
> `.env` byte for byte, reads `daatan-env-prod` only on the VM holding `/etc/daatan/gce-live`, and
> **fails the deploy** if the read fails — the silent fall-back below is the AWS path only. The
> AWS Secrets Manager copies were what the EC2 boxes read; the update flow is in
> [docs/SECRETS.md](./SECRETS.md), "Updating a Secret".

**Deploy-env → Secrets Manager name mapping (load-bearing alias):**

| `blue-green-deploy.sh` argument | `fetch-secrets.sh` `ENVIRONMENT` | Secret name |
|---|---|---|
| `production` | `production` | `daatan-env-prod` |
| `staging`    | `staging`    | `daatan-env-staging` |

The `production → prod` rename happens inside `fetch-secrets.sh` via a
`case` statement (historical: Terraform created the secret as
`daatan-env-prod` but the deploy pipeline uses the word `production`
everywhere else). **If you add a new deploy environment, extend the
`case` statement** — otherwise the pull will silently fall back to
the existing `.env` on the server and your new values will never go
live. The fall-back is intentional (so a transient IAM/network blip
doesn't brick a deploy) but it also hides genuine misconfigurations,
so watch the `⚠️ Could not fetch …` line in the deploy log.

```bash
# scripts/fetch-secrets.sh — excerpt
ENVIRONMENT=${1:-prod}
case "$ENVIRONMENT" in
  production) SECRET_SUFFIX="prod" ;;
  *)          SECRET_SUFFIX="$ENVIRONMENT" ;;
esac
SECRET_NAME="daatan-env-${SECRET_SUFFIX}"
```

See [SECRETS.md](../SECRETS.md) for the full list of variables carried
in the bundles, the update flow, and rotation runbooks. On the AWS boxes a few secrets were
instead read at runtime from SSM SecureStrings (`OPENROUTER_API_KEY` per env,
`ORACLE_API_KEY` shared), with the bundle value as fallback; the GCE VMs cannot read SSM and
use the bundle value — see [docs/SECRETS.md](./SECRETS.md).

---

## Manual / Emergency Operations

### Manual staging deploy (workflow dispatch)

Go to **Actions → CI/CD Pipeline → Run workflow**, select `staging`.

### Manual production deploy (workflow dispatch)

Production is the GCE VM `daatan-prod` (`PROD_PLATFORM=gce`): dispatch on the version's own
tag with `target: gce-active`:

```bash
gh workflow run deploy.yml -R Daatan/daatan --ref vX.Y.Z -f environment=production -f target=gce-active
```

The AWS box (`target: ec2`, the input's default) is destroyed (Daatan/platform#76), so an `ec2`
dispatch has nothing to deploy to; removing that path is #2564. See `docs/GCP_MIGRATION.md`,
"Which workflow run deploys what".

### Rollback production

Preferred: the GitHub Actions **Rollback** workflow (Actions → Rollback → Run workflow),
which redeploys an existing versioned image. See `docs/ROLLBACK.md`.

Tagging an older commit is **not** a rollback path. A tag push never rebuilds: it deploys the
image already built on `main` for that commit, and only if the tag equals `package.json`'s
version at that commit. It refuses a version lower than the live one
(`scripts/refuse-downgrade.sh`; an equal version passes, so re-running the live tag restores
it), and it never deploys staging. Deliberate downgrades go through the Rollback workflow or a
manual production dispatch, which are not checked for a downgrade.

### Restarting the app on prod — do NOT force-recreate

⚠️ **Never run `docker compose up --force-recreate app` directly on production.**
It recreates the container in-place under live load and can spike CPU/memory — on
2026-05-05 this took daatan.com down for ~22 min and killed the SSM agent for ~20 min.

- **Deploy a new image:** use `scripts/blue-green-deploy.sh production` — the standard,
  health-checked, zero-downtime path.
- **Restart the running container (no rebuild):** `docker compose restart app` (the
  memory-pressure watchdog uses `docker restart daatan-app`). A restart keeps the
  container's original environment — it does **not** pick up a changed `.env`; that takes
  a redeploy (blue-green recreates the container with fresh `-e` values).

### View live logs

On the VM over IAP:
`gcloud compute ssh daatan-prod --project daatan --zone europe-west3-a --tunnel-through-iap --command 'sudo docker logs daatan-app --tail 100'`
(`docker logs` keeps working beside the `gcplogs` driver: Docker's dual logging). The stopped AWS
box was reached over SSM. For a quick health check, `curl -s https://daatan.com/api/health`.

### Logs that survive a deploy (CloudWatch)

> **On the GCE VMs the containers log to Google Cloud Logging** through the `gcplogs` driver, as
> the VM's service account (`scripts/blue-green-deploy.sh`, `docker-compose.prod.gcp.yml`; app
> lines carry the container's first name, `…-new`: `docs/GCP_MIGRATION.md`). CloudWatch
> `/daatan/prod/containers` stopped receiving at the 2026-12-07 cutover; what follows is the
> AWS era.

`docker logs` belongs to the container, and blue-green removes the old container, so its
logs go with it (daatan#1788). The app, nginx and postgres containers therefore also ship to
CloudWatch Logs (`awslogs` driver, `mode=non-blocking`): log group `/daatan/prod/containers`
or `/daatan/staging/containers` (30-day retention, Terraform-owned in `terraform/logging.tf`),
one stream per container instance — `daatan-app/<UTC deploy timestamp>`, `daatan-nginx`,
`daatan-postgres[-staging]`. `docker logs` keeps working (Docker's dual logging).

Logs Insights, across deploys:

```
fields @timestamp, @logStream, @message
| filter @logStream like /daatan-app/
| sort @timestamp desc
| limit 100
```

- The group must exist before a deploy reaches an environment: the flags omit
  `awslogs-create-group` on purpose (a driver-created group has no retention), so a missing
  group makes `docker run` fail at container start, before the old container is touched.
- The rollback `docker run` uses bounded `json-file` instead of `awslogs`, so a log-driver
  problem can never leave the site with no container.
- Postgres and nginx pick up a changed `logging:` block automatically: Phase 1 runs
  `compose up -d <db>` and Phase 1c runs `compose up -d --no-deps nginx` on every deploy.
  Both are no-ops unless that service's compose config changed; when it did, the container is
  recreated (postgres: seconds of DB restart; nginx: seconds of 502s). `--no-deps` matters:
  nginx `depends_on: app`, and the app is started by `docker run`, not by compose.

---

## Required Secrets

**GitHub Actions secrets** (referenced as `secrets.*` in `.github/workflows/`):

| Secret                         | Used by                              |
|--------------------------------|--------------------------------------|
| `AWS_ROLE_ARN`                 | OIDC auth for all AWS operations — the role (`terraform/oidc_github.tf`) only trusts runs on `main` and jobs in the `production` environment (whose deployment policy admits only `main` and `v*` tags), and may `SendCommand` only to the prod, staging and Oracul instances; a workflow run from any other branch gets no AWS credentials |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | Baked into Docker image at build     |
| `TELEGRAM_BOT_TOKEN`           | Deploy success/failure notifications |
| `TELEGRAM_CHAT_ID`             | Deploy notifications target          |
| `TELEGRAM_CLEAN_CHAT_ID`       | Prod deploy notifications + high-signal workflow alerts (falls back to `TELEGRAM_CHAT_ID`) |
| `BOT_RUNNER_SECRET`            | Bot + cron triggers (`bots.yml`, `heartbeat.yml` and the other `/api/cron/*` workflows — all validate against the app's `BOT_RUNNER_SECRET`) |
| `STAGING_URL`                  | Bot cron + heartbeat target URL (staging) |
| `GSC_SA_KEY`, `YWM_OAUTH_TOKEN`, `CRUX_API_KEY` | SEO report (`seo-report.yml`) |
| `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_PASSWORD` | Android release signing (`android-release.yml`) |

There is no `CRON_SECRET` GitHub secret and no code reads one (`heartbeat.yml` used to, and
got 401s). An `OPENROUTER_API_KEY` GitHub secret is referenced by no workflow (see
[docs/SECRETS.md](./SECRETS.md)).

**App runtime env** (in the `daatan-env-<env>` bundle, passed to the container by
`blue-green-deploy.sh` — not GitHub secrets):

| Variable                       | Purpose                              |
|--------------------------------|--------------------------------------|
| `INDEXNOW_KEY`                 | IndexNow instant indexing (Bing/Yandex) — optional; omit to disable |
| `TELEGRAM_WEBHOOK_SECRET`      | Shared secret for the Telegram bot webhook — unset = fail closed |
| `TELEGRAM_ROLLBACK_CHAT_IDS`   | Comma-separated Telegram chat IDs allowed to use `/status` (old name kept) |
| `TELEGRAM_ADMIN_MAP`           | JSON map of Telegram user id → `User.id` (`{"123":"cuid1"}`) — optional User-link enrichment for the manual number-rating feedback buttons (daatan#1223); voting is open to all channel members, safe to leave unset |
