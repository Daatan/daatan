# Moving daatan from AWS to Google Cloud

Tracking: Daatan/platform#71 (staging on GCE) and #74 (production on GCE), under the AWS-exit
umbrella. This page covers the daatan repo only: how its staging deploys to a Google Compute
Engine VM, how production does, and every place the app and its CI still depend on AWS.

> **Status (2026-12-08):** staging has run on the GCE VM `daatan-staging` since 2026-12-04, and
> **production on the GCE VM `daatan-prod` since the 2026-12-07 cutover window** (22:08–22:43
> UTC), with `PROD_PLATFORM=gce`. The AWS prod box is stopped and kept for an EC2 rollback.
> Passages below written before the cutover (such as "the state until the window") describe the
> plan as it was then.

## Staging on GCE: how it deploys

**Every merge to `main` deploys staging here.** `deploy.yml`'s `Deploy to Staging` job (same
name as before, which `resolve-release` waits for) runs two composite actions,
`.github/actions/gce-vm-up` and `.github/actions/gce-deploy`. It deploys the digest that its own
`build-app-image` and `build-migrations-image` jobs pushed to ECR and Artifact Registry in one
push, so a `v*` tag of that commit later ships the same bytes to production (daatan#1954).
Production deploys to the GCE VM `daatan-prod` since 2026-12-07 (below). The AWS staging box no
longer receives deploys.

`.github/workflows/deploy-gcp.yml` is the manual (`workflow_dispatch`) path to the same VM: it
builds the dispatched commit itself (step 1 below) and then runs the same two actions. The two
share the concurrency group `deploy-staging`, so only one deploy reaches the VM at a time.

1. **Build** (`deploy-gcp.yml` only; a merge uses `deploy.yml`'s images). The app and
   migrations images are built from the dispatched commit and pushed to
   Artifact Registry as `europe-west3-docker.pkg.dev/daatan/daatan/{daatan-app,daatan-migrations}:sha-<commit>`.
   The build args are the same as `deploy.yml`'s, and so is the BuildKit cache (read only).
   Nothing is copied from ECR, so the workflow needs no AWS credentials at all.
2. **Authenticate.** GitHub OIDC is exchanged through Workload Identity Federation for the
   `gha-deploy` service account. The provider accepts this repository only from
   `refs/heads/main` and `refs/tags/v*`, so dispatch from `main` (or a `v*` tag). The first
   job fails any other ref before anything tries to authenticate.
3. **Wake.** The VM is started (or resumed) if it is stopped. Staging powers itself off at
   03:00 UTC. A merge sets no earlier stop, so the VM stays on until then.
   `staging-up.yml` starts it for 1 to 12 hours (`shutdown -h +N` on the VM).
4. **Deploy over IAP + OS Login.** Port 22 is open only to IAP. One `gcloud compute ssh
   --tunnel-through-iap` session unpacks the deploy files into `/home/ubuntu/app` and runs
   `infra/gcp/deploy-on-vm.sh` as root. That script:
   - runs `infra/gcp/vm-bootstrap.sh`, which is idempotent;
   - reads `daatan-env-staging` from Secret Manager into `.env`;
   - logs Docker in to Artifact Registry as the VM's service account;
   - pulls both images by digest;
   - applies pending migrations itself when the staging database is tiny (see below);
   - runs the existing `scripts/blue-green-deploy.sh staging` with `DEPLOY_PLATFORM=gcp`
     (the opt-in seams below).

`DEPLOY_PLATFORM=gcp` is opt-in. Unset, every script behaves exactly as it does on AWS. It
changes three things:

| Script | With `DEPLOY_PLATFORM=gcp` |
|---|---|
| `scripts/fetch-secrets.sh` | Reads Google Secret Manager. A failed read is fatal; on AWS it falls back to the old `.env` |
| `scripts/blue-green-deploy.sh` | Layers `docker-compose.staging.gcp.yml` over the compose file (nginx and postgres log through `gcplogs`) and starts the app with `--log-driver gcplogs` |
| `scripts/cleanup-docker-images.sh` | No change of its own. `IMAGE_REPO` selects the registry to prune |

### Verifying on the VM, and the certificates

Since December 2026 the `staging` and `next` A records point at this VM's static address, in
Route 53 (`terraform/route53.tf`) and in the Cloud DNS copy (Daatan/platform `gcp/dns.tf`).
Before that they pointed at AWS. So `vm-bootstrap.sh` pins `staging.daatan.com` and
`next.daatan.com` to `127.0.0.1` in the VM's `/etc/hosts`, and the pin stays, so the deploy's
checks never depend on public DNS. The deploy's own checks reach this VM's nginx: blue-green
Phase 7 (`verify-health.sh`), Phase 8 (`/api/auth/providers`), and the final `curl`. Containers
use Docker DNS and see public DNS.

The first time, there is no Let's Encrypt certificate yet: HTTP-01 cannot be answered for a
name that points elsewhere. `vm-bootstrap.sh` then writes a self-signed placeholder for each
hostname, so nginx starts. Only this host trusts it, through its CA store. The certificate is
`CA:FALSE`, so it cannot vouch for any other name.

**The real certificate is issued after the staging A records point at this VM**, with HTTP-01
webroot, the way AWS staging gets its certificate. nginx already serves
`/.well-known/acme-challenge/` on port 80 from `certbot/www`. As root in `/home/ubuntu/app`, for
each of `staging.daatan.com` and `next.daatan.com`:

1. Move the placeholder aside: `mv certbot/conf/live/<host> /root/placeholder-<host>`.
   Otherwise certbot writes `<host>-0001`, which nginx does not read. nginx keeps serving the
   placeholder it loaded until step 3. Don't run a deploy in between, or the bootstrap writes
   a new placeholder. If step 2 fails, move it back before anything restarts nginx.
2. `docker compose -f docker-compose.staging.yml -f docker-compose.staging.gcp.yml run --rm
   --entrypoint certbot certbot certonly --webroot -w /var/www/certbot -d <host>
   --non-interactive --agree-tos --register-unsafely-without-email`. `--entrypoint` is needed
   because the service's own entrypoint is the renewal loop. Run it with `--dry-run` first,
   before step 1. The account has no email address: Let's Encrypt no longer sends expiry mail,
   and the renewal loop below does the renewing.
3. `docker exec daatan-nginx nginx -s reload`.

From then on the `certbot` service's loop renews the certificates. On the next deploy the
bootstrap sees they are no longer self-signed and drops the trust entries.

### Must exist before the first run

All of these belong to the Google-side foundation (Daatan/platform), not this repo:

- **VM.** `daatan-staging` in `europe-west3-a`, with Ubuntu 24.04, OS Login and IAP-only SSH.
- **Its service account** needs:
  - `roles/secretmanager.secretAccessor` on `daatan-env-staging`;
  - `roles/artifactregistry.reader` on the `daatan` repository;
  - `roles/logging.logWriter`;
  - the `cloud-platform` access scope.
- **`gha-deploy`** (Workload Identity, this repository from `main` or `v*` tags only) needs:
  - `roles/artifactregistry.writer` on the `daatan` repository;
  - `roles/iap.tunnelResourceAccessor`;
  - `roles/compute.osAdminLogin` on the VM;
  - `compute.instances.get` and `compute.projects.get`, because `gcloud compute ssh` reads
    project metadata to detect OS Login (`roles/compute.viewer` covers both);
  - `roles/iam.serviceAccountUser` on the VM's service account, which OS Login requires for
    a VM that runs as a service account;
  - `compute.instances.start` and `compute.instances.resume` on `daatan-staging` only (the
    custom role `daatanVmWaker`), so a run can wake the stopped VM.
- **Secret `daatan-env-staging`.** Same content as the AWS Secrets Manager secret of that name.
  Copy it byte for byte, for example
  `aws secretsmanager get-secret-value --secret-id daatan-env-staging --query SecretString --output text | gcloud secrets versions add daatan-env-staging --data-file=-`.
  The box cannot read SSM, so if `OPENROUTER_API_KEY` or `ORACLE_API_KEY` live only in SSM
  Parameter Store (`/daatan/staging/...`), add them to this copy too.
- **Production (`daatan-prod`)**, all in Daatan/platform `gcp/`: the VM's service account reads
  `daatan-env-prod`, `daatan-env-prod-rehearsal` and `elections-env` (`secrets.tf`), and has
  Artifact Registry reader on `daatan` and `elections` (`registry.tf`) and `logging.logWriter`
  (`iam.tf`). `gha-prod`, from `v*` tags only, logs in to this VM alone (`iam.tf`, platform#93).
- **Workflow on `main`.** GitHub lists a `workflow_dispatch` workflow only once it is on the
  default branch, and only `main` or a `v*` tag can authenticate. So it deploys code that is
  already merged: `gh workflow run deploy-gcp.yml -R Daatan/daatan --ref main`.

### Production on GCE (platform#74): standby, rehearsal, active

Production has served from the VM `daatan-prod` since the 2026-12-07 cutover (mode `active`).
Before it, production served from AWS. The VM gets the same on-box path as staging,
`infra/gcp/deploy-on-vm.sh production` through `.github/actions/gce-deploy`, so the cutover
window deploys the release that is already live on AWS rather than a new one. `deploy.yml`'s
`Deploy to Production (GCE)` job calls it (below); the GCE deploy SA for production, `gha-prod`,
authenticates only from a `v*` tag ref (Daatan/platform#93), so every run of that job is on one.

**The VM's own state picks what a production deploy does**, never the caller. It prints one line,
`DAATAN_MODE=<mode>`, before anything else:

| Mode | On the VM | What a deploy does |
|---|---|---|
| `standby` | neither file below | bootstrap, pull and tag both images. Reads no secret, starts nothing. The state until the window |
| `rehearsal` | `/etc/daatan/rehearsal` | a full blue-green deploy with `daatan-env-prod-rehearsal` |
| `active` | `/etc/daatan/gce-live` | a full blue-green deploy with `daatan-env-prod`; the certificates must be real |

Both files at once is an error. No script creates or removes either: a person does, as root, in
the rehearsal and the window. **The marker comes before the window's deploy**: it is what lets
the box read `daatan-env-prod`, so the order in the window is marker, deploy, health on the box,
then DNS. Before DNS moves, a deploy here reaches no user. The way back is to stop the app
(`docker rm -f daatan-app`), then remove the marker and `.env`: the marker alone does not stop a
running app that holds the real keys.

> **Since the cutover this VM is production: `docker rm -f daatan-app` here takes daatan.com
> down.** Run it only as part of a planned move back to AWS (`docs/ROLLBACK.md`, "Production on
> GCE"; the cutover plan on Daatan/platform#74).

**Why the real bundle needs the marker.** For the rehearsal the box holds a restored copy of
real users while AWS is still production. With the real keys it could mail them, push to their
browsers and post to the Telegram channels. So `scripts/fetch-secrets.sh` on GCP:

- refuses `daatan-env-prod` unless `/etc/daatan/gce-live` exists, whoever runs it;
- reads the secret named in `DAATAN_ENV_SECRET` instead of `daatan-env-<env>` when it is set
  (`deploy-on-vm.sh` sets `daatan-env-prod-rehearsal` in rehearsal mode, and
  `blue-green-deploy.sh` runs `fetch-secrets.sh` again with the same environment);
- for a `*-rehearsal` secret, writes no `.env` if any of these keys has a value:
  `RESEND_API_KEY`, `TELEGRAM_BOT_TOKEN`, `VAPID_PRIVATE_KEY`, `INDEXNOW_KEY`,
  `GOOGLE_INDEXING_PRIVATE_KEY`, `BOT_RUNNER_SECRET`, `GH_ROLLBACK_TOKEN` (the last one no longer
  read by the app, daatan#2497). It prints key names, never values. The app starts without them: each sender checks its key and does nothing.

What else differs from staging:

- `vm-bootstrap.sh production` pins `daatan.com`, `www`, `prod` and `elections.daatan.com` to
  `127.0.0.1`. It keeps two certificate directories, `daatan.com` (which covers daatan.com,
  www and prod) and `elections.daatan.com`, as `nginx-prod-ssl.conf` reads them.
- It never powers the VM off, and removes `daatan-staging-stop.timer` if a staging-style run
  left one there.
- In `active` mode `deploy-on-vm.sh` runs it with `REQUIRE_REAL_CERTS=1`. The deploy then fails
  on a placeholder, on a certificate that expires within 7 days, or on one that does not cover
  its names. daatan.com sends HSTS with `includeSubDomains`, so browsers do not let users click
  through a bad certificate. The certificates are issued on the VM by DNS-01 before the flip
  (platform#74, step 1g); the AWS ones are never copied.
- `docker-compose.prod.gcp.yml` logs nginx and postgres through `gcplogs`. It runs
  `certbot/certbot`, which renews over HTTP-01 webroot, instead of AWS's `certbot/dns-route53`.
- `gce-deploy` ships `docker-compose.prod*.yml`, `nginx-prod-ssl.conf` and
  `refuse-downgrade.sh`. It sets `REFUSE_DOWNGRADE=1` (blue-green Phase 4a, against the running
  container) unless the caller passes `refuse-downgrade: false`, as a rollback will. It never
  sets `ALLOW_TINY_DB_BACKUP` or a stop timer for production.
- `deploy-on-vm.sh` checks the VM's name with the metadata server: `production` runs only on
  `daatan-prod`, `staging` only on `daatan-staging`.
- **Scheduled host jobs.** On AWS, EventBridge runs these over SSM; here they are systemd timers.
  `vm-bootstrap.sh production` installs the units from `infra/gcp/systemd/` through
  `install-host-jobs.sh`:

  | Timer | When (UTC) | Runs (`infra/gcp/host-job.sh`) | Mirrors |
  |---|---|---|---|
  | `daatan-backup.timer` | 04:00 | `backup-db.sh`, then `verify-backup.sh` | `terraform/backup_schedule.tf` |
  | `daatan-backup-dump.timer` | 16:00 | `backup-db.sh` only: no restore check in the day (daatan#2495) | `terraform/backup_schedule.tf` |
  | `daatan-snapshot-strip.timer` | 10:00 | `strip-snapshot-sources.sh`, `APPLY=1` | `terraform/snapshot_strip_schedule.tf` |
  | `daatan-market-sync.timer` | hourly at :47 | GET `/api/cron/external-market-sync` | `terraform/market_sync_schedule.tf` |
  | `daatan-disk-check.timer` | every 15 min | `check-disk-space.sh production` | `watchdog.yml` disk-watchdog, over SSM |
  | `daatan-health-check.timer` | every 5 min | `check-system-health.sh production`: memory and CPU alerts, and the app's memory-pressure restart | `watchdog.yml` disk-watchdog, over SSM |

  - Each job runs as root with `HOME=/home/ubuntu` and `DEPLOY_PLATFORM=gcp`, from private
    copies of the scripts, under the same time limit as its SSM command. market-sync calls
    `https://daatan.com`, which `/etc/hosts` points at the VM, with the cron secret on stdin.
  - **The backups yield the CPU to the site** (daatan#2495). The VM is an e2-medium: 2 vCPUs,
    one sustained. The first backups and verifies there (2026-12-07/08, ~35 min each) starved
    the app: elections and the uptime checks timed out, and app writes hit Prisma transaction
    timeouts (news-indexer context pushes got 500 and were retried). Most of it fell in the
    restore check, but the dump alone caused some too. Now:
    - both backup units run with `CPUWeight=10` (the containers have the default 100) and
      `CPUQuota=50%`, and so does `daatan-snapshot-strip.service` (daatan#2509: unlimited, its
      2026-12-08 run took 50 min and 36.5 min of CPU, with elections DB timeouts throughout;
      its UPDATE phase runs inside daatan-postgres, which the unit's limits don't reach);
    - the verify container gets `--cpus` `VERIFY_CPUS` (default 0.5), a low `--cpu-shares` and
      lz4 TOAST compression;
    - the dump is compressed with `gzip -1`;
    - the restore check runs only at 04:00.

    The 16:00 dump is still checked for completeness before it becomes the newest backup.
  - A failed job (an error, or the time limit) starts `daatan-job-failed@<unit>`, which posts the
    run's last journal lines to the clean Telegram channel. The backup and strip scripts alert
    too, so a failure there can bring two messages. Without Telegram credentials in `.env` the
    handler prints the alert to the journal instead.
  - **The two checks repeat an alert at most every 6 h** while its condition lasts
    (`ALERT_COOLDOWN_SECONDS`, set by `host-job.sh`), and `daatan-job-failed@` posts at most once
    per unit per 6 h (`JOB_FAILED_COOLDOWN`), so a check that keeps failing every 5 minutes
    sends one message, not 72. Each backup unit and the strip runs once a day, so each of
    their failures still posts; a failed manual re-run within 6 h of an alert goes to the
    journal only. An alert Telegram refuses starts no cooldown and fails the run, so
    `daatan-job-failed@` posts it as plain text. On AWS, GitHub started the same checks hours
    apart; here the memory-pressure restart (two `memory-pressure` readings in a row) acts within
    ~10 minutes. Once `PROD_PLATFORM` is `gce`, `watchdog.yml` skips its SSM disk-watchdog job,
    and reads backup and strip freshness from GCS as well as S3
    (`scripts/check-backup-freshness.sh`).
  - **The timers run only where production is live.** Without `/etc/daatan/gce-live` (standby,
    rehearsal) every deploy stops and disables them: a rehearsal holds a copy of real users, and
    a backup or strip from it would write undeletable objects to the production bucket. With the
    marker, a deploy leaves them as they are and warns for each one that is off. **Nothing turns
    them on but a person**, in the cutover window (platform#74, W7):
    ```bash
    sudo systemctl enable --now daatan-backup.timer daatan-backup-dump.timer \
      daatan-market-sync.timer daatan-disk-check.timer daatan-health-check.timer
    # Only after archive/context-snapshot-sources/ is synced from S3 and compared (docs/DATABASE.md):
    sudo systemctl enable --now daatan-snapshot-strip.timer
    systemctl list-timers 'daatan-*'
    ```
    No timer has `Persistent=`, so enabling one never fires a catch-up run. One run by hand on
    the live VM: `sudo systemctl start daatan-backup-dump.service` (the dump alone, as
    `backup.yml` prescribes), then `journalctl -u <unit>` and look for `Uploaded gs://…` after the
    start (`BACKUP_SKIPPED` exits 0). `daatan-backup.service` adds the restore check, the heavier
    option: it slows the site for about half an hour (daatan#2495).
  - **On a rehearsal VM, never start the backup or strip units by hand**: the strip unit always
    runs with `APPLY=1`, and both write to the production bucket. To watch `OnFailure=` work
    there, start `daatan-market-sync.service`: the rehearsal `.env` has no `BOT_RUNNER_SECRET`, so
    it fails before `curl`, and the handler prints its alert to the journal.
  - **Taking production back to AWS after the timers are on:** removing the marker does not stop
    them. Run `sudo systemctl disable --now daatan-backup.timer daatan-backup-dump.timer
    daatan-snapshot-strip.timer daatan-market-sync.timer daatan-disk-check.timer
    daatan-health-check.timer` first, or deploy
    once more after the marker is gone.
  - Staging has none of these units; `install-host-jobs.sh staging` removes any it finds.

#### Which workflow run deploys what

The repository variable **`PROD_PLATFORM`** says where production runs. It is unset until the
window's W1, when it is set by hand (`gh variable set PROD_PLATFORM -R Daatan/daatan --body
gce`); unsetting it is part of going back to AWS. The rule: `PROD_PLATFORM=gce` goes with the VM
in mode `active`, and nothing else does. `infra/gcp/prod-deploy-gate.sh` holds the decisions
(tested in `__tests__/scripts/prod-deploy-gate.test.ts`), and `deploy-on-vm.sh` refuses again on
the VM if its mode is not the expected one (`EXPECT_MODE`), so a mode change between the job's
read and the deploy fails the job instead of running the wrong mode.

| Run | `PROD_PLATFORM` | AWS job (`Deploy to Production`) | GCE job (`Deploy to Production (GCE)`) |
|---|---|---|---|
| `v*` tag push | unset | deploys, as before | VM running in `standby`: sync (pull, start nothing). Stopped, or in `rehearsal`: skipped with a warning. Any other state or failure: the job fails, but the release stays green (`continue-on-error`) and the noisy Telegram chat hears of it |
| `v*` tag push | `gce` | skipped | the production deploy: the VM must be running in `active` |
| dispatch, `target: ec2` (default) | unset | deploys the `version` input, as before | skipped |
| dispatch, `target: ec2` | `gce` | only with `confirm: EC2-ROLLBACK`; resolve-release fails otherwise. The box is destroyed (Daatan/platform#76), so this now fails either way; removal: #2564 | skipped |
| dispatch, `target: gce-standby` / `gce-rehearsal` | unset | skipped | the VM must be running in that mode |
| dispatch, `target: gce-active` | `gce` | skipped | the VM must be running in `active` (the window's W4) |

A dispatch to the VM runs on the version's own tag, because `gha-prod` accepts only `v*` refs:

```bash
gh workflow run deploy.yml -R Daatan/daatan --ref vX.Y.Z -f environment=production -f target=gce-rehearsal
```

The GCE job deploys the image built from the tag's commit (`sha-<short>` in Artifact Registry),
and only if `daatan-app:X.Y.Z` and `daatan-migrations:X.Y.Z` point at the same digests.
`deploy-staging` adds those tags after the tests pass, and never moves an existing one
(Daatan/platform#83 item 1), so releases before the one carrying this have none and cannot be
deployed to the VM. A `gce-*` dispatch skips the `build` job (dependency install, `npm audit`):
the `X.Y.Z` tag already proves the tests passed, and a new advisory or a registry outage must not
block a rollback or the cutover deploy. `gha-prod` cannot start the VM: start it by hand before the
rehearsal. A tag push refuses a downgrade on the box; a dispatch does not (it is how a deliberate
one is done).
Telegram: `active` results go to the clean chat like the AWS deploy; a standby or rehearsal
failure goes to the noisy chat; a skip and a standby success send nothing.

**The AWS fence is only as old as this workflow file.** A dispatch or a re-run on a tag released
before this change still runs the old AWS job, which knows nothing of `PROD_PLATFORM`. The hard
fence is on the AWS side: after the cutover the AWS box is stopped (the AWS job's SSM ping check
then fails it), and decommissioning removes the AWS deploy role.

**A dropped session does not stop a deploy halfway**, on either VM. `deploy-on-vm.sh` ignores
SIGHUP and writes its output through `tee -p` into `/var/log/daatan-deploy.log` (one older copy
kept as `.1` past 10 MB). The ssh session sends keepalives. If the job fails with a connection
error, read that log on the VM before running the deploy again. A second deploy that starts
while one is still running stops at once (`flock` on `/run/daatan-deploy.lock`).

### The tiny staging database

GCE staging holds no restored data: prod data does not go into staging, and AWS staging has
nothing worth copying. Its database is built from migrations alone, so its pre-migrate dump is
always far under the 256 KiB floor at which blue-green Phase 4b refuses to migrate. Without an
exception, every deploy that brings a migration, the very first included, would stop there.

So `deploy-on-vm.sh` checks `prisma migrate status` before blue-green runs. If a migration is
pending and the dump is under 256 KiB, it keeps that dump in `backups/pre-migrate/`, prints a
banner, and applies the migrations itself. Phase 4b then finds nothing pending. This happens
only when all three hold:

- `ALLOW_TINY_DB_BACKUP=1`, which only the `gce-deploy` action sets;
- the environment is `staging`;
- `DEPLOY_PLATFORM=gcp`.

A dump of 256 KiB or more is a real database and goes through Phase 4b as usual. The floor in
`blue-green-deploy.sh`, which guards production, is unchanged.

### Known limits

- **First real run: 2026-12-04** (v1.94.0, Daatan/platform#71). The run passed.
  - It proved IAP, OS Login, Artifact Registry, Secret Manager, `gcplogs`, the `/etc/hosts` pin and the self-signed placeholder.
  - Blue-green took 107 s.
  - The stop timer was armed, and public DNS still pointed at AWS.
  - The VM keeps a reserved static address, so the nightly stop does not change the IP an A record points at.
- **The app's Cloud Logging lines carry the container's first name, `/daatan-app-staging-new`.**
  - That is the name blue-green starts the new container with.
  - Docker's `gcplogs` driver records the name at creation, and the later rename to `daatan-app-staging` does not change it.
  - Filter on both names, e.g. `jsonPayload.container.name=~"daatan-app-staging"`.
- **Merges deploy here, and the `staging` and `next` A records point here, since December
  2026** (Daatan/platform#71). The VM is off from 03:00 UTC until the next merge or
  `staging-up.yml`, so a connection error then means it is off, not an outage. `next.daatan.com`
  answers 502: nothing runs behind its nginx block on this VM.
  - `watchdog.yml` and `cert-expiry.yml` read this VM's state through Workload Identity
    (`compute.viewer`) and probe staging only while it is `RUNNING` (daatan#2463). GitHub runs
    them a few times a day, so the deploy's own checks on the VM remain the main signal. The
    disk-watchdog's on-box checks cover production only.
  - `rollback.yml` refuses `environment: staging`. It points at `deploy-gcp.yml --ref v<version>`,
    which works from `v1.94.0` on.
  - A pending `shutdown -h +N` or the 03:00 UTC stop can fire during a deploy. The AWS path
    re-armed its timer first; this one does not. The staging job then fails, and a `v*` tag of
    that commit waits until the job is re-run.
  - `deploy.yml`'s staging job and `deploy-gcp.yml`'s deploy job share one concurrency group, and
    GitHub keeps one pending job per group. So a `deploy-gcp.yml` dispatch while a merge's deploy
    is queued cancels that deploy, and its commit can't be tagged. Don't dispatch while a merge
    deploy is queued.
  - `cert-expiry.yml` reads the staging certificate only when its daily run finds the VM on. The
    `certbot` loop runs `renew` on start and every 12 h, and the VM starts the loop on every boot.
- **compose warns about variables the secret does not set** (`RESEND_API_KEY`, `INDEXNOW_KEY`, `GOOGLE_VERTEX_LOCATION` and others).
  - The secret is a copy of the AWS one, so staging behaves as it does on AWS.
  - Before production moves, compare the production secret's key names, not their values, with what `docker-compose.prod.yml` reads.

### Not covered yet

- Production on GCE: monitoring and alerts beyond the host jobs' own (platform#74 step 1d), and
  the S3 → GCS sync of the strip archive. Deploy and rollback are in place: with
  `PROD_PLATFORM=gce`, `rollback.yml` dispatches `deploy.yml` on the older
  version's tag (`docs/ROLLBACK.md`). Backup, restore verification, the snapshot strip and the
  market sync have systemd timers on the VM, installed off until the cutover (above).
- Alerts.
- DNS cutover beyond `staging` and `next`.
- Removing the AWS SDK calls listed below.

## AWS dependencies (as of this change)

**App runtime:**

| Dependency | Where | On a GCE VM without AWS credentials | Replacement |
|---|---|---|---|
| Container logs (CloudWatch `awslogs`) | `scripts/blue-green-deploy.sh` `awslogs_args`, `docker-compose.{staging,prod}.yml` | Container start fails | `gcplogs`, done for staging here |
| Env blob (Secrets Manager) | `scripts/fetch-secrets.sh` | Old `.env` or none | Secret Manager, done for staging here |
| Images (ECR) | `deploy.yml`, `rollback.yml`, `scripts/cleanup-docker-images.sh` | Not reachable | Artifact Registry. `deploy.yml` pushes every main build to both registries in one push, so the digest is the same in each (Daatan/platform#71) |
| ~~SSM SecureString keys (`OPENROUTER_API_KEY`, shared `ORACLE_API_KEY`)~~ | — | — | **Done in Daatan/platform#108:** the app reads both from env only; `src/lib/aws/secrets.ts` is gone |
| ~~Bedrock AI-panel members (Qwen in eu-central-1; DeepSeek, Mistral, Gemma in us-east-1)~~ | `src/lib/llm/panel/client.ts`, `src/lib/llm/registry.ts` | — | **Done in daatan#2458:** every member runs on Vertex (three on Vertex MaaS, Gemini on Vertex), so no panel call needs AWS credentials |
| Avatar uploads (S3) | `src/lib/services/storage.ts` | No bucket configured | GCS (S3-compatible XML API with HMAC, or `@google-cloud/storage`). The AWS uploads buckets were empty and are removed (Daatan/platform#76); see below |
| Nova Pro, Sonnet second opinion (via the Oracul) | `src/lib/llm/registry.ts` | Unaffected: it is an HTTPS call to the Oracul | Moves with the Oracul |

**Host scripts:**

| Dependency | Where | Replacement |
|---|---|---|
| Backup and restore verification (`aws s3`) | `scripts/backup-db.sh`, `verify-backup.sh` | **Done for both:** with `DEPLOY_PLATFORM=gcp` they use `gcloud storage` against `GCS_BACKUP_BUCKET` (default the production bucket); without it nothing changes. The bucket keeps each object 14 days and refuses to delete it, so a dump goes to `backups/incoming/` first and is copied into `backups/` only once it is complete; the bucket's 30-day lifecycle rule expires both, in place of the keep-60 prune. `gce-deploy` ships both scripts to the VM |
| Snapshot strip (`aws s3`) | `scripts/strip-snapshot-sources.sh` | **Done:** with `DEPLOY_PLATFORM=gcp` it keeps the archive in `gs://<GCS_BACKUP_BUCKET>/archive/context-snapshot-sources/` with `gcloud storage`; without it nothing changes. `gce-deploy` ships it to the VM. **Before its first run on GCE, sync `archive/` from S3 and compare object counts and sizes:** the archive is the only copy of what the strip removed, and a restore reads only from the platform's own bucket |
| Operator scripts: `restore_secrets.sh` (Secrets Manager), `rollback.sh` (ECR), `rotate-ses-smtp-credentials.sh` (IAM, SES) | `scripts/` | Rewrite or retire alongside the services they touch |
| EC2 instance id from the metadata service | `scripts/check-disk-space.sh`, `check-system-health.sh` | **Done:** the EC2 path with `curl -f`, the host name anywhere else. Both run from timers on the VM (`daatan-disk-check`, `daatan-health-check`) |
| EventBridge → SSM schedules: backup 04/16 UTC, strip 10 UTC, market sync hourly :47 | `terraform/backup_schedule.tf`, `snapshot_strip_schedule.tf`, `market_sync_schedule.tf` (prod only) | **Done:** systemd timers on the VM (`infra/gcp/systemd/`), with an `OnFailure=` Telegram alert. Installed off; turned on by hand in the cutover window |
| EventBridge staging stop, 03 UTC | `terraform/staging_schedule.tf` | systemd timer, done here |
| Prod certificate renewal by DNS-01 (`certbot/dns-route53`) | `docker-compose.prod.yml` | HTTP-01 webroot, as staging already does, or a Cloud DNS plugin after the DNS move |

**CI / GitHub Actions.** These use the AWS OIDC role `AWS_ROLE_ARN`:

| Workflow or action | What it does on AWS |
|---|---|
| `deploy.yml` | ECR push and retag; EC2 lookup; SSM deploy to production until `PROD_PLATFORM=gce` (staging deploys to GCE; production also syncs the GCE VM, see "Which workflow run deploys what") |
| `rollback.yml` | ECR lookup; SSM deploy to production until `PROD_PLATFORM=gce`, then it dispatches `deploy.yml` on the older tag (the staging path refuses to run) |
| `staging-wake` and `staging-stop-timer` actions | EC2 start and stop through SSM; only `rollback.yml`'s refused staging path still names them |
| `ssm-deploy` action | Polls the SSM command |
| `backup.yml` | SSM to prod until `PROD_PLATFORM=gce`; then it checks GCS only and takes no backup (daatan#2466) |
| `watchdog.yml` | SSM disk/system checks on prod until `PROD_PLATFORM=gce` (then the VM's own timers), CloudWatch alarms, backup and strip freshness on S3 (and GCS once `PROD_PLATFORM=gce`, through gha-deploy's list-only grant on the bucket); the staging gate reads the GCE VM since daatan#2463 |
| `cert-expiry.yml` | None since daatan#2463 (the staging gate reads the GCE VM) |
| `oracle-jev-watchdog.yml` | Deleted (Daatan/platform#76). The checks run from retro's `oracle-watchdog.yml` against the GCE VM |
| `cost-report*.yml`, `llm-waste-report.yml` | Cost Explorer and billing; SSM read of the OpenRouter key |
| `model-audit-weekly.yml` | CloudWatch Bedrock metrics; Cost Explorer |

**Account-level resources in `terraform/`:**

- the Route 53 zone (every daatan.com record, including the SES DKIM, MX, SPF and DMARC records) and the prod uptime health check;
- inbound mail: SES receiving, then the `infra/mail-forwarder` Lambda, then S3;
- the SES SMTP IAM users;
- CloudWatch alarms, then SNS, then the `infra/telegram-alerts` Lambda;
- Budgets;
- the S3 uploads and backups buckets;
- the Terraform state bucket and lock tables.

Outbound app mail uses Resend, so it does not depend on AWS. Despite its name,
`src/lib/llm/bedrock-prompts.ts` only reads local prompt templates and makes no AWS call.

**A keyless bridge for AWS calls that must stay a while.** Bedrock, or reading the old S3
backups, can keep working without long-lived keys during the move:

1. Create an AWS IAM role whose trust policy accepts Google-issued OIDC tokens
   (`accounts.google.com`, with `aud` set to the VM service account's unique id).
2. On the VM, write the service account's identity token from the metadata server
   (`/instance/service-accounts/default/identity?audience=…`) to a file on a timer.
3. Mount that file into the container and set `AWS_ROLE_ARN` and `AWS_WEB_IDENTITY_TOKEN_FILE`.
   The AWS SDK's web-identity provider does the rest.

Not wired up in this change.

**Uploads (avatars).** Since daatan#2507 the app uses the `local` storage driver.
- **Where the files go:** `blue-green-deploy.sh` sets `STORAGE_DRIVER=local` (an env bundle may override it). It mounts the named volume `daatan-uploads-<environment>` at `/data/uploads` in the new container and in the rollback container.
- **How they are served:** `/api/uploads/[...path]` serves them.
  - The stored `avatarUrl` is an absolute URL on this site, so surfaces that need one can use it as is. `toAvatarSrc` turns it back into a path for `next/image`, so neither `images.remotePatterns` nor the CSP (`img-src 'self'`) needs another host.
  - Every surface shows the upload: the Prisma client returns `user.image` as `avatarUrl || image` (daatan#2556, `docs/DATABASE.md`).
- **Ownership:** the image creates `/data/uploads` owned by `nodejs`. Docker seeds a new named volume from it, so the first deploy needs no step on the VM.
- **Upload size:** nginx allows 6 MB on `/api/profile/avatar`, above the route's 5 MB limit. The default is 1 MB.
- **Backup:** the volume lives on the VM's boot disk, so the daily disk snapshots cover it (platform `gcp/compute.tf`, 7 kept).
- **Moving to another host:** copy the volume's directory. `docker volume inspect daatan-uploads-production` shows where it is on disk.

Before this, the S3 driver had no bucket name in the container, and every upload failed with `Uploads bucket is not configured`. The AWS uploads buckets never held an object and are removed (Daatan/platform#76).
