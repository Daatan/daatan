# DAATAN Technical Documentation

> Technical architecture, infrastructure, project structure, and development guide.
> Last updated: September 27, 2026

---

## Table of Contents

1. [Technology Stack](#technology-stack)
2. [Architecture Overview](#architecture-overview)
3. [Project Structure](#project-structure)
4. [Infrastructure](#infrastructure)
5. [CI/CD Pipeline](#cicd-pipeline)
6. [Database](#database)
7. [Authentication](#authentication)
8. [Security](#security)
9. [Monitoring & Operations](#monitoring--operations)
10. [Development Workflow](#development-workflow)

---

## Technology Stack

| Layer | Technology | Version |
|-------|------------|---------|
| Framework | Next.js (App Router, Turbopack, Cache Components) | 16.4.x |
| UI | React | 19.x |
| Language | TypeScript | 5.x |
| Runtime | Node.js | 24.x |
| Styling | Tailwind CSS | 4.3.x |
| Database | PostgreSQL | 16 |
| ORM | Prisma | 7.x |
| Authentication | NextAuth.js (Auth.js v5) | 5.0.0-beta.x |
| Testing | Vitest | 5.x |
| Linting | ESLint (flat config, React Compiler rules) | 10.x |
| Containerization | Docker | Latest |
| Reverse Proxy | Nginx | Alpine |
| SSL | Let's Encrypt (Certbot) | Latest |
| Cloud | Google Cloud (Compute Engine, Artifact Registry, Secret Manager, Cloud Logging) since 2026-12-07; AWS (Route 53 DNS, S3, ECR) | - |
| IaC | Terraform | 1.x |
| CI/CD | GitHub Actions | - |
| AI Integration | Gemini `gemini-2.5-flash` via Vertex AI (primary; Developer-API key leg for self-host) → Oracul `/llm` (AWS Bedrock / Amazon Nova) → OpenRouter → Ollama; every model, leg and param is one entry in `src/lib/llm/registry.ts` (#2287). OpenRouter also serves the bots; the four AI-panel members all run on Vertex: three open-weight models on Vertex MaaS, Gemini on Vertex (daatan#2458) | - |
| Forecast Oracul | TruthMachine Oracul API (`oracle.daatan.com`) — calibrated multi-source probability estimates | 1.x (app accepts API major `1` only — `EXPECTED_API_MAJOR_VERSIONS` in `src/lib/services/oracle.ts`) |
| Prompts | In-code registry `PROMPTS` in `src/lib/llm/bedrock-prompts.ts`, mirrored in `prompts/*.txt` and pinned by `prompts/prompt_versions.lock.json` (#1658) | - |
| Email | Resend | - |
| Push Notifications | web-push (VAPID) | - |
| Notifications | Telegram | - |
| i18n | next-intl | 4.x |
| Image Processing | Sharp | - |

**LLM prompts** are served from git: `PROMPTS` in `src/lib/llm/bedrock-prompts.ts` is the source of truth (no runtime fetch, no cache), `prompts/*.txt` is the human-editable mirror kept byte-identical by a test, and `prompts/prompt_versions.lock.json` pins prose + response schema together (#1658). AWS Bedrock Prompt Management is no longer used — its Terraform was removed in #1674. See [docs/LLM_ARCHITECTURE.md](./docs/LLM_ARCHITECTURE.md).

---

## Architecture Overview

### High-Level Architecture

Production and staging run on **two independent boxes**, both GCE VMs in `europe-west3-a` (Google Cloud, Frankfurt): **production `daatan-prod` since 2026-12-07** (Daatan/platform#74) and **staging `daatan-staging` since 2026-12-04** (Daatan/platform#71). Until the cutover production was the EC2 instance `i-04ea44d4243d35624` in `eu-central-1`, now stopped and kept for rollback. Each box is a self-contained Docker Compose stack (nginx + Next.js app + Postgres + certbot). See [INFRASTRUCTURE_SPLIT.md](./INFRASTRUCTURE_SPLIT.md).

> **Production and staging on Google Cloud:** images from Artifact Registry, `.env` from Google Secret Manager, access over IAP + OS Login instead of SSM, container logs in Cloud Logging, scheduled host jobs as systemd timers on the VM (staging also self-stops nightly at 03:00 UTC). All of it is in [docs/GCP_MIGRATION.md](./docs/GCP_MIGRATION.md). Where this file still describes either environment as EC2/SSM/ECR/EventBridge, GCP_MIGRATION.md is current.

```
┌─────────────────────────────────────────────────────────────────┐
│                            Internet                             │
└───────────────────────────┬─────────────────────────────────────┘
                            ▼
┌─────────────────────────────────────────────────────────────────┐
│                       AWS Route 53 (DNS)                        │
│  daatan.com          (A)  → 35.198.68.225  (GCE prod VM)        │
│  api.daatan.com      (A)  → 35.198.68.225  (GCE prod VM)        │
│  staging.daatan.com  (A)  → 34.89.144.157  (GCE staging VM)     │
└───────────────┬───────────────────────────────┬─────────────────┘
                ▼                               ▼
┌─────────────────────────────────┐ ┌─────────────────────────────────┐
│  GCE VM daatan-prod (prod)      │ │ GCE VM daatan-staging (staging)  │
│  e2-medium · europe-west3-a     │ │ e2-small · europe-west3-a        │
│  ┌───────────────────────────┐  │ │  ┌───────────────────────────┐   │
│  │  daatan-nginx (80/443)    │  │ │  │  daatan-nginx (80/443)    │   │
│  │           │               │  │ │  │           │               │   │
│  │           ▼               │  │ │  │           ▼               │   │
│  │  daatan-app :3000         │  │ │  │  daatan-app-staging :3000 │   │
│  │           │               │  │ │  │  daatan-app-next :3000 (1)│   │
│  │           ▼               │  │ │  │           │               │   │
│  │  daatan-postgres          │  │ │  │           ▼               │   │
│  │  (DB: daatan)             │  │ │  │  daatan-postgres-staging  │   │
│  │                           │  │ │  │  (DB: daatan_staging)     │   │
│  │  daatan-certbot           │  │ │  │  daatan-certbot           │   │
│  └───────────────────────────┘  │ │  └───────────────────────────┘   │
└────────────────┬────────────────┘ └────────────────┬────────────────┘
                 ▼                                   ▼
      gs://daatan-prod-backups-...     s3://daatan-db-backups-staging-...
      s3://daatan-uploads-prod-...     s3://daatan-uploads-staging-...

                 ▼ (HTTPS, x-api-key)
      ┌──────────────────────────────────────┐
      │  oracle.daatan.com                   │
      │  (FastAPI — retro repo, GCE VM)      │
      │  calibrated probability estimates    │
      └──────────────────────────────────────┘
```

(1) `daatan-app-next` serves the NEXT testbed (`next.daatan.com`, shares the staging DB; no workflow deploys it any more — see [docs/NEXT_ENVIRONMENT.md](./docs/NEXT_ENVIRONMENT.md)). The staging box is normally off (#2089): `deploy.yml` wakes it for each merge and it stops 20 minutes after the last deploy, `staging-up.yml` turns it on for manual use, and scheduled workflows no longer target it (#1952).

### Request Flow

1. User requests `https://daatan.com` (or `https://staging.daatan.com`).
2. Route 53 resolves to the corresponding GCE VM's static address.
3. Nginx on that instance terminates TLS (Let's Encrypt) and routes to the app container.
4. Next.js processes the request; Prisma talks to the local Postgres container.
5. When a route needs a calibrated probability (e.g. `POST /api/forecasts/[id]/context`), the app calls `${ORACLE_URL}/forecast` with the shared `x-api-key`, and falls back to the LLM chain on any failure or `placeholder` response.
6. Response flows back through the chain.

### Docker Containers

| Container | Image | Port | Purpose |
|-----------|-------|------|---------|
| `daatan-nginx` | `nginx:alpine` | 80, 443 | Reverse proxy, SSL termination |
| `daatan-app` | `daatan-app:<tag>` (prod host) | 3000 (internal) | Production Next.js app |
| `daatan-app-new` / `daatan-app-staging-new` | same image as the target | 3000 (internal) | Blue/green candidate, only while `scripts/blue-green-deploy.sh` runs |
| `daatan-app-staging` | `daatan-app:staging-*` (staging host) | 3000 (internal) | Staging Next.js app |
| `daatan-app-next` | `daatan-app:next-latest` (staging host) | 3000 (internal) | NEXT testbed (`next.daatan.com`), staging DB |
| `daatan-postgres` | `pgvector/pgvector:pg16` (prod host) | 5432 (internal) | Production PostgreSQL (DB: `daatan`) |
| `daatan-postgres-staging` | `pgvector/pgvector:pg16` (staging host) | 5432 (internal) | Staging PostgreSQL (DB: `daatan_staging`) |
| `daatan-certbot` | `certbot/dns-route53` (prod) / `certbot/certbot` (staging) | - | SSL certificate renewal |

### Volumes

| Volume | Mount Point | Purpose |
|--------|-------------|---------|
| `app_postgres_data` | /var/lib/postgresql/data | Production DB persistence (named volume, Docker-prefixed) |
| `app_postgres_staging_data` | /var/lib/postgresql/data | Staging DB persistence |
| `./certbot/conf` | /etc/letsencrypt | SSL certificates |
| `./certbot/www` | /var/www/certbot | ACME challenge files |

> **Note:** Docker prefixes named volumes with the compose project name (`app_`) because compose runs from `/home/ubuntu/app/`. Data survives container restarts but NOT `docker compose down -v`.

---

## Project Structure

### Directory Overview

```
daatan/
├── .github/                    # GitHub configuration
│   ├── dependabot.yml          # Weekly npm / docker / github-actions version updates (#1967)
│   └── workflows/              # CI/CD pipelines + scheduled jobs (see CI/CD Pipeline below)
│       └── deploy.yml          # Main CI + deployment workflow
├── .husky/                     # Git hooks
│   ├── pre-commit              # check-version-bump.sh + lint-staged (ESLint --fix)
│   └── pre-push                # typecheck + scripts/run-related-tests.sh (excluding integration)
├── android/                    # Android (TWA) app
├── certbot/                    # SSL certificate storage (on the servers)
│   ├── conf/                   # Let's Encrypt certificates
│   └── www/                    # ACME challenge files
├── infra/nginx/                # nginx configs (see Configuration Files)
├── messages/                   # next-intl locale files
├── prisma/                     # Database schema
│   ├── schema.prisma           # Prisma ORM schema
│   └── migrations/             # Migrations (applied by the migrations container)
├── prompts/                    # Human-editable mirror of every LLM prompt + version lock
├── public/                     # Static assets
├── scripts/                    # Operational scripts
├── src/                        # Application source code
├── terraform/                  # Infrastructure as Code
├── tests/                      # Playwright E2E (e2e/, e2e-selfhost/) + self-host checks
└── __tests__/                  # Test files
```

### Source Code (`src/`)

```
src/
├── app/                        # Next.js App Router
│   ├── api/                    # API routes (full list: docs/API.md)
│   │   ├── account/            # forget-history — "Forget History" anonymize/detach (#1701)
│   │   ├── admin/              # Admin-only endpoints (role: ADMIN)
│   │   │   └── bots/           # Bot CRUD + run trigger
│   │   │       └── [id]/       # Per-bot: PATCH, DELETE, run, logs
│   │   ├── auth/               # NextAuth.js endpoints
│   │   ├── bots/               # Public bot runner endpoint (cron)
│   │   │   └── run/            # POST — triggered by GitHub Actions
│   │   ├── comments/           # Comment CRUD + reactions
│   │   ├── commitments/        # User commitment listing
│   │   ├── forecasts/          # Forecast CRUD (new system)
│   │   ├── health/             # Health check endpoint (version, commit, db, memory)
│   │   ├── ibi/                # IBI tool endpoints (fetch-url, llm, search)
│   │   ├── meta/               # timings — 30-day average context-update stage timings
│   │   ├── news-anchors/       # News anchor management
│   │   ├── news-indexer/       # news-indexer integration (active-forecasts, context push)
│   │   ├── notifications/      # Notification endpoints
│   │   ├── profile/            # User profile update
│   │   │   └── avatar/         # Avatar upload → S3
│   │   ├── push/               # Browser push subscription management
│   │   ├── ai/                 # AI-powered endpoints
│   │   ├── cron/               # Cron job endpoints hit by scheduled workflows
│   │   ├── tags/               # Tag management
│   │   ├── telegram/           # Telegram rollback webhook
│   │   ├── leaderboard/        # Leaderboard endpoint (+ sources/)
│   │   ├── top-reputation/     # Top reputation endpoint (legacy)
│   │   ├── uploads/            # Serves uploads from local disk (STORAGE_DRIVER=local)
│   │   ├── user/               # User preferences
│   │   └── well-known/         # assetlinks (Android TWA)
│   ├── admin/                  # Admin UI pages (role: ADMIN)
│   │   └── bots/               # Bot management dashboard (BotsTable.tsx)
│   ├── auth/                   # Auth pages
│   │   ├── signin/             # Sign in page
│   │   │   ├── page.tsx        # Server Component wrapper
│   │   │   └── SignInClient.tsx # Client Component with UI
│   │   └── error/              # Auth error page
│   │       ├── page.tsx        # Server Component wrapper
│   │       └── AuthErrorClient.tsx # Client Component with UI
│   ├── [locale]/               # Localized (he/ru/eo) routes
│   ├── authors/                # Pundit/author pages
│   ├── create/                 # Forecast creation
│   ├── help/                   # Help pages (rating-numbers)
│   ├── home/                   # Landing page at /home (/home-v5 until #2222, now a 301); served at / in place (rewrite) to first-time visitors (#1840)
│   ├── leaderboard/            # User rankings (+ ai/, sources/, versus/)
│   ├── notifications/          # User notifications
│   ├── forecasts/              # Forecast views
│   ├── oracle-v2/              # Chrome-free Oracul 2.0 playground (admin)
│   ├── profile/                # User profile
│   ├── retroanalysis/          # Retroanalysis case studies
│   ├── settings/               # User settings
│   ├── sources/                # Per-source pages (sources/[name])
│   ├── who-foresaw/            # "Who foresaw it?" retro event pages + retro-only source board (SaaS only, docs/RETRO_SIMULATIONS.md)
│   ├── globals.css             # Global styles
│   ├── layout.tsx              # Root layout
│   └── page.tsx                # Homepage
├── components/                 # React components
│   ├── comments/               # Comment thread components
│   ├── forecasts/              # Forecast-related components
│   │   └── Speedometer.tsx     # SVG probability gauge (∩-shape, green/red arcs, 3 marks: market/user/AI)
│   ├── profile/                # Profile edit form
│   ├── MainContent.tsx         # Client wrapper for <main>; removes sidebar offset on /auth/* routes
│   ├── Sidebar.tsx             # Navigation sidebar (hidden on /auth/* routes)
│   └── SessionWrapper.tsx      # Auth session provider
├── lib/                        # Shared utilities
│   ├── llm/                    # LLM integration
│   │   ├── providers/          # Provider implementations
│   │   │   ├── vertex.ts       # Gemini via Vertex AI (primary, #1472)
│   │   │   ├── gemini.ts       # Gemini Developer API (key-based; self-host)
│   │   │   ├── oracle.ts       # Oracul /llm — Bedrock / Amazon Nova fallback
│   │   │   ├── ollama.ts       # Ollama (self-hosted fallback)
│   │   │   └── openrouter.ts   # OpenRouter (fallback + bots)
│   │   ├── registry.ts         # Model registry: every model, chain leg, stage param and panel member (#2287)
│   │   ├── bedrock-prompts.ts  # In-code prompt registry (PROMPTS); name is historical (#1658)
│   │   ├── service.ts          # ResilientLLMService (ordered provider chain)
│   │   ├── types.ts            # LLMProvider, LLMRequest, LLMResponse
│   │   └── index.ts            # Exports llmService, createBotLLMService
│   ├── services/               # Business logic services
│   ├── utils/                  # Utility functions
│   ├── validations/            # Zod schemas
│   │                           # (NextAuth config lives at src/auth.ts, not src/lib/)
│   ├── prisma.ts               # Prisma client singleton
│   └── logger.ts               # Pino structured logging
├── types/                      # TypeScript definitions
│   └── next-auth.d.ts          # NextAuth type extensions
├── auth.ts / auth.config.ts    # Auth.js v5 (Node config / Edge-safe base config)
├── env.ts                      # Validated env schema
└── proxy.ts                    # Next 16 proxy (formerly middleware.ts): locale, auth gate, first-visit /home rewrite, noindex headers
```

### Scripts Directory

| Script | Purpose | Usage |
|--------|---------|-------|
| `blue-green-deploy.sh` | Zero-downtime deployment | `./scripts/blue-green-deploy.sh [production\|staging]` |
| `rollback.sh` | Quick rollback to previous commit | `./scripts/rollback.sh [production\|staging]` |
| `verify-health.sh` | HTTP health check (CI-safe) | `./scripts/verify-health.sh <url>` |
| `verify-logs.sh` | Docker log inspection (server-only) | `./scripts/verify-logs.sh <staging\|production>` |
| `verify-deploy.sh` | Wrapper: health check + log inspection | `./scripts/verify-deploy.sh <url> [environment]` |
| `verify-local.sh` | Comprehensive local verification | `./scripts/verify-local.sh` |
| `verify-nginx-config.sh` | Validate nginx configuration | `./scripts/verify-nginx-config.sh` |
| `release.sh` | Interactive version tagging | `./scripts/release.sh` |
| `status.sh` | Full health/version check | `./scripts/status.sh` |
| `check.sh` | Quick up/down check | `./scripts/check.sh` |

### Terraform Structure

```
terraform/
├── main.tf                     # Provider configuration
├── ec2.tf                      # EC2 instances (production + staging) + user data
├── vpc.tf                      # VPC, subnets, routing
├── security_groups.tf          # Firewall rules
├── route53.tf                  # DNS records
├── s3.tf                       # Backup + upload buckets, EC2 role/profile
├── state.tf                    # S3 backend + DynamoDB state locking config
├── iam_ssm.tf                  # SSM access
├── iam_ecr.tf / ecr.tf         # ECR repository, lifecycle policy, EC2 pull access
├── oidc_github.tf              # GitHub Actions OIDC role (AWS_ROLE_ARN)
├── bedrock_invoke.tf           # Bedrock invoke permission for the EC2 role (AI panel)
├── secrets.tf / secrets_ssm.tf # Secrets Manager env bundles, SSM parameters
├── ses.tf / iam_smtp.tf        # SES domain, mail forwarding, SMTP users
├── monitoring.tf               # CloudWatch alarms, SNS topics, budgets
├── telegram_alerts.tf          # Lambda forwarding infra alerts to Telegram (#1726)
├── staging_schedule.tf         # EventBridge Scheduler daily backstop stop for staging (#2089)
├── backup_schedule.tf          # EventBridge Scheduler → SSM: primary prod DB backup trigger, 04:00/16:00 UTC (#1957)
├── market_sync_schedule.tf     # EventBridge Scheduler → SSM: hourly :47 linked-market price sync (#2325)
├── logging.tf                  # CloudWatch log group for app/nginx/postgres container logs (#1788)
├── variables.tf                # Input variables
├── outputs.tf                  # Output values
├── backend-staging.hcl         # Staging backend config (partial configuration)
├── backend-prod.hcl            # Production backend config (partial configuration)
├── scripts/check-no-replace.sh # Pre-apply guard against instance replacement
├── terraform.tfvars            # Variable values (gitignored)
└── terraform.tfvars.example    # Example variables
```

### Configuration Files

| File | Purpose |
|------|---------|
| `package.json` | Node.js dependencies and scripts |
| `tsconfig.json` | TypeScript configuration |
| `next.config.js` | Next.js configuration |
| `src/app/globals.css` | Tailwind CSS 4 theme (`@theme`: brand colours, fonts) and global styles; `postcss.config.js` loads `@tailwindcss/postcss`. `src/app/tailwind-v3-palette.css` pins the Tailwind 3 default palette (hex) over v4's oklch one |
| `vitest.config.ts` | Vitest test configuration |
| `vitest.config.integration.ts` | Integration tests (`npm run test:integration`, real Postgres on :5433) |
| `playwright.config.ts` / `playwright.selfhost.config.ts` | Playwright E2E (`npm run test:e2e`, `npm run test:e2e:selfhost`) |
| `prisma.config.ts` | Prisma 7 CLI configuration |
| `Dockerfile` | Multi-stage Docker build |
| `docker-compose.yml` | Local development stack |
| `docker-compose.prod.yml` | Production Docker stack |
| `docker-compose.staging.yml` | Staging Docker stack (app-staging + app-next NEXT testbed) |
| `docker-compose.test.yml` | Test Postgres for integration tests |
| `docker-compose.selfhost*.yml` | Self-hosted edition stacks (see `docs/SELF_HOSTING.md`) |
| `infra/nginx/nginx-prod-ssl.conf` | Production nginx with SSL (mounted by `docker-compose.prod.yml`) |
| `infra/nginx/nginx-ssl.conf` | Combined prod+staging SSL config; used by `scripts/verify-nginx-config.sh` and the security-header test |
| `infra/nginx/nginx-staging-ssl.conf` | Staging nginx with SSL |
| `infra/nginx/nginx.conf` | Local development nginx |
| `infra/nginx/nginx-init.conf` | First-run nginx (HTTP-only, for cert issuance) |
| `.env.example` | Environment variable template |

### Documentation

| File | Purpose |
|------|---------|
| `README.md` | Project overview and quick start |
| `DAATAN_CORE.md` | Source of Truth — vision and principles |
| `GLOSSARY.md` | Terminology definitions |
| `FORECASTS_FLOW.md` | Forecast system implementation flow |
| `TECH.md` | Technical architecture (this file) |
| `INFRASTRUCTURE_SPLIT.md` | Pointer: the infrastructure doc moved to Daatan/docs |
| `docs/DEPLOYMENT.md` | Canonical deployment pipeline |
| `docs/ROLLBACK.md` | Rollback procedures |
| `docs/SECRETS.md` | Secrets management guide |
| `SECURITY.md` | Security policy & vulnerability reporting |
| `VERSIONING.md` | Semantic versioning rules |
| `PRODUCT.md` | Product documentation |
| `TESTING.md` | Testing strategy and guidelines |
| `docs/API.md` | HTTP API reference |
| `docs/DATABASE.md` | Table map, probability scales, schema gotchas |
| `docs/LLM_ARCHITECTURE.md` | LLM chain + Oracul integration |

### Testing Structure

```
__tests__/                      # Integration tests
src/
├── app/__tests__/              # API route tests (also colocated __tests__/ next to routes and lib modules)
├── components/__tests__/       # Component tests
└── test/setup.ts               # Vitest setup file
tests/
├── e2e/                        # Playwright E2E (npm run test:e2e)
└── e2e-selfhost/               # Self-host Playwright E2E (npm run test:e2e:selfhost)
```

---

## Infrastructure

> **Production runs on the GCE VM `daatan-prod` since 2026-12-07** (Daatan/platform#74), staging
> on `daatan-staging` since 2026-12-04. The prod EC2 instance below is stopped and kept for
> rollback; the EventBridge backup, strip and market-sync schedules are `DISABLED` in Terraform
> since the cutover; their GCE counterparts are systemd timers on the VM (`infra/gcp/systemd/`,
> [docs/GCP_MIGRATION.md](./docs/GCP_MIGRATION.md)). This AWS section is not yet rewritten
> (daatan#2503).

### AWS Resources

| Resource | Type | Details |
|----------|------|---------|
| EC2 Instance (prod) | t3.medium | Ubuntu 24.04, 4GB RAM |
| EC2 Instance (staging) | t3.small | **Out of service since 2026-12-04** (staging runs on the GCE VM `daatan-staging`, e2-small); kept stopped until the AWS exit deletes it (Daatan/platform#76) |
| Elastic IP | Static | Assigned to EC2 |
| Route 53 | Hosted Zone | daatan.com |
| S3 Bucket | Production DB backups | `daatan-db-backups-272007598366` |
| S3 Bucket | Staging DB backups | `daatan-db-backups-staging-272007598366` |
| S3 Bucket | Avatar/upload storage | `daatan-uploads-prod-272007598366`, `daatan-uploads-staging-272007598366` |
| ECR | Container registry | `daatan-app` repository (app + `-migrations` images) |
| EventBridge Scheduler | Staging backstop stop | Stops the old EC2 staging box at 03:00 UTC every day (`terraform/staging_schedule.tf`, #2089). The GCE VM stops itself at 03:00 UTC (`infra/gcp/vm-bootstrap.sh`) |
| EventBridge Scheduler | Hourly market sync | At :47 every hour, sends SSM `AWS-RunShellScript` to prod, which curls `/api/cron/external-market-sync` with the cron secret from `~/app/.env` (`terraform/market_sync_schedule.tf`, #2325). Reuses the `daatan-backup-scheduler` role |
| Security Group | Firewall | HTTP, HTTPS (port 22 blocked — use SSM for server access) |
| IAM Role | EC2 Profile (prod) | `daatan-ec2-role-prod` — SSM + S3 backup/upload access (prod buckets) + Secrets Manager (`daatan-env-prod`) |
| IAM Role | EC2 Profile (staging) | `daatan-ec2-role-staging` — SSM + S3 backup/upload access (staging buckets) + Secrets Manager (`daatan-env-staging`) |

### Live Deployment

**Production URL:** https://daatan.com
**Staging URL:** https://staging.daatan.com

| Component | Value |
|-----------|-------|
| Region | `europe-west3-a` (Google Cloud, Frankfurt) since 2026-12-07; `eu-central-1` (AWS) before |
| SSL Certificate | Let's Encrypt, auto-renewed by certbot (90-day cycle) |

### Network & DNS

| Component | Provider/Service | Purpose |
|-----------|------------------|---------|
| Domain Registrar | Namecheap | Owns `daatan.com` |
| DNS Management | Route 53 | Hosted zone |
| Nameservers | AWS | 4 NS records delegated from Namecheap |

### Security Group Rules

| Port | Protocol | Source | Purpose |
|------|----------|--------|---------|
| 22 | TCP | Blocked | SSH — not used; access is via AWS SSM only |
| 80 | TCP | 0.0.0.0/0 | HTTP (redirects to HTTPS) |
| 443 | TCP | 0.0.0.0/0 | HTTPS |
| ICMP | - | 0.0.0.0/0 | Ping (debugging) |
### Terraform Resources

```hcl
# Key resources managed by Terraform
aws_instance.production        # Prod EC2 (both instances live in the prod state)
aws_instance.staging           # Staging EC2 — never blanket-apply
aws_eip.production / .staging  # Elastic IPs
data.aws_route53_zone.main     # DNS zone (data source, not managed)
aws_route53_record.*           # DNS records
aws_s3_bucket.backups          # Prod backup bucket
aws_s3_bucket.backups_staging  # Staging backup bucket
aws_s3_bucket.uploads          # Upload bucket (per env)
aws_security_group.ec2         # Firewall rules
aws_iam_role.ec2_role          # EC2 instance profile per env
aws_vpc.main                   # VPC
aws_subnet.public_a            # Public subnet
```

### Terraform Workflow (State Separation)

Terraform state is stored in S3 (`daatan-terraform-state`) and uses DynamoDB for state locking.
**Crucial:** staging and production are completely isolated using "Partial Configuration" — you MUST pass the correct backend config when initialising Terraform.

```bash
cd terraform

# Staging — always name the resource; never a blanket apply
terraform init -reconfigure -backend-config=backend-staging.hcl
terraform plan  -var="environment=staging" -target=<resource>
terraform apply -var="environment=staging" -target=<resource>

# Production — run terraform/scripts/check-no-replace.sh first, see terraform/README.md
terraform init -reconfigure -backend-config=backend-prod.hcl
terraform plan  -var="environment=prod" -target=<resource>
terraform apply -var="environment=prod" -target=<resource>
```

**Note:** both instances have `lifecycle { ignore_changes = [ami, user_data]; prevent_destroy = true }` to prevent accidental recreation. Never run a blanket `apply`: always `-target=<resource>`, and read the whole plan, not just the resource count (e.g. the staging scheduler resources are applied by name — see the header of `terraform/staging_schedule.tf`). `var.environment` defaults to `"prod"`, so omitting `-var` from a staging run writes prod resources from the staging state (`docs/SECRETS.md`, "Adding a secret"). This directory holds the AWS stacks; the Google Cloud side is in Daatan/platform (`gcp/`, state in GCS).

**Before any apply touching `aws_instance.production`/`aws_instance.staging`:** run
`terraform/scripts/check-no-replace.sh`, which fails loudly if the plan would replace
(destroy + recreate) either live instance instead of updating it in place — see
`terraform/README.md` and daatan#1194 for why (`key_name` is immutable and
`terraform/*.tfvars` are gitignored, so a local drift is invisible until apply time).

### Estimated Monthly Costs

EC2/Route53/S3 costs only — excludes LLM/Bedrock spend, which dominates actual AWS billing. See the daily cost report (`.github/workflows/cost-report.yml`) for total spend.

| Service | Cost |
|---------|------|
| EC2 t3.medium (prod) | ~$30 |
| EC2 t3.small (staging) | ~$17 while it ran; stopped since 2026-12-04 (staging is on GCE) |
| Route 53 | ~$0.50 |
| S3 (backups) | ~$0.10 |
| **Total (infra only)** | **~$48/month** |

---

## CI/CD Pipeline

### GitHub Actions Workflows

#### Bot Runner Workflow (`bots.yml`)

Calls `POST /api/bots/run` with the `x-bot-runner-secret` header, which triggers `runDueBots()` to run any active bots that are due. **Its 5-minute schedule is commented out (stopped 2026-08-04) and the workflow is disabled at the Actions API** — it is `workflow_dispatch`-only; see the header of `.github/workflows/bots.yml` for why and how to restart it.

**Required secret:** `BOT_RUNNER_SECRET` — must match the value of the `BOT_RUNNER_SECRET` environment variable in the running app.

See [docs/bots.md](./docs/bots.md) for full bot system documentation.

#### Scheduled Workflows

Most hit an `/api/cron/*` (or admin) endpoint on the app; all also allow manual `workflow_dispatch`. Times are UTC.

| Workflow | Schedule | Purpose |
|----------|----------|---------|
| `watchdog.yml` | every 5 min (GitHub actually runs it a few times a day: median gap 8.5 h, up to 26 h, 2026-11-29..12-06) | HTTP health + version drift, plus SSM disk/CPU/memory checks on the prod EC2 host (skipped once `PROD_PLATFORM=gce`; the VM's `daatan-disk-check` / `daatan-health-check` timers do it, `docs/GCP_MIGRATION.md`). **Secondary** uptime check — the primary is the Route53 health check + `prod-daatan-com-down` alarm (`terraform/monitoring.tf`, #1956) |
| `transition-expired-predictions.yml` | every 15 min (GitHub actually runs it 2–5×/day) | `/api/cron/transition-expired-predictions` |
| `search-health.yml` | hourly (runs ~3×/day in practice; enough for a health check, so it stays on GitHub, #2325) | `/api/cron/search-health` on production (Oracul search-provider credits) |
| `external-market-sync.yml` | manual only | `/api/cron/external-market-sync` — refresh linked Polymarket/Kalshi prices on demand. The hourly trigger on the GCE VM is `daatan-market-sync.timer` (:47; a person turns it on, `docs/GCP_MIGRATION.md`); the AWS-era EventBridge Scheduler → SSM schedule (`terraform/market_sync_schedule.tf`, #2325) is `DISABLED` since the 2026-12-07 cutover; this workflow's cron, which ran ~3×/day, was retired on 2026-11-28 |
| `news-indexer-watchdog.yml` | every 2 h :17 | news-indexer disk + pipeline health via its `/stats` |
| `oracle-jev-watchdog.yml` | hourly :12 (GitHub runs it every 3–7 h) | Telegram alert when the Oracul's Jev calls start failing (#1792) |
| `backfill-embeddings.yml` | 02:23 daily (starts 6–10 h late) | `/api/cron/backfill-embeddings` |
| `backup.yml` | manual (`workflow_dispatch`) | Production on GCE (`PROD_PLATFORM=gce`): checks that the newest backup in GCS is under 13 h old and takes none (the VM's timers do, daatan#2466). On EC2: a manual backup over SSM. See `docs/DEPLOYMENT.md` "DB backups (S3)" |
| `ai-panel.yml` | 04:43 + 16:43 daily | `/api/cron/ai-panel` — multi-model estimate panel |
| `requote.yml` | 05:31 daily (starts 6–11 h late) | `/api/cron/requote` — temporal-model daily requote |
| `topic-suggestions.yml` | 06:03 daily | `/api/admin/topic-suggestions` — forward questions from this week's topics, saved as private drafts in `/admin/approvals` (apply mode on production); a manual dispatch is dry-run by default (#2308, see `docs/RETRO_SIMULATIONS.md`) |
| `pundit-ratings-recalculate.yml` | 06:15 daily | `/api/admin/pundit-ratings/recalculate` |
| `cert-expiry.yml` | 06:17 daily | Served-cert expiry watch |
| `retro-simulations.yml` | 06:41 daily | `/api/admin/retro/candidates` then `/api/admin/retro/simulate` per candidate — the retro generator, apply mode on production; a manual dispatch is dry-run by default (see `docs/RETRO_SIMULATIONS.md`) |
| `heartbeat.yml` | 09:00 daily (starts 6–12 h late) | `/api/cron/heartbeat` — daily "alive" signal |
| `evidence-health.yml` | 10:23 daily | `/api/cron/evidence-health` — evidence-pipeline regression digest |
| `relation-typer.yml` | 11:37 daily | `/api/cron/relation-typer` — types forecast pairs into `question_relations` |
| `cost-report.yml` | 12:00 daily | Daily cost report (Telegram). The only writer of the OpenRouter usage history (Actions cache `or-usage-ledger-*`) that all three cost reports diff against (`scripts/openrouter-usage.py`, #2269) |
| `seo-report.yml` | Mon 06:00 | Weekly SEO report |
| `retry-pool-extractions.yml` | Mon 06:30 | `/api/admin/evidence-pool/retry` — drain stuck pool rows |
| `cost-report-weekly.yml` | Mon 12:00 | Weekly cost report; OpenRouter over the last ~7 days, span stated |
| `llm-waste-report.yml` | Mon 12:30 | Weekly LLM waste report |
| `model-audit-weekly.yml` | Mon 13:07 | Weekly LLM model audit |
| `evidence-second-opinion.yml` | Mon/Thu 09:00 | `/api/cron/evidence-second-opinion` |
| `cost-report-monthly.yml` | 1st of month 12:00 | Monthly cost report; OpenRouter over the last ~30 days, span stated |

The Schedule column is the cron GitHub is asked for, not when the job runs: GitHub starts scheduled runs late. In Nov 2026 the daily jobs measured (heartbeat, requote, backfill-embeddings, evidence-health, relation-typer) began 5–12 h after their cron time, and the `*/15` and hourly crons ran 2–5 times a day. Jobs that need a real clock run as systemd timers on the production VM instead (EventBridge Scheduler → SSM on the AWS box; `backup.yml`, `external-market-sync.yml` above).

Two cron routes have no scheduled caller at all — no workflow, no EventBridge schedule, no crontab on the box: `/api/cron/cleanup` (notification retention) and `/api/cron/oracle-health` (Oracul-down alert).

Since #1952 the scheduled workflows target production only (staging is normally off, #2089); `watchdog.yml` and `cert-expiry.yml` check staging only while its GCE VM is running (daatan#2463).

Manual-only workflows: `rollback.yml`, `staging-up.yml`, `release-selfhost.yml`, `backfill-english-canonical.yml`, `backfill-oracle-sources.yml`, `backfill-tags.yml` (re-push resolved forecasts' topic tags to the Oracul, #1917). `android-release.yml` uploads to a Play testing track on `android-v*` tags, `android/**` pushes to `main` and dispatch, and on the 1st of each month (05:23) builds without uploading (see `android/README.md`); `version.yml`, `terraform-validate.yml` (when `terraform/**` changes) and `docker-build-check.yml` (builds both images without pushing when `Dockerfile`/`.dockerignore` change, #1960) run on pull requests. Dependabot (`.github/dependabot.yml`) opens weekly npm, Docker and GitHub Actions update PRs.

#### Deploy Workflow (`deploy.yml`)

**Triggers:**
- Pull request to `main` → checks only (no image push, no deploy)
- Push to `main` → Deploy to Staging
- Push tag `v*` → Deploy to Production
- Manual dispatch → Either environment

**Pipeline Stages:**
```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│   Build &   │────▶│   Deploy    │────▶│   Verify    │
│    Test     │     │   (IAP)     │     │   (Health)  │
└─────────────┘     └─────────────┘     └─────────────┘
```

**Build Stage** (parallel jobs, Node.js 24):
- `Type check` and `Lint`
- `Unit tests` — on PRs, only tests related to changed files (`scripts/run-related-tests.sh`); on `main` pushes, the full suite sharded 4 ways (`Unit tests (full suite)`)
- `Integration Tests` (`npm run test:integration`) — required (#1985)
- `Build & Test` — the required status check: a gate that fails (never skips) if any test job failed, plus `next build` (PRs only), `npm audit --audit-level=critical` and the env-var parity check
- On `main` pushes (not `v*` tags): `Build & Push App Image` and `Build & Push Migrations Image` to ECR and Artifact Registry, started in parallel with the tests (#1992); AWS access is via the OIDC role in `AWS_ROLE_ARN`
- On `v*` tags the test jobs are skipped — the tagged commit already passed them on `main` (#1990)

**Deploy Stage (Staging)** — the GCE VM since 2026-12-04; details in [docs/GCP_MIGRATION.md](./docs/GCP_MIGRATION.md):
- Authenticate to Google Cloud through Workload Identity as `gha-deploy` (admitted only from `main` and `v*` tags)
- Start or resume the `daatan-staging` VM if it is off (`.github/actions/gce-vm-up`); it stays on until its nightly 03:00 UTC stop
- Over IAP + OS Login (port 22 is open only to IAP), unpack the deploy files and run `infra/gcp/deploy-on-vm.sh` (`.github/actions/gce-deploy`), which pulls the tested images from Artifact Registry **by digest**, reads `.env` from Secret Manager and runs the blue-green deploy
- Verify on the VM itself (the hostnames are pinned to 127.0.0.1 there), so the check does not depend on public DNS

**Deploy Stage (Production):**
- Triggered by a version tag (`v*`); nothing is rebuilt
- `resolve-release` waits for this commit's `main` run to finish `Deploy to Staging`, then `deploy-production-gce` checks Artifact Registry's `X.Y.Z` is the image built from the tagged commit and ships that exact digest to the VM `daatan-prod` over IAP (`PROD_PLATFORM=gce`). On the AWS box `deploy-production` did the same from ECR (#1961)
- Full detail: [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md)

### Required Secrets

GitHub Actions secrets referenced by the workflows. Runtime app secrets (`POSTGRES_PASSWORD`, `NEXTAUTH_SECRET`, `GOOGLE_*`, `OPENROUTER_API_KEY`, `RESEND_API_KEY`, `VAPID_PRIVATE_KEY`, …) are **not** GitHub secrets — they live in the Secrets Manager bundles (see [Secrets Management](#secrets-management) and [docs/SECRETS.md](./docs/SECRETS.md)).

| Secret | Purpose |
|--------|---------|
| `AWS_ROLE_ARN` | OIDC role assumed for ECR, SSM and the report workflows (no static AWS keys); trusts only `main` and the `production` environment, `SendCommand` only to known hosts (#1962) |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | Web Push public key, baked into the image at build time |
| `BOT_RUNNER_SECRET` | Shared secret for `POST /api/bots/run` and other cron endpoints called by workflows |
| `STAGING_URL` | Staging base URL used by scheduled workflows |
| `TELEGRAM_BOT_TOKEN` | Telegram bot token for workflow notifications |
| `TELEGRAM_CHAT_ID` | Telegram channel ID for notifications |
| `TELEGRAM_CLEAN_CHAT_ID` | High-signal (clean) Telegram channel for reports/alerts |
| `GSC_SA_KEY` / `YWM_OAUTH_TOKEN` / `CRUX_API_KEY` | `seo-report.yml` data sources |
| `ANDROID_KEYSTORE_*` / `ANDROID_KEY_PASSWORD` | `android-release.yml` signing |

---

## Database

### Schema Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                         User                                    │
│  - id, email, name, image, isBot                                │
│  - eloRating (headline rating), rs (Reputation Score)           │
└─────────────────────────────────────────────────────────────────┘
         │                    │                    │
         │ creates            │ commits            │ 1:1
         ▼                    ▼                    ▼
┌─────────────────┐  ┌─────────────────┐  ┌──────────────────┐
│   Prediction    │  │   Commitment    │  │   BotConfig      │
│  - claimText    │  │  - cuCommitted  │  │  - personaPrompt │
│  - outcomeType  │  │    (confidence) │  │  - intervalMins  │
│  - status       │  │  - rsSnapshot   │  │  - autoApprove   │
└─────────────────┘  │  - binaryChoice │  └────────┬─────────┘
         │           │  - brierScore   │           │ 1:many
         │ linked to │  - rsChange     │           ▼
         ▼           └─────────────────┘  ┌──────────────────┐
┌─────────────────┐                       │   BotRunLog      │
│   NewsAnchor    │                       │  - action (enum) │
│  - url, title   │                       │  - isDryRun      │
│  - source       │                       │  - generatedText │
│  - publishedAt  │                       │  - error         │
└─────────────────┘                       └──────────────────┘
```

### Key Models

| Model | Purpose | Key Fields |
|-------|---------|------------|
| User | User accounts | eloRating (headline rating), rs, mu/sigma (Glicko), isBot, avatarUrl, slug, username |
| Prediction | Forecast statements | claimText, outcomeType, status, source, externalMarketId |
| PredictionOption | Options for multiple choice | text, predictionId |
| Commitment | Confidence + resolution record | cuCommitted (confidence), probability, rsSnapshot, brierScore, rsChange, eloChange |
| NewsAnchor | News context | url, title, source |
| Comment | Prediction comments | text, authorId, predictionId |
| CommentReaction | Emoji reactions on comments | type, userId, commentId |
| Notification | User notifications | type, message, read, userId |
| NotificationPreference | Per-type notification settings | userId, type, inApp, email, browserPush, telegram |
| PushSubscription | Browser push subscription | userId, endpoint, p256dh, auth |
| ContextSnapshot | Per-forecast context/estimate history | predictionId, summary, sources, externalProbability, oracleSnapshot |
| Tag | Prediction categories | name, slug |
| BotConfig | Autonomous bot configuration | personaPrompt, intervalMinutes, autoApprove, tagFilter, voteBias |
| BotRunLog | Audit log of bot actions | action (CREATED_FORECAST, VOTED, SKIPPED, ERROR), isDryRun, generatedText |
| EvidencePoolArticle | Per-forecast evidence pool rows extracted by the Oracul | url, status, stance, certainty, extractor/oracle provenance |
| ExternalMarket | Linked Polymarket/Kalshi markets (prices in `ExternalMarketPriceSnapshot`) | provider, usageScope, externalId, question |
| QuestionRelation / LatentNode | Oracul 2.0 forecast-graph storage | kind, origin, status |

Full table map (including `AiEstimate*`, `CalibrationRecord`, `OracleCallLog`, `PunditTagRating`, …): [docs/DATABASE.md](./docs/DATABASE.md).

### Database Operations

> **Server commands go over IAP + OS Login** to the GCE VMs (no SSM there). See [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md).

```bash
# Connect to production DB (over IAP)
gcloud compute ssh daatan-prod --project daatan --zone europe-west3-a --tunnel-through-iap \
  --command 'sudo docker exec -i daatan-postgres psql -U daatan -d daatan -c "\dt"'

# Migrations run via the dedicated migrations container (daatan-migrations),
# NOT via `docker exec` on the app container — the slim app image has no
# Prisma CLI / node_modules. See docs/DEPLOYMENT.md ("The dedicated migrations
# container") and docs/PRISMA_MIGRATE_DEPLOY_DEPS.md for the full flow; it
# runs automatically as Phase 5 of the blue-green deploy.

# Check migration status
docker run --rm --network host \
  -e DATABASE_URL=postgresql://daatan:<PASS>@localhost:5432/daatan \
  daatan-migrations:staging-latest npx prisma migrate status

# Backup check before a release. On GCE it only checks GCS (daatan#2466); on EC2 it takes one over SSM
gh workflow run backup.yml -R Daatan/daatan
```

### Prod/Staging DB Separation

Each database runs on its **own box** (prod GCE VM `daatan-prod` since 2026-12-07; staging GCE VM `daatan-staging` since 2026-12-04), in separate containers:

| | Production | Staging |
|---|---|---|
| Container | `daatan-postgres` | `daatan-postgres-staging` |
| Database name | `daatan` | `daatan_staging` |
| Volume | `app_postgres_data` | `app_postgres_staging_data` |
| App container | `daatan-app` | `daatan-app-staging` |
| URL | daatan.com | staging.daatan.com |

The staging and production databases are **fully independent**. They share no data unless explicitly copied.

### Automated Backups

> **On the GCE VM since the 2026-12-07 cutover:** systemd timers `daatan-backup.timer` (04:00
> UTC, backup + restore check) and `daatan-backup-dump.timer` (16:00 UTC, dump only) write to
> `gs://daatan-prod-backups-654644841675`; `backup.yml` only checks their freshness. The S3 and
> EventBridge details below are the AWS era. Current detail: [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md)
> "DB backups (S3)".

- **Schedule:** **04:00 and 16:00 UTC** daily (RPO ≤ 12h)
- **AWS-era trigger** (`DISABLED` since the cutover): EventBridge Scheduler → SSM Run Command (`terraform/backup_schedule.tf`, #1957) runs `scripts/backup-db.sh` then `scripts/verify-backup.sh` from `~/app/scripts` on the prod box (shipped there by `deploy-production`)
- **Manual trigger:** `.github/workflows/backup.yml` (`workflow_dispatch` only; its cron fallback was retired 2026-10-27), which ships the script inline over SSM. With production on GCE (`PROD_PLATFORM=gce`) it takes no backup and only checks GCS (daatan#2466). Both paths take the same box-side `flock`, so a run during a scheduled one is a no-op. Full detail: [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) "DB backups (S3)"
- **Backs up:** prod only (`daatan-postgres` → `daatan`) → `s3://daatan-db-backups-272007598366/backups/`
- **S3 filename format:** `<UTC timestamp>.sql.gz` (e.g. `20260703T172550Z.sql.gz`)
- **Retention:** the script itself trims the `backups/` prefix to the newest 60 objects (30 days at 2/day) after every upload; an S3 lifecycle rule on the same prefix (`terraform/s3.tf`) expires objects after 30 days as a backstop in case the script's trim ever fails
- **Post-backup verification:** `scripts/verify-backup.sh` confirms the dump restores cleanly (restore runs with `ON_ERROR_STOP`, then checks `users` has rows), waits for the result and fails the job on failure (daatan#1808). The restore streams the dump from S3 into a throwaway `daatan-backup-verify` container (same pgvector image, 768 MB cgroup cap, no swap, no network), never touching the live `daatan-postgres`; the cap also bounds the restore's page cache, so it no longer pushes the app into swap (it used to trip `prod-ec2-swap-high`). Takes ~5 min on AWS. On the GCE VM it runs only after the 04:00 backup, with a CPU cap (`VERIFY_CPUS`), a low CPU weight and lz4 TOAST compression; the 16:00 backup there skips it, because a daytime restore starved the site (daatan#2495)
- **Failure alerting:** Telegram message to the clean/prod channel on any step failure (the scheduled path's scripts post it themselves); `watchdog.yml` also alerts when the newest backup is older than 14 h
- **Staging bucket:** `daatan-db-backups-staging-*` and its 14-day lifecycle rule exist in Terraform but nothing currently populates it — staging has no automated DB backup today

---

## Authentication

### NextAuth.js Configuration

Auth.js v5. The config is split so the proxy (`src/proxy.ts`, Next 16's renamed middleware) stays Edge-safe:

- `src/auth.config.ts` — Edge-safe base config: Google provider (registered only when `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` are set), optional generic OIDC provider (self-host, `OIDC_*`), `session: { strategy: 'jwt' }`, shared callbacks. Imported by `src/proxy.ts`.
- `src/auth.ts` — Node-only: `NextAuth({ ...authConfig, adapter: PrismaAdapter(prisma), providers: [...authConfig.providers, Credentials(...)] })` exporting `handlers, auth, signIn, signOut`. The bcrypt-backed email/password Credentials provider (and a Playwright test provider in test runs) live here because they need the DB.

```typescript
// src/auth.ts (abridged)
export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  adapter: PrismaAdapter(prisma) as Adapter,
  providers: [...authConfig.providers, Credentials({ /* email + bcrypt password */ })],
})
```

### Auth Page Architecture

Auth pages use a Server/Client component split:

```
src/app/auth/
├── signin/
│   ├── page.tsx           # Server Component: wraps the client in <Suspense>
│   └── SignInClient.tsx   # Client Component (useSearchParams, hooks)
└── error/
    ├── page.tsx           # Server Component: wraps the client in <Suspense>
    └── AuthErrorClient.tsx # Client Component (useSearchParams)
```

**Why this pattern?**
- `useSearchParams()` requires `'use client'` and a `<Suspense>` boundary; without one it
  de-optimizes the whole route
- The `page.tsx` carries no segment config (`export const dynamic` etc.) — under Cache
  Components that is a build error

Auth pages are rendered without the sidebar: `Sidebar` returns `null` on `/auth/*` routes, and `MainContent` removes the `lg:ml-64 mt-16` offset so auth pages fill the full viewport.

### OAuth Flow

1. User clicks "Sign in with Google"
2. Redirect to Google OAuth consent
3. Google redirects back with auth code
4. NextAuth exchanges code for tokens
5. User created/updated in database
6. JWT session token issued

### Session Management

- **Strategy:** JWT (stateless)
- **Token Location:** HTTP-only cookie
- **Expiration:** Configurable (default: 30 days)

---

## Security

### SSL/TLS

- **Provider:** Let's Encrypt
- **Certificates:** Per-hostname (`daatan.com`, `elections.daatan.com` on prod; `staging.daatan.com`, `next.daatan.com` on staging — see the `ssl_certificate` paths in `infra/nginx/`). On the GCE VMs they renew over HTTP-01 through nginx's `/.well-known/acme-challenge/` (`docker-compose.prod.gcp.yml`); the AWS prod box renewed via DNS-01 (`certbot/dns-route53`, using the EC2 role's Route 53 permissions)
- **Renewal:** Automatic via Certbot (every 12 hours check) — no fixed expiry date to track here, since it auto-renews. `.github/workflows/cert-expiry.yml` watches the served leaf cert daily and alerts Telegram if renewal has actually failed; when TLS breaks, check the *authenticator* (e.g. DNS-01 IAM permissions), not a cached expiry.

To manually renew:
```bash
# Run inside the certbot container, which has the right plugin (webroot on the GCE VMs; dns-route53 on the AWS box)
docker exec daatan-certbot certbot renew
docker compose -f ~/app/docker-compose.prod.yml restart nginx
```

### Security Headers (Nginx)

| Header | Value | Purpose |
|--------|-------|---------|
| `X-Frame-Options` | `SAMEORIGIN` | Prevents clickjacking |
| `X-Content-Type-Options` | `nosniff` | Blocks MIME-type sniffing |
| `X-XSS-Protection` | `1; mode=block` | Legacy XSS filter |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` | Enforces HTTPS |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Controls referrer leakage |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=()` | Disables unused browser APIs |
| `Content-Security-Policy` | See below | Controls allowed resource origins |

### Content-Security-Policy

| Directive | Value | Why |
|-----------|-------|-----|
| `default-src` | `'self'` | Baseline — same-origin only |
| `script-src` | `'self' https://www.googletagmanager.com 'unsafe-inline'` | App bundles + GA + inline GA init |
| `style-src` | `'self' https://fonts.googleapis.com 'unsafe-inline'` | Tailwind + Google Fonts + Next.js inline |
| `font-src` | `'self' https://fonts.gstatic.com` | Google Fonts woff2 files |
| `img-src` | `'self' https://lh3.googleusercontent.com https://www.googletagmanager.com data:` | App images + Google OAuth avatars + GA |
| `connect-src` | `'self' https://geo.lipu.dev https://www.google-analytics.com https://*.google-analytics.com https://www.google.com` | consent region check (see `docs/ANALYTICS.md`), GA event beacons |
| `frame-ancestors` | `'none'` | Blocks embedding |
| `object-src` | `'none'` | Blocks Flash/Java plugins |
| `base-uri` | `'self'` | Prevents `<base>` tag hijacking |
| `form-action` | `'self'` | Forms submit to same origin only |
| `worker-src` | `'self'` | PWA service workers |
| `upgrade-insecure-requests` | — | Upgrade any `http:` subresource to HTTPS |

**Enforcement:** every nginx config (`nginx.conf`, `nginx-ssl.conf`, `nginx-staging-ssl.conf`, `nginx-prod-ssl.conf`) sends the enforcing `Content-Security-Policy` header — there is no `Report-Only` rollout any more, so a missing origin breaks the resource outright.

**Adding a new external resource:**
1. Identify the directive (e.g., `script-src` for JS, `img-src` for images)
2. Add the origin to the CSP in all 4 nginx configs under `infra/nginx/`
3. Update test expectations in `__tests__/config/nginx-security-headers.test.ts`
4. Deploy and verify no violations in browser console

### Network Security

- No direct SSH: shell access to the GCE VMs is over IAP + OS Login (the AWS boxes were SSM-only)
- Database not exposed publicly (internal Docker network)
- All traffic forced to HTTPS
- API routes have cache disabled

### Secrets Management

- Runtime secrets live in Google Secret Manager bundles (`daatan-env-prod`, `daatan-env-staging`, project `daatan`) and are pulled into `~/app/.env` on each deploy by `scripts/fetch-secrets.sh` (the AWS Secrets Manager copies served the EC2 boxes)
- GitHub Secrets are used only for build-time / workflow values (`AWS_ROLE_ARN`, `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, Telegram notifications)
- `.env` is gitignored; no secrets are baked into Docker images
- See [docs/SECRETS.md](./docs/SECRETS.md) for the full list, rotation runbook, and update flow

---

## Monitoring & Operations

### Health Check Endpoints

```bash
# Production
curl https://daatan.com/api/health
# Response: {"status":"ok","version":"<version>","commit":"<short sha>","timestamp":"...","env":"production","db":true,"memory":{...}}
# status is "degraded" (DB down) or "memory-pressure" (RSS > 1600 MB) with HTTP 503

# Staging
curl https://staging.daatan.com/api/health
```

### Container Monitoring

```bash
# Container status
docker ps -a

# Resource usage
docker stats

# Container logs (current container only — blue-green removes the old one)
docker logs daatan-app --tail 100 -f
docker logs daatan-nginx --tail 100 -f
docker logs daatan-postgres --tail 100 -f
```

Logs from earlier deploys are in Google Cloud Logging on the GCE VMs (`gcplogs` driver). CloudWatch Logs, group `/daatan/<prod|staging>/containers` (30-day retention, `terraform/logging.tf`, #1788), holds the AWS era; prod stopped receiving at the 2026-12-07 cutover — see [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) "Logs that survive a deploy".

### Database Health

```bash
# Connection check
docker exec daatan-postgres pg_isready -U daatan -d daatan

# Database size
docker exec daatan-postgres psql -U daatan -d daatan \
  -c "SELECT pg_size_pretty(pg_database_size('daatan'));"
```

### Log Rotation

- **Driver:** json-file
- **Max Size:** 10MB per file
- **Max Files:** 3 per container

---

## Development Workflow

### Local Setup

```bash
git clone https://github.com/Daatan/daatan.git
cd daatan
npm install
cp .env.example .env
# Edit .env with your values
npm run dev
```

### Environment Variables

Typical local `.env` — only `DATABASE_URL`, `NEXTAUTH_URL` and `NEXTAUTH_SECRET` (≥32 chars, not placeholder text) are required by `src/env.ts`; everything else is optional. See `.env.example` for the full template and [docs/SECRETS.md](./docs/SECRETS.md) for what production sets:

```bash
DATABASE_URL=postgresql://user:password@host:5432/database
NEXTAUTH_SECRET=<secure-random-string>
NEXTAUTH_URL=http://localhost:3000
GOOGLE_CLIENT_ID=<google-oauth-client-id>
GOOGLE_CLIENT_SECRET=<google-oauth-client-secret>
POSTGRES_PASSWORD=<secure-password>
GOOGLE_VERTEX_PROJECT_ID=<gcp-project-id>
GOOGLE_VERTEX_CLIENT_EMAIL=<service-account-email>
GOOGLE_VERTEX_PRIVATE_KEY=<service-account-pem>
BOT_RUNNER_SECRET=<shared-secret-for-cron-endpoint>
AWS_REGION=eu-central-1
AWS_PROFILE=daatan
```

### Git Hooks (Husky)

**Pre-Commit:** (fast checks only)
- Version-bump check (`scripts/check-version-bump.sh`)
- `lint-staged` (lints staged `*.{ts,tsx}` files)

**Pre-Push:**
- Type check (`npm run typecheck`)
- Targeted tests (`scripts/run-related-tests.sh origin/main` → `vitest related --run` on changed `.ts`/`.tsx`, excluding integration tests)
- Detect auth-related changes (non-blocking warning)

### Git Workflow

| Branch | Purpose |
|--------|---------|
| `main` | Production-ready code, auto-deploys to staging |
| `feat/*`, `fix/*`, `chore/*` | Feature/fix development branches |

| Trigger | Target |
|---------|--------|
| Push to `main` | Staging (staging.daatan.com) |
| Push tag `v*` | Production (daatan.com) |
| Manual workflow | Either environment |

### Testing

```bash
npm test                        # Run all tests
npm run test:coverage           # Run with coverage
npm test -- path/to/test.ts     # Run specific test
npm run test:integration        # Integration tests (needs test Postgres on :5433, docker-compose.test.yml)
npm run test:e2e                # Playwright E2E
npm run lint                    # Lint
npx tsc --noEmit                # Type check
```

### Local Verification

```bash
./scripts/verify-local.sh       # Comprehensive pre-push check
```

---

## Troubleshooting

| Issue | Solution |
|-------|----------|
| Health check fails | Check logs: `docker logs daatan-app --tail 50` |
| 502 Bad Gateway | Verify app container running: `docker ps` |
| Database connection error | Check postgres: `docker exec daatan-postgres pg_isready` |
| SSL certificate error | Renew: `docker exec daatan-certbot certbot renew` |
| High memory usage | Restart container: `docker compose restart app` |

### Debug Commands

```bash
docker ps -a --filter name=daatan-          # All containers
docker exec daatan-nginx nginx -t           # Check nginx config
docker exec daatan-app env | grep -E "NEXT|DATABASE|GOOGLE"  # Check env vars
df -h                                       # Disk space
free -m                                     # Memory
```

---

## Related Documentation

- [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) — Deployment procedures and operations
- [PRODUCT.md](./PRODUCT.md) — Product documentation
- [GitHub Issues](https://github.com/Daatan/daatan/issues) — Technical debt and roadmap (`P1`/`P2`/`P3`/`icebox` labels)
- [docs/SECRETS.md](./docs/SECRETS.md) — Secrets management guide
