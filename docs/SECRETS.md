# Secret management

One AWS account (`272007598366`, `eu-central-1`), one Secrets Manager, one Parameter
Store — shared by `daatan`, `retro`, `news-indexer` and `elections`. **Isolation comes
from IAM, not from separate stores.** That is the right call: four stores would buy
isolation you already have, and would make the genuinely-shared values worse.

> **Google Cloud (staging since 2026-12-04, production since 2026-12-07).** Both environments
> now run on GCE VMs with no AWS credentials. There the app's SSM read fails and it falls back
> to the env value (`docs/GCP_MIGRATION.md`, "AWS dependencies"), so **an SSM-only change
> reaches neither environment.** Until the app reads per-secret values from Google Secret
> Manager, change `OPENROUTER_API_KEY` and `ORACLE_API_KEY` in the `daatan-env-<env>` bundle in
> Google Secret Manager and redeploy ([Updating a Secret](#updating-a-secret)). The SSM model
> below is how the AWS boxes read them.

## The model

| Kind | Where | Why |
|---|---|---|
| App secrets, rotated independently | **SSM SecureString** `/daatan/<env>/secrets/<NAME>` | free, KMS-encrypted, IAM-scopable per path, rotates without a redeploy |
| Bootstrap secrets (DB password, GitHub token for the clone) | Secrets Manager `daatan-env-<env>`, `daatan-github-token` | needed before the app runs, injected at container start |
| Shared across services | **SSM SecureString** `/daatan/shared/secrets/<NAME>`, one parameter, **referenced** — never copied | one rotation, one place |

## Rotating an app secret

> **AWS boxes only.** On the GCE VMs (staging and production) this does not take effect: see
> the note at the top.

No redeploy. The app caches for 5 minutes (warmed at boot in `src/instrumentation.ts`), and
the AI-panel sweep re-warms the cache before it runs if that TTL has expired.

```bash
# Put the raw value in a file so it never appears in argv, `ps`, or shell history.
umask 077
printf '%s' "$(cat ~/.openrouter-key)" > /dev/shm/v
python3 - <<'PY' > /dev/shm/put.json
import json, pathlib
json.dump({
  "Name": "/daatan/staging/secrets/OPENROUTER_API_KEY",
  "Value": pathlib.Path("/dev/shm/v").read_text().strip(),
  "Type": "SecureString",
  "Overwrite": True,
}, open("/dev/stdout", "w"))
PY
aws ssm put-parameter --region eu-central-1 --cli-input-json file:///dev/shm/put.json
shred -u /dev/shm/v /dev/shm/put.json
```

CloudTrail records the `PutParameter` call but not a `SecureString`'s value.

Verify without printing it:

```bash
aws ssm get-parameter --name /daatan/staging/secrets/OPENROUTER_API_KEY \
  --with-decryption --region eu-central-1 --query 'length(Parameter.Value)'
```

## Why not keep everything in `daatan-env-<env>`

That blob is a single plaintext Secrets Manager value holding **every** credential the app
has, including the database password. So:

- rotating one key is a read-modify-write of all of them — you must materialise the DB
  password to change an API key;
- anything needing one value gets `GetSecretValue` on everything;
- values shared with other services get **copied** into two or three blobs, and a
  rotation that misses a copy fails silently.

On **2026-07-10** all three bit at once: a stale `OPENROUTER_API_KEY` inside the blob made
every AI-panel call return `401 "User not found."`, and the cron reported success while
doing so. See `docs/LASSO.md`.

New app secrets go in SSM. Existing ones migrate out of the blob one at a time; the code
falls back to the env var, so a parameter that does not exist yet changes nothing.

## Adding a secret

Per-env secrets (`/daatan/<env>/secrets/<NAME>`, today only `OPENROUTER_API_KEY`) follow the
steps below. A **shared** secret (`/daatan/shared/secrets/<NAME>`, today only
`ORACLE_API_KEY`) is instead added to `SHARED_SECRET_NAMES` in `src/lib/aws/secrets.ts`, and
its parameter is created by hand with `aws ssm put-parameter` — not by Terraform, since both
envs' states would otherwise try to own it (`terraform/secrets_ssm.tf` already grants both
roles read on `/daatan/shared/secrets/*`).

1. Add the name to `local.app_secret_names` in `terraform/secrets_ssm.tf`.
2. Add it to `AWS_SECRET_NAMES` in `src/lib/aws/secrets.ts`.
3. Apply, **staging first**, targeted — never a blanket apply:
   ```bash
   cd terraform
   terraform init -reconfigure -backend-config=backend-staging.hcl
   terraform plan  -var environment=staging -target='aws_ssm_parameter.app_secrets["NAME"]'
   terraform apply -var environment=staging -target='aws_ssm_parameter.app_secrets["NAME"]'
   ```
   `var.environment` defaults to `"prod"` and no tfvars are committed (`*.tfvars` is
   gitignored; a local `terraform.tfvars`, if present, is auto-loaded and outranks the
   default) — **omitting `-var environment=staging` writes prod resources from the staging
   state file.** Use `init -reconfigure` whenever you switch between the two backends.
4. Set the value with the rotation recipe above. Terraform creates it at `PLACEHOLDER`,
   which the app reads as "not configured" (`ignore_changes = [value]` means an apply will
   never overwrite a live credential).

## Precedence

`getOpenRouterKey()` resolves: **admin setting (DB) → SSM SecureString → env var**.
`getOracleApiKey()` (`src/lib/services/oracleClient.ts`) resolves: **SSM shared parameter →
env var**.

The DB setting stays first so a self-host operator's admin panel works. `env` stays last
for local dev, CI and self-host. An unwarmed or unreachable SSM reads as `''` and falls
through — SSM being down must never take the app down. On the GCE VMs (no AWS credentials)
the SSM read fails every time, so the env var is what resolves there (`docs/GCP_MIGRATION.md`,
"AWS dependencies").

## Who can read what

| Role | Scope |
|---|---|
| `daatan-ec2-role-<env>` | `daatan-env-<env>`, `daatan-github-token`, `/daatan/<env>/secrets/*`, and `/daatan/shared/secrets/*` |
| `truthmachine-ec2-role` (retro) | `daatan/*`, `openclaw/*` — **wildcards, wider than it needs** |
| `news-indexer-ec2-role` | `news-indexer-env`, `daatan-github-token*` |
| `openclaw-ec2-role` | `openclaw/*` |

Staging cannot read prod. That is the boundary that matters and it holds (the shared path is
the one deliberate exception — both envs read the same value there). (Until
2026-07-10 the **prod** role could read `daatan-env-staging` via a hardcoded ARN in
`terraform/iam_ssm.tf`; removed.)

## Known problems, not yet fixed

- **Shared secrets are copied, not referenced** — except `ORACLE_API_KEY` (docs#122
  group 3, fixed): it was "shared between oracle-api.service and the daatan app", but
  daatan's role couldn't read `openclaw/*`, so daatan held a copy that could drift from
  retro's. Now one parameter, `/daatan/shared/secrets/ORACLE_API_KEY`, read by both
  retro (`pipeline/src/tm/duel_report.py`) and daatan (`src/lib/aws/secrets.ts` via
  `getOracleApiKey()`) — see the IAM read grant in `terraform/secrets_ssm.tf`. Still
  copied, not fixed by this pass: `daatan/news-indexer-secret`'s own description says
  to set the same value in `daatan-env-prod`, `daatan-env-staging` *and*
  `news-indexer-env`; and `openclaw/telegram-bot-token-daatan`'s human-facing copy now
  lives at `/daatan/shared/secrets/TELEGRAM_BOT_TOKEN_DAATAN` (docs#122 group 1) but the
  app still reads it as a plain env var baked into the `daatan-env-*`/`news-indexer-env`
  blobs at deploy time — refill those blobs from the new SSM parameters, not from
  Secrets Manager, going forward, or migrate the read path the same way `ORACLE_API_KEY`
  was.
- **`truthmachine-ec2-role` has `daatan/*` and `openclaw/*` wildcards.** It can read
  `openclaw/github-pat` and `openclaw/gcp-service-account-key`, which the Oracul does not
  use. Narrow to the paths it reads. Its role is not managed by Terraform at all.
- **Five `openclaw/*` secrets are duplicated into `us-east-1`** and are free to diverge.
  Pick an authoritative region and delete the rest.
- **`openclaw/*` is a legacy namespace.** The code/docs rename to `daatan` deliberately
  left live secrets alone. Target layout is `/<service>/<env>/<name>`.
- **`daatan` repo has an unused `OPENROUTER_API_KEY` GitHub Actions secret** — referenced
  by no workflow. Delete it; an orphaned credential is a leak surface with no upside.

---

## Env bundle (`daatan-env-<env>`): operations and runbooks

**If sign-in works on staging but not production (or vice versa):** see [TROUBLESHOOTING-AUTH.md](TROUBLESHOOTING-AUTH.md) for step-by-step checks (server `.env`, Google Console redirect URIs, health checks).

### Current Approach

**Source of truth:** the **Google Secret Manager** bundles in project `daatan`, each a full `.env` blob. Production (the GCE VM `daatan-prod` since 2026-12-07) reads `daatan-env-prod`; staging (the GCE VM `daatan-staging` since 2026-12-04) reads `daatan-env-staging` (`scripts/fetch-secrets.sh` with `DEPLOY_PLATFORM=gcp`, `docs/GCP_MIGRATION.md`). A change has to be made there.

**The AWS Secrets Manager `daatan-env-prod` still exists, and is still read:** the `infra/telegram-alerts` Lambda takes `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CLEAN_CHAT_ID` from it (`terraform/telegram_alerts.tf`). So while that Lambda runs, a change to either key goes into both copies. Apart from it, only a deploy to the stopped AWS box (an EC2 rollback) would read the AWS copy again. The AWS `daatan-env-staging` is read by nothing. On the AWS boxes a few secrets were additionally (and preferentially) read at runtime from **SSM SecureStrings** — `/daatan/<env>/secrets/OPENROUTER_API_KEY` and the shared `/daatan/shared/secrets/ORACLE_API_KEY`. The GCE VMs cannot read SSM and use the bundle's value (see [the note at the top](#secret-management)).

On every deploy, `scripts/blue-green-deploy.sh` invokes `scripts/fetch-secrets.sh <env>` which pulls the bundle and writes it to `~/app/.env` on the instance (on the GCE VMs from Google Secret Manager, where a failed read fails the deploy). The container is then (re)started with those vars via `docker-compose.{prod,staging}.yml` and the `ENV_ARGS` list in `blue-green-deploy.sh`. On GCE, `fetch-secrets.sh` reads `daatan-env-prod` only on the box that holds `/etc/daatan/gce-live` (`docs/GCP_MIGRATION.md`, "Production on GCE"). AWS era: the staging EC2 user data (Terraform `ec2.tf`) did the same pull on first boot; the prod user data is bootstrap-only (daatan#2022), and a rebuilt prod EC2 box gets its `.env` via the Daatan/docs `runbooks/prod-restore.md` procedure.

> **Deploy-env → secret name mapping.** Inside `fetch-secrets.sh` the deploy environment string `production` is mapped to the Secrets Manager name `daatan-env-prod` (a single historical alias; Terraform and `restore_secrets.sh` both use `prod`). Staging uses its name verbatim: `staging` → `daatan-env-staging`. If you add a new environment you must register it in the case statement.

#### What We Use

Full, currently-active list. Vars marked "GitHub secret" are **also** needed at image build time (Next.js public vars baked into the bundle) or by the deploy workflow itself; everything else is server-runtime only.

| Variable | Secrets Manager bundle | GitHub secret? | Purpose |
|----------|------------------------|----------------|---------|
| `POSTGRES_PASSWORD` | ✅ | — | Postgres authentication |
| `DATABASE_URL` | ✅ | — | Prisma connection string |
| `NEXTAUTH_SECRET` | ✅ | — | NextAuth.js session encryption |
| `NEXTAUTH_URL` | ✅ | — | Canonical site URL for NextAuth |
| `GOOGLE_CLIENT_ID` | ✅ | — | Google OAuth |
| `GOOGLE_CLIENT_SECRET` | ✅ | — | Google OAuth |
| `GEMINI_API_KEY` | — | — | **Removed from both bundles (#1472).** Gemini Developer API key. Production runs Google through the Vertex rows below; the key remains a *self-host* option only, so nothing supplies it to daatan.com |
| `GOOGLE_VERTEX_PROJECT_ID` | ✅ | — | Primary LLM provider: Gemini via Vertex AI (#1472). GCP project that owns the Vertex quota |
| `GOOGLE_VERTEX_LOCATION` | ✅ | — | Vertex location; omit to default to `global` |
| `GOOGLE_VERTEX_CLIENT_EMAIL` | ✅ | — | Vertex service-account email (needs the `Vertex AI User` role) |
| `GOOGLE_VERTEX_PRIVATE_KEY` | ✅ | — | Vertex service-account private key (PEM; `\n`-escaped newlines are un-escaped at load) |
| `OPENROUTER_API_KEY` | ✅ | — | OpenRouter: the main chain's last-resort leg and bots. No AI-panel member uses it since daatan#2283; the panel still resolves it, for any future OpenRouter member. The panel and main chain resolve it as admin setting (DB) → SSM `/daatan/<env>/secrets/OPENROUTER_API_KEY` → this env var (`getOpenRouterKey()`); bots read only this env var. The GCE VMs cannot read SSM, so there this env var is the key in use |
| `SERPER_API_KEY` | ✅ | — | Serper.dev — read only by the `/api/health/search` credit check; web search itself goes through the Oracul |
| `NIMBLEWAY_API_KEY` | ✅ | — | Nimble web scraping — passed to the container, but no `src/` code reads it |
| `SERPAPI_API_KEY` | ✅ | — | SerpAPI — read only by the `/api/health/search` credit check |
| `ORACLE_URL` | ✅ | — | TruthMachine Oracul base URL (typically `https://oracle.daatan.com`) |
| `ORACLE_API_KEY` | ✅ | — | Shared `x-api-key` for the Oracul. On AWS the SSM SecureString `/daatan/shared/secrets/ORACLE_API_KEY` (#1578) was read first by `getOracleApiKey()`, with this env var as the fallback. The GCE VMs cannot read SSM, so there this env var is the key in use |
| `NEWS_INDEXER_SECRET` | ✅ | — | Inbound: shared secret validating the news-indexer → Daatan freshness push (`x-news-indexer-secret`) |
| `NEWS_INDEXER_URL` | ✅ | — | Outbound: news-indexer base URL (e.g. `https://scrapper.daatan.com`) for the admin **Sources** panel + article matching |
| `NEWS_INDEXER_API_KEY` | ✅ | — | Outbound: `x-api-key` Daatan sends to the news-indexer service |
| `GA_MEASUREMENT_ID_PROD` | ✅ | — | Google Analytics 4 — production |
| `GA_MEASUREMENT_ID_STAGING` | ✅ | — | Google Analytics 4 — staging |
| `TELEGRAM_BOT_TOKEN` | ✅ | ✅ | @DaatanClawBot token |
| `TELEGRAM_CHAT_ID` | ✅ | ✅ | "Daatan Updates" channel ID |
| `TELEGRAM_CLEAN_CHAT_ID` | optional | ✅ | Prod-only high-signal channel for key events/alarms; falls back to `TELEGRAM_CHAT_ID` when unset |
| `BOT_RUNNER_SECRET` | ✅ | ✅ | Shared secret for `POST /api/bots/run` (`x-bot-runner-secret`) **and** every `/api/cron/*` route (`x-cron-secret`) |
| `CRON_SECRET` | — | — | **Not used.** No code reads it — `/api/cron/cleanup` and the other cron routes validate `x-cron-secret` against `BOT_RUNNER_SECRET` |
| `STAGING_URL` | optional | ✅ | Staging base URL — bot/heartbeat workflow target; also read by the Telegram `/status` command (defaults to `https://staging.daatan.com`) |
| `TELEGRAM_WEBHOOK_SECRET` | optional | — | Secret token for the Telegram bot webhook; unset = fail closed. See [TELEGRAM_NOTIFICATIONS.md](TELEGRAM_NOTIFICATIONS.md#the-bots-webhook) |
| `TELEGRAM_ROLLBACK_CHAT_IDS` | optional | — | Comma-separated chat IDs allowed to use `/status` (old name kept) |
| `TELEGRAM_ADMIN_MAP` | optional | — | JSON `{"<telegramUserId>":"<User.id>"}` enrichment for rating-feedback buttons; safe to leave unset |
| `INDEXNOW_KEY` | optional | — | IndexNow (Bing/Yandex) instant indexing; key file must be served at `public/{key}.txt` |
| `GOOGLE_INDEXING_CLIENT_EMAIL` / `GOOGLE_INDEXING_PRIVATE_KEY` | optional | — | Google Indexing API service account; both required, no-op otherwise |
| `BRIGHTDATA_API_KEY`, `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` | optional | — | Passed to the container, but no `src/` code reads them (search providers live in the Oracul) |
| `RESEND_API_KEY` | ✅ | — | Email delivery |
| `EMAIL_FROM` | ✅ | — | Default From: address |
| `VAPID_PRIVATE_KEY` | ✅ | — | Web Push signing key (runtime-only) |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | — | ✅ | Web Push subscription key. **GitHub secret only** — `NEXT_PUBLIC_*` is substituted into the bundle at build, so a copy in the Secrets Manager bundle would be silently ignored at runtime (see the VAPID section below) |
| `AWS_ROLE_ARN` | — | ✅ | OIDC role the workflows assume for ECR, SSM and the reports (`terraform/oidc_github.tf`); trusts only runs on `main` and jobs in the `production` environment (#1962) |

"optional" = wired through `blue-green-deploy.sh` `ENV_ARGS` + compose and optional in `src/env.ts`; whether a given bundle carries it is not recorded here. Non-secret config passed the same way: `AI_PANEL_GROUNDED_TAG`, `TEMPORAL_CLOCK_DISABLED`, `MAX_BOTS` (default 50). `DATABASE_URL`, `NEXTAUTH_URL`, `APP_ENV`, `GA_MEASUREMENT_ID` and (non-prod) `AUTH_TRUST_HOST` are set per environment by `blue-green-deploy.sh` itself, overriding any bundle value.

The three mandatory `GOOGLE_VERTEX_*` vars are **all-or-nothing**: set all three or none. A partial set behaves like an unset one: `vertexEnv()` returns null, so no Vertex leg is registered at all. On daatan.com, which carries no `GEMINI_API_KEY`, the main chain then starts at the Oracul leg, embeddings are skipped, the panel's Gemini member abstains and Gemini-preference bots go straight to OpenRouter. See [LLM_ARCHITECTURE.md](LLM_ARCHITECTURE.md).

If this table drifts from reality, the canonical cross-check is `scripts/blue-green-deploy.sh` (`ENV_ARGS`) and `docker-compose.{prod,staging}.yml`, which are gated by CI via `scripts/check-env-parity.sh`.

#### Location on the server

**File:** `/home/ubuntu/app/.env` (mode `600`).

**Access:** both are GCE VMs (production since 2026-12-07, staging since 2026-12-04), reached over **IAP + OS Login**; there is no SSM on them (`docs/GCP_MIGRATION.md`).

```bash
# Production
gcloud compute ssh daatan-prod --project daatan --zone europe-west3-a --tunnel-through-iap

# Staging (normally off: gh workflow run staging-up.yml -R Daatan/daatan)
gcloud compute ssh daatan-staging --project daatan --zone europe-west3-a --tunnel-through-iap
```

Once inside a session, read it with `sudo` (`sudo grep -E '^NAME=' /home/ubuntu/app/.env`, as in [TROUBLESHOOTING-AUTH.md](TROUBLESHOOTING-AUTH.md)). Do **not** attempt `ssh -i …` — the key files referenced in historical runbooks are no longer active. The stopped AWS prod box was reached with `aws ssm start-session`.

---

### Best Practices (Current)

#### 1. File Permissions

```bash
# Ensure .env is not readable by others
chmod 600 ~/app/.env

# Verify permissions
ls -la ~/app/.env
# Should show: -rw------- (600)
```

#### 2. Never Commit Secrets

```bash
# .gitignore already includes:
.env
.env.local
.env.production
```

#### 3. Rotate Secrets Regularly

**Recommended schedule:**
- `NEXTAUTH_SECRET`: Every 90 days
- `GOOGLE_CLIENT_SECRET`: When compromised or annually
- `POSTGRES_PASSWORD`: Every 180 days
- `GOOGLE_VERTEX_PRIVATE_KEY`: When compromised or annually (mint a new service-account key, then delete the old one in IAM)

**Rotation process:**
1. Generate new secret
2. Update the `daatan-env-<env>` bundle in Google Secret Manager (see "Updating a Secret") — not `~/app/.env`, which the next deploy overwrites
3. Redeploy (a container restart does not pick up bundle changes)
4. Verify services work
5. Update backup/documentation

#### 4. Backup Secrets Securely

**DO:**
- Store encrypted backup in password manager (1Password, Bitwarden)
- Keep offline backup in secure location
- Document secret purpose and rotation date

**DON'T:**
- Email secrets
- Store in Slack/Discord
- Commit to git
- Share via unencrypted channels

---

### Updating a Secret

The canonical flow is: add a new version of the whole `.env` text to the Google Secret Manager bundle → redeploy → `fetch-secrets.sh` rewrites the on-disk `.env` from the latest version, byte for byte. Do **not** edit `~/app/.env` on the instance as the primary source: it will be overwritten on the next deploy.

```bash
# Production shown; staging is daatan-env-staging. Keep the copy off disk and out of argv.
umask 077
gcloud secrets versions access latest --secret=daatan-env-prod --project=daatan \
  --out-file=/dev/shm/daatan-env-prod.env

# Edit /dev/shm/daatan-env-prod.env (the whole blob: every other line must stay as it is)

gcloud secrets versions add daatan-env-prod --project=daatan \
  --data-file=/dev/shm/daatan-env-prod.env
shred -u /dev/shm/daatan-env-prod.env
```

If the key is `TELEGRAM_BOT_TOKEN` or `TELEGRAM_CLEAN_CHAT_ID`, make the same change in the AWS
Secrets Manager `daatan-env-prod` as well: the `infra/telegram-alerts` Lambda still reads that copy
(see "Current Approach" above).

Then redeploy so the container is recreated:

- **Production:** the next `v*` release, or redeploy the live version now by dispatching it on
  its own tag (the same command `docs/ROLLBACK.md` uses; a dispatch is not checked for a downgrade):
  ```bash
  curl -s https://daatan.com/api/health | jq -r .version      # X.Y.Z, the live version
  gh workflow run deploy.yml -R Daatan/daatan --ref vX.Y.Z -f environment=production -f target=gce-active
  ```
- **Staging:** the next merge to `main`, or `gh workflow run deploy-gcp.yml -R Daatan/daatan --ref main`.

**A `docker restart` alone does not apply the new value:** `blue-green-deploy.sh` starts the app with `docker run -e KEY=value …` (no `env_file`), and a restart keeps the container's original environment — running `./scripts/fetch-secrets.sh` first only refreshes `~/app/.env` on disk. Only a redeploy (which recreates the container) picks it up. On the GCE VMs this includes `OPENROUTER_API_KEY` and `ORACLE_API_KEY`: the SSM parameters that rotated live on AWS are not read there (see the note at the top).

For the shared `ORACLE_API_KEY` specifically, every copy must hold the same value: `daatan-env-prod` and `daatan-env-staging` (what daatan reads on GCE), the Oracul's own env (the GCE VM `oracul` reads the Google secret `oracul-env`), and the SSM SecureString `/daatan/shared/secrets/ORACLE_API_KEY`, which retro's `duel_report.py` and daatan on AWS read (#1578).

---

### VAPID Keys (Browser Push Notifications)

VAPID keys authenticate our server when sending Web Push notifications. Two keys are required:

| Key | Where set | Notes |
|-----|-----------|-------|
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | **GitHub Actions secret only** | `NEXT_PUBLIC_*` is substituted into the bundle by `next build`. Setting it in the container's environment does nothing |
| `VAPID_PRIVATE_KEY` | Secrets Manager bundle only | Read from the environment at runtime; never exposed to the client |

There is also a `VAPID_PUBLIC_KEY` GitHub secret. **Nothing reads it** — no workflow, script or
source file references it. It is a leftover from an earlier rotation; the key the build actually
uses is `NEXT_PUBLIC_VAPID_PUBLIC_KEY`. Do not treat `VAPID_PUBLIC_KEY` as authoritative.

> ⚠️ **The two keys reach the app through different channels, so they drift silently.**
> The public key is frozen into the image at **build** time; the private key is read from
> the environment at **run** time. Rotate one without the other and both stay individually
> valid but mutually useless — the server signs with a key no browser ever subscribed
> against, and **every** push send fails VAPID auth (401/403). Nothing else surfaces this.
>
> Two consequences:
> - **A `docker restart` can never change the public key.** Only a rebuild can. Any rotation
>   procedure that ends in "refresh `.env` and restart" will leave push silently broken.
> - **Do not put `NEXT_PUBLIC_VAPID_PUBLIC_KEY` in the Secrets Manager bundle.** A copy there
>   is inert, but it looks authoritative and is the reason the 2026-03-05 rotation broke push
>   for four months without anyone noticing.
>
> The app guards against this: `src/instrumentation.ts` derives the public key from
> `VAPID_PRIVATE_KEY` at boot and logs an error if it does not match the compiled-in public
> key. **If you see that error in the app logs, push is completely broken — do not ignore it.**

**Generating new keys:**
```bash
npx web-push generate-vapid-keys
# Outputs:
# Public Key:  Bxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
# Private Key: xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

**After generating — do all three, in order. Skipping any one of them breaks push:**
1. Update `NEXT_PUBLIC_VAPID_PUBLIC_KEY` in GitHub Actions secrets (Settings → Secrets → `NEXT_PUBLIC_VAPID_PUBLIC_KEY`) so new image builds pick up the new **public** key.
2. Update `VAPID_PRIVATE_KEY` — and **only** the private key — in `daatan-env-prod` and `daatan-env-staging` in Google Secret Manager (see "Updating a Secret" above).
3. **Rebuild and redeploy.** A restart is not sufficient: the public key is compiled into the image, so it only changes when a new image is built.

**Verify the rotation actually landed** (this is the step whose absence let the 2026-03-05
rotation break push undetected). After the deploy, confirm the boot-time keypair check is
silent — any output here means push is broken:

```bash
gcloud compute ssh daatan-prod --project daatan --zone europe-west3-a --tunnel-through-iap \
  --command 'sudo docker logs daatan-app 2>&1 | grep -i "not a matching keypair"'
```

**Key rotation (if push subscriptions break):**
- All existing push subscriptions become invalid after key rotation — users must re-subscribe
- The client re-subscribes automatically on next page load (service worker checks the public key)
- Rotate only when the private key is compromised; otherwise leave keys unchanged

---

### VAPID Key Rotation Runbook

#### When to Rotate VAPID Keys

**Planned rotation:** Annually (as preventative security measure)
**Emergency rotation:** If private key is compromised

#### Grace Period Strategy (Zero Subscription Loss)

> **Not implemented.** This is a plan, not a working procedure: no code reads `VAPID_PRIVATE_KEY_OLD` and `blue-green-deploy.sh` does not pass it to the container, and the Stage 2 service-worker change does not exist. Following it as written behaves like a hard rotation.

VAPID keys are public-private keypairs. Unlike session tokens, rotating them requires clients to re-subscribe — but we can minimize disruption:

1. **Stage 1: Deploy new keys (no impact yet)**
   - Generate new keypair
   - Update `.env` with both old and new private keys (as `VAPID_PRIVATE_KEY_OLD`)
   - Update GitHub secret and deploy without restarting app
   - No client impact yet — app still uses old key to accept subscriptions

2. **Stage 2: Accept both old and new subscriptions (72-hour grace period)**
   - Modify service worker to accept subscriptions for BOTH public keys
   - Update frontend to prompt users to re-enable notifications if they have old subscription
   - Log which subscriptions use which key for monitoring
   - Duration: 72 hours (gives users time to update)

3. **Stage 3: Send push with new key only (after grace period)**
   - After 72 hours, delete `VAPID_PRIVATE_KEY_OLD` from `.env`
   - Restart app to use only new key
   - Delete old subscriptions from database (optional cleanup)
   - Monitor for subscription failures

#### Step-by-Step Runbook

**Prerequisites:**
- Notify team via Slack that VAPID rotation is happening
- Schedule rotation during low-traffic period (e.g., Friday evening UTC)

**Stage 1: Generate and Deploy New Keys (Day 0)**

```bash
# Generate new keypair
npx web-push generate-vapid-keys

# Copy the Public and Private keys from output
# Public Key:  <NEW_PUBLIC>
# Private Key: <NEW_PRIVATE>
```

Update the `daatan-env-prod` bundle in Google Secret Manager (repeat for `daatan-env-staging`), following "Updating a Secret" above:

- set the new `VAPID_PRIVATE_KEY` and keep `VAPID_PRIVATE_KEY_OLD=<OLD_PRIVATE>` for the grace period;
- do NOT add `NEXT_PUBLIC_VAPID_PUBLIC_KEY` there — it is a build-time value and a copy in this
  bundle is inert. It belongs in GitHub Secrets only (see below).

Update GitHub Secrets:
- Go to repo Settings → Secrets and variables → Actions
- Edit `NEXT_PUBLIC_VAPID_PUBLIC_KEY` with `<NEW_PUBLIC>`
- Commit a no-op change to trigger CI/CD (e.g., update ROTATION_DATE in `.env.example`)
- Verify build succeeds but **do not restart containers yet**

**Stage 2: Accept Both Keys (72-hour grace period)**

Update `src/app/layout.tsx` (or wherever service worker registers):
```tsx
// Register service worker to accept both old and new public keys
const register = async () => {
  if ('serviceWorker' in navigator) {
    const registration = await navigator.serviceWorker.register('/sw.js')
    // Check which public key was used for existing subscriptions
    const subscription = await registration.pushManager.getSubscription()
    if (subscription && !subscription.endpoint.includes('<NEW_PUBLIC>')) {
      // Prompt user to re-enable notifications
      console.warn('Old VAPID key detected — re-subscribing')
      await subscription.unsubscribe()
      await registration.pushManager.subscribe({...}) // re-subscribe with new key
    }
  }
}
```

Redeploy (tag `v*` for prod, merge to `main` for staging) so the new image is built with the new public key and the runtime reloads the new private key. There is no restart-only shortcut: `fetch-secrets.sh` + `docker restart` changes neither the compiled-in public key nor the container's `-e` environment.

Verify notifications still work:
- Test push notification from admin panel
- Check server logs for subscription errors
- Monitor Sentry for WebPush failures

Document grace period end date:
- Add to Slack reminder: "VAPID grace period ends on [DATE]"
- Update calendar with Phase 3 date

**Stage 3: Cleanup (After 72 hours)**

Remove the `VAPID_PRIVATE_KEY_OLD` line from both `daatan-env-*` bundles in Google Secret Manager
("Updating a Secret" above), then redeploy.

Redeploy. (**Not** `fetch-secrets.sh` + `docker restart` — that cannot change the compiled-in
`NEXT_PUBLIC_VAPID_PUBLIC_KEY`, and will leave push silently broken.) Verify no WebPush failures:

```bash
gcloud compute ssh daatan-prod --project daatan --zone europe-west3-a --tunnel-through-iap \
  --command 'sudo docker logs daatan-app 2>&1 | grep -iE "webpush|subscription"'
```

Clean up database (optional):
```sql
-- Delete expired subscriptions (older than grace period)
DELETE FROM "push_subscriptions"
WHERE "createdAt" < NOW() - INTERVAL '72 hours'
  AND "endpoint" NOT LIKE '%new_key_endpoint%';
```

Backup new keys:
```bash
# Add to password manager with rotation date
VAPID_PUBLIC_KEY: <NEW_PUBLIC>
VAPID_PRIVATE_KEY: <NEW_PRIVATE>
Rotated: [DATE]
```

Notify team:
- Post in Slack: "✅ VAPID key rotation complete — no user action required"
- Update SECRETS.md last rotation date

#### Monitoring During Grace Period

Check for failed subscriptions:
```bash
docker logs daatan-app | grep -E "PushSubscriptionChangeEvent|failed.*subscription" | tail -20
```

Monitor push notification success rate:
- Check app metrics dashboard for push delivery success %
- Alert if success rate drops below 95%

#### Rollback Procedure (if issues occur)

If push notifications fail during grace period, swap the old and new keys back in the `daatan-env-<env>` bundle in Google Secret Manager (`VAPID_PRIVATE_KEY = <OLD_PRIVATE>`, drop the `_OLD` line) and redeploy (see "Updating a Secret"). Notify the team.

#### Timeline Reference

| Phase | Duration | Action | Impact |
|-------|----------|--------|--------|
| **Stage 1** | 1 hour | Generate keys, deploy to GitHub/server | None — app still uses old key |
| **Stage 2** | 72 hours | Accept both keys, grace period | Users see re-enable prompt, transparent to most |
| **Stage 3** | 1 hour | Delete old key, cleanup | No impact — grace period complete |

#### FAQ

**Q: Why do we need a grace period?**
A: VAPID subscriptions are client-side objects that store the public key used to subscribe. Rotating the key invalidates all existing subscriptions. Without a grace period, users would lose notifications until they manually re-enable. With grace period, the service worker detects stale subscriptions and re-subscribes automatically in the background.

**Q: Will users see a re-enable prompt?**
A: Only if their browser permission state is "default" (not explicitly granted). Most users grant permission once and forget, so they won't see anything. If they see a re-enable prompt, a single click fixes it.

**Q: Can we rotate without disrupting subscriptions?**
A: No — VAPID keys are cryptographically linked to subscription payloads. Once rotated, all old subscriptions are cryptographically invalid. The grace period just minimizes perceived disruption.

**Q: What if we forget to update GitHub Secret?**
A: Nothing fails loudly. `NEXT_PUBLIC_VAPID_PUBLIC_KEY` is optional in `src/env.ts`, so the image builds with the **old** (or an empty) public key and push breaks silently — the boot-time keypair check in `src/instrumentation.ts` is the only signal. Update the secret and rebuild.

**Q: How often should we rotate?**
A: Annually as preventative measure. Emergency rotation only if private key is leaked.

#### Google Client Secret Rotation
**When:** if `invalid_client` errors appear in logs or the Google Cloud Console client integrity is compromised.
1. **Generate new secret** in Google Cloud Console → Credentials → OAuth 2.0 Client IDs → Reset Secret.
2. **Update both bundles** (`daatan-env-prod`, `daatan-env-staging`, in Google Secret Manager) following "Updating a Secret" above.
3. **Redeploy** both environments (a `docker restart` does not pick up the new value — see "Updating a Secret").

---

### Remaining gaps

- Bundle-held values are read from the in-container process environment (set by `docker run -e` at deploy), not directly from Secret Manager at runtime. Rotating them requires a redeploy. On AWS the SSM-held secrets (`OPENROUTER_API_KEY`, `ORACLE_API_KEY` — [the SSM model above](#the-model)) rotated live; the GCE VMs cannot read SSM, so there every secret, these two included, needs a redeploy.
- No automated rotation (e.g. Lambda-driven password rotation for Postgres). Done manually on the schedule above.
- The `production` → `daatan-env-prod` alias inside `fetch-secrets.sh` is load-bearing — if you ever add a new deploy env, extend the `case` statement in that script.

---

### Emergency Procedures

#### If Secrets Are Compromised

**Immediate actions (within 1 hour):**
1. Rotate all affected secrets
2. Review access logs for unauthorized access
3. Check for data exfiltration
4. Notify team

**Follow-up actions (within 24 hours):**
1. Conduct security audit
2. Update all documentation
3. Review and improve security practices
4. Consider moving the affected secrets out of the bundle into per-item SSM parameters ([the SSM model above](#the-model))

#### If Server Is Compromised

**Immediate actions:**
1. Isolate server (security group rules)
2. Rotate ALL secrets
3. Take snapshot for forensics
4. Deploy new clean server
5. Restore from known-good backup

---

### Secrets Checklists

#### Adding a new secret

On AWS, new **app** secrets that should rotate independently went in SSM instead — "Adding a secret" in [the SSM model above](#the-model). The GCE VMs cannot read SSM, so there every value goes in the `daatan-env-*` bundle, as below.

1. Add to `.env.example` with a placeholder value and a short comment.
2. Document it in the "What We Use" table above.
3. Reference it in `docker-compose.prod.yml` + `docker-compose.staging.yml` and in `ENV_ARGS` of `scripts/blue-green-deploy.sh` (the `scripts/check-env-parity.sh` CI step will shout if one is missing).
4. Also add it to `src/env.ts` if the app code needs to read it.
5. Append it to both `daatan-env-prod` and `daatan-env-staging` in Google Secret Manager (see "Updating a Secret").
6. Deploy to staging first, verify in logs, then tag a release for production.

#### Rotating a secret

1. Generate the new value at its source of truth (provider dashboard, `openssl rand -hex 32`, etc.).
2. Update both `daatan-env-prod` and `daatan-env-staging` bundles.
3. Deploy (a `docker restart` alone does not pick up a bundle change). On AWS, SSM-held secrets took `aws ssm put-parameter --overwrite` instead and were live within 5 minutes; the GCE VMs do not read SSM.
4. Verify `/api/health` returns `200`; spot-check the affected feature.
5. Record the rotation date in your password manager.

---

### FAQ

**Q: Why not use GitHub Secrets for everything?**
A: GitHub Secrets are visible to Actions workflows and shouldn't carry runtime API keys. We use them only for values needed by workflows themselves (`AWS_ROLE_ARN`, Telegram notifications, `BOT_RUNNER_SECRET` + `STAGING_URL` for the cron/bot triggers, SEO-report and Android-signing credentials) or baked into the build image (`NEXT_PUBLIC_VAPID_PUBLIC_KEY`). See the Required Secrets list in [DEPLOYMENT.md](DEPLOYMENT.md).

**Q: How do I add a new secret?**
A: See the checklist above — short version: `.env.example` + compose + blue-green + `src/env.ts` + both `daatan-env-*` bundles in Google Secret Manager, then deploy.

**Q: What if I accidentally commit a secret?**
A:
1. Rotate it immediately.
2. Remove from git history (`git filter-repo` or BFG Repo-Cleaner). Coordinate with the team — force-push is required.
3. Update both `daatan-env-*` bundles (Google Secret Manager) with the new value.
4. Redeploy.
5. Notify the team.

---

### Resources

- [AWS Secrets Manager Pricing](https://aws.amazon.com/secrets-manager/pricing/)
- [OWASP Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)
- [12-Factor App: Config](https://12factor.net/config)
- [HashiCorp Vault](https://www.vaultproject.io/)

---

Last updated: December 8, 2026
