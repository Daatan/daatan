# Claude / agent guidance

This file is loaded automatically by Claude Code (and other CLAUDE.md-aware agents) when working in this repo. Keep it terse; it's read on every turn. Cross-repo rules (claim an issue first, PR-only, terraform `-target`, server access over IAP, never SSH) come from the Daatan workspace CLAUDE.md — this file holds only what's specific to daatan.

## What this project is

Daatan — reputation-based news prediction platform. Production at https://daatan.com, staging at https://staging.daatan.com. Stack: Next.js 16 (App Router) + TypeScript + Prisma 7 + PostgreSQL (with pgvector) + NextAuth (Google OAuth, JWT sessions) + Tailwind. Deployed via Docker + GitHub Actions blue-green to Google Compute Engine VMs: production since 2026-12-07 (Daatan/platform#74), staging since 2026-12-04 (the AWS exit, Daatan/platform#71).

Detailed architecture and feature docs: see [`docs/`](./docs/).

## Hard rules

- **Interview before implementing.** Before starting any non-trivial implementation task, invoke the `/interview` skill (default 6 questions). Ask questions one at a time, suggest your preferred answer first. Skip only for tiny changes (typos, config tweaks, single-line fixes). An unattended cloud run (a scheduled task) never interviews: it follows [`docs/CLOUD_RUNS.md`](./docs/CLOUD_RUNS.md), which is also stricter on merging.
- **PR-only workflow.** Never push directly to `main`. Every change — even a typo — goes through a PR, so CI runs. Who merges it is in the workspace `CLAUDE.md` (canonical copy: `workspace-CLAUDE.md` in Daatan/docs), section "Who merges, when, and what gets filed": agents merge most PRs here with `gh pr merge --auto --squash`, and Mark merges the ones that section lists. Never use `git push --force` to main.
- **Bump version on every commit on a non-main branch.** The pre-commit hook enforces this. Bump `package.json`'s `version` field and run `npm install` so the lockfile picks up the change. Follow semver. (`src/lib/version.ts` has no version comment to keep in sync — it reads `NEXT_PUBLIC_APP_VERSION` at runtime, baked from `package.json` at build time.)
- **Production deploys are tag-triggered and explicit.** Never tag a release or push a `v*` tag unless the user asked for it. One tag a day carries the whole batch; before tagging, show the user every PR it carries with one risk line each. CI auto-deploys staging on every PR merge to main; production only on `v*` tags.
- **Migrations run via the dedicated migrations container** in blue-green Phase 5. Don't rely on `docker exec` for `prisma migrate deploy` — the slim runner image lacks the Prisma CLI deps. See `docs/PRISMA_MIGRATE_DEPLOY_DEPS.md`.
- **The pgvector extension must be present** in the postgres image. Production uses `pgvector/pgvector:pg16`. Don't switch to stock `postgres:16-alpine` without re-evaluating the embedding migration.
- **When retro lands a new elicited field, decide explicitly whether it gets a Telegram panel row.** *Decide and record* — not "always add". The article-match panel is a human-readable summary and an unreadable one helps nobody; but the current failure mode is that the question is never asked, so `reader_confidence` (retro#681) and `quantity` (retro#683) both shipped in the Oracul and stayed invisible here for weeks. Retro's own checklist (`retro/CLAUDE.md`) ends by pointing at this rule. If the answer is yes, four places move together: `OracleClaimDetail` in `src/lib/services/oracle.ts` (the type — it was missing both fields too), the read in `src/app/api/news-indexer/context/route.ts` (`s.claims_detail?.[0]?.<field>` for per-claim, `s.<field>` for article-level), `shadowRows` in `notifyNewsArticleMatched` (`src/lib/services/telegram.ts`), and both reader-facing surfaces — `docs/TELEGRAM_NOTIFICATIONS.md` and `/help/rating-numbers`. If the answer is no, say so in the PR that would have added it, with the reason. Render **what is stored**: the Oracul legitimately returns the same figure as `452 / "thousand active US Army personnel"` and `452000 / "active US Army personnel"`, so a renderer that normalises prints a number the article never wrote.
- **Claim an issue before starting work on it.** Several agent sessions work this org's repos concurrently. Before the first exploratory read/edit for a GitHub issue: `gh issue edit <n> --add-assignee @me` and post a short "starting work now" comment. Check existing assignee/comments first. Every session authenticates as the same GitHub account, so the assignee cannot say who claimed an issue or when — the claim comment (stamped with a session name) is the signal; judge it by freshness (see the workspace `CLAUDE.md`).
- **Cloud SDKs only in adapters** (Daatan/platform#107). `@aws-sdk/*`, `@google-cloud/*` and `aws-sdk` may be imported only under a directory named `adapters/` or in a file listed in `cloud-sdk-baseline.txt`. `src/lib/__tests__/cloud-sdk-guard.test.ts` checks every JS/TS file outside tests, `infra/` included, and fails on a new import elsewhere and on a baseline line whose file no longer imports one, so the list only shrinks. New cloud code goes behind a port, the way `StorageDriver` does it.

## Common patterns

- API routes: `withAuth(handler, { roles: ['ADMIN'] })` from `src/lib/api-middleware.ts`
- Service results: `ServiceResult<T> = { ok: true; data; status } | { ok: false; error; status }`
- Prisma singleton: `src/lib/prisma.ts`
- Errors: `handleRouteError(err, msg)` and `apiError(msg, status)`
- Logging: structured pino via `createLogger('module-name')`
- Cache Components is on (`next.config.js`): route segment configs `dynamic` / `revalidate` / `runtime` are build errors, and the root layout sets `export const instant = false` (every route blocks and renders per request, as before). A GET handler or `sitemap`/`robots` that reads no request data would be prerendered at build and frozen — call `await connection()` first (`next/server`). `new Date()` in a server component needs the same, inside `<Suspense>` (see `CurrentYear`).

## Code style

- TypeScript strict; no `as any` / `as unknown as X` in app code, except 4 documented, unavoidable cases (re-audited June 2026): the two NextAuth callback-bridging casts in `src/auth.ts`, the polymorphic `as`-prop spread in `src/components/ui/Button.tsx`, and the non-standard `navigator.standalone` read in `src/components/PwaInstaller.tsx`. Don't add new ones.
- Default to no comments; only add when WHY is non-obvious
- Don't add error handling, fallbacks, or validation for impossible scenarios — trust internal callers
- Tests use vitest. Run `npm test` (no extra flags needed) for the unit suite (happy-dom, `vitest.config.ts`, 300+ test files). The `*.integration.test.ts` files run separately in node against a real Postgres via `npm run test:integration` (`vitest.config.integration.ts`).
- `npm run lint` and `npx tsc --noEmit` must both be clean before any commit. `npm run lint` is the plain ESLint 10 CLI with a flat config (`eslint.config.mjs`); the React Compiler rules from `eslint-plugin-react-hooks` 7 are errors. A `set-state-in-effect` disable needs a `--` reason (browser-only init, timers); prefer `useIsClient`/`useBrowserValue`, a value tagged with the key it was loaded for, or adjusting state during render.

## Where to look

- Schema: [`prisma/schema.prisma`](./prisma/schema.prisma) + [`docs/DATABASE.md`](./docs/DATABASE.md) (table map, probability scales, cross-cutting gotchas)
- Auth flow: [`src/auth.ts`](./src/auth.ts)
- LLM providers: [`src/lib/llm/`](./src/lib/llm/) — **every model, provider leg and param is one entry in [`registry.ts`](./src/lib/llm/registry.ts)** (daatan#2287; call sites spread `forStage('<stage>')` and set no model params). Main chain Gemini (Vertex, then Developer API) → OpenRouter → Ollama (each leg registers only when configured; the Oracul `/llm` leg on Bedrock Nova Pro was dropped 2026-12-13, Daatan/platform#69); OpenRouter also serves the bots (the four AI-panel members all run on Vertex since daatan#2458: three open-weight models on Vertex MaaS, Gemini on Vertex). See [`docs/LLM_ARCHITECTURE.md`](./docs/LLM_ARCHITECTURE.md)
- Scoring systems: [`src/lib/services/scoring-systems.ts`](./src/lib/services/scoring-systems.ts) and [`docs/SCORING_SYSTEMS.md`](./docs/SCORING_SYSTEMS.md)
- Bot system: [`src/lib/services/bots/`](./src/lib/services/bots/) and [`docs/bots.md`](./docs/bots.md), [`docs/BOT_APPROVAL_WORKFLOW.md`](./docs/BOT_APPROVAL_WORKFLOW.md)
- Embeddings + similar-forecasts: [`docs/EMBEDDINGS.md`](./docs/EMBEDDINGS.md)
- Search providers: [Daatan/docs: search-providers.md](https://github.com/Daatan/docs/blob/main/search-providers.md)
- API surface: [`docs/API.md`](./docs/API.md)
- Deployment: [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md) (runtime version overrides don't exist — [`docs/zero-downtime-version-updates.md`](./docs/zero-downtime-version-updates.md) is a retirement notice explaining why)
- Unattended cloud runs: [`docs/CLOUD_RUNS.md`](./docs/CLOUD_RUNS.md)
- Telegram notifications: [`docs/TELEGRAM_NOTIFICATIONS.md`](./docs/TELEGRAM_NOTIFICATIONS.md)
- Analytics (GA4 + consent mode): [`docs/ANALYTICS.md`](./docs/ANALYTICS.md)
- SEO (IndexNow, JSON-LD, metadata): [`docs/SEO.md`](./docs/SEO.md)
- GEO — AI answer engine visibility/citation (ChatGPT, Perplexity, AI Overviews): [`docs/GEO.md`](./docs/GEO.md)

## Infra cheat-sheet

- Production: GCE VM `daatan-prod` (project `daatan`, europe-west3-a, `35.198.68.225`) → `daatan.com` since 2026-12-07 (Daatan/platform#74). Releases go out on `v*` tags (`deploy.yml` job `deploy-production-gce`), which needs the repo variable `PROD_PLATFORM=gce`. Rollback: `rollback.yml` (job `rollback-gce`); the Telegram `/rollback` command is gone (`docs/ROLLBACK.md`). There is no AWS rollback: the old EC2 box was destroyed (Daatan/platform#76) and its workflow paths are gone (#2564).
- Staging: GCE VM `daatan-staging` (europe-west3-a); every merge deploys there (`deploy.yml` → `.github/actions/gce-deploy`). **Normally off** (#2089, stops 03:00 UTC): connection errors mean it is off, not an outage. Turn it on with `gh workflow run staging-up.yml -R Daatan/daatan` (3 h; `-f hours=N` for 1–12). `staging.daatan.com` and `next.daatan.com` point at the VM; the old AWS box (`i-0406d237ca5d92cdf`) is destroyed (Daatan/platform#76). Runbook: `docs/GCP_MIGRATION.md`.
- Server access: the GCE VMs over IAP + OS Login, `gcloud compute ssh <daatan-prod|daatan-staging> --project daatan --zone europe-west3-a --tunnel-through-iap` (no SSM there). The `ssm-exec` skill has no target left.
- Secrets: Google Secret Manager `daatan-env-prod` / `daatan-env-staging` (project `daatan`), written to `.env` by `scripts/fetch-secrets.sh`; change one there and redeploy (`docs/SECRETS.md`). Container logs: Google Cloud Logging (`gcplogs`); CloudWatch `/daatan/prod/containers` stopped at the cutover.
- Use `docker compose` (v2 plugin, no hyphen) on prod, not `docker-compose`
- Production uses containers `daatan-app`, `daatan-nginx`, `daatan-postgres`, `daatan-certbot`
- Backups: 04:00 and 16:00 UTC daily (RPO ≤ 12h), from systemd timers on `daatan-prod` to GCS `daatan-prod-backups-654644841675`. GitHub `backup.yml` (manual-only) takes none: it checks that the newest backup is under 13 h old (daatan#2466). One by hand on the VM: `sudo systemctl start daatan-backup-dump.service` (a production action). Superseded snapshot pools are archived to the backup bucket and stripped daily at 10:00 UTC by `daatan-snapshot-strip.timer` (daatan#2434, runbook in `docs/DATABASE.md`). Uploaded avatars are copied to `uploads/` there daily by `daatan-uploads-backup.timer` (daatan#2563). Details: `docs/DEPLOYMENT.md` "DB backups"

## Before opening a PR

1. `git fetch origin main && git rebase origin/main` — keep the branch current
2. `npm run lint && npx tsc --noEmit && npm test` — all must pass
3. Bump version (hook will reject the commit otherwise)
4. Update relevant doc(s) in `docs/` if you changed an API surface, schema, or env var
5. Open the PR. Verify `gh pr view --json mergeable` shows `MERGEABLE` before announcing it
