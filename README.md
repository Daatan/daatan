# DAaTAn

**Reputation-based news prediction platform**

> "Prove you were right — without shouting into the void."

[![Live](https://img.shields.io/badge/Production-daatan.com-green)](https://daatan.com)
[![Staging](https://img.shields.io/badge/Staging-staging.daatan.com-yellow)](https://staging.daatan.com)
[![Version](https://img.shields.io/github/package-json/v/Daatan/daatan?color=blue)](https://github.com/Daatan/daatan/releases)
[![Next.js](https://img.shields.io/badge/Next.js-16-black)](https://nextjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-blue)](https://www.typescriptlang.org/)

---

## What Is DAaTAn?

DAaTAn is a reputation-based product that enables testing understanding and forecasts on news, politics, and current affairs — **without money**, with long-term accuracy measurement.

**The product doesn't measure profit — it measures understanding.**

---

## Environments

| Environment | URL | Branch | Deploy Trigger |
|-------------|-----|--------|----------------|
| **Production** | https://daatan.com | `main` | Push tag `v*` |
| **Staging** | https://staging.daatan.com | `main` | Push to `main` |

---

## What DAaTAn Is NOT

- ❌ Not a gambling platform
- ❌ Not a trading arena
- ❌ Not a real-money product
- ❌ Not a consequence-free game

---

## Tech Stack

| Layer | Technology |
| ----- | ---------- |
| Framework | Next.js 16 (React 19) |
| Language | TypeScript 5 |
| Styling | Tailwind CSS |
| Database | PostgreSQL 16 + Prisma 7.x |
| Auth | Auth.js v5 / NextAuth (Google OAuth + email/password; OIDC for self-host) |
| Hosting | Google Compute Engine VMs (`europe-west3-a`): production since 2026-12-07, staging since 2026-12-04; AWS EC2 (eu-central-1) before |
| Storage | Avatars on a local Docker volume on the VM (`STORAGE_DRIVER=local`, #2555; the driver can also be `s3` or `minio`) |
| LLM | Gemini via Vertex AI (primary) → OpenRouter → Ollama; OpenRouter also serves the bots. The four AI-panel members all run on Vertex: three open-weight models on Vertex MaaS, Gemini on Vertex (daatan#2458) |
| Forecast Oracul | TruthMachine Oracul API (`oracle.daatan.com`) — calibrated multi-source probability estimates |
| Prompts | In git: `src/lib/llm/bedrock-prompts.ts` + `prompts/*.txt`, pinned by `prompts/prompt_versions.lock.json` |
| Container | Docker + Nginx |
| CI/CD | GitHub Actions |
| SSL | Let's Encrypt |

---

## Quick Start

```bash
# Install dependencies (postinstall runs `prisma generate`)
npm install

# Configure env — only DATABASE_URL, NEXTAUTH_URL and NEXTAUTH_SECRET are required
cp .env.example .env

# Run development server
npm run dev

# Open http://localhost:3000
```

---

## Scripts

### Development
```bash
npm run dev        # Start dev server
npm run build      # Build for production
npm run analyze    # Build with @next/bundle-analyzer reports (.next/analyze/*.html)
npm run lint       # Run linter
npm run typecheck  # Type check
npm test           # Run unit tests
npm run test:related      # Tests related to changed files
npm run test:coverage     # Unit tests with coverage
npm run test:integration  # Integration tests (test Postgres on :5433 — docker-compose.test.yml)
npm run test:e2e          # Playwright E2E
```

### Operations
```bash
./scripts/check.sh    # Quick health check (up/down)
./scripts/status.sh   # Full status (health, version, latency)
./scripts/release.sh  # Create version tag and release
```

### Deployment
```bash
# Deploy to staging: merge a PR into main (never push to main directly)
gh pr merge <n> --squash

# Deploy to production (create version tag)
./scripts/release.sh
# Or manually:
git tag v1.1.1
git push origin v1.1.1
```

## Development Workflow

1. **Local dev:** `npm run dev`.
2. **Commit:** a husky pre-commit hook runs `scripts/check-version-bump.sh` and `lint-staged` (ESLint `--fix` on staged TS/TSX).
3. **Push:** a husky pre-push hook runs `npm run typecheck` and `scripts/run-related-tests.sh origin/main` (`vitest related` on changed files; integration tests excluded).
4. **Deploy staging:** merge the PR into `main` (CI deploys staging; never push to `main` directly).
5. **Deploy production:** run `./scripts/release.sh` to tag `vX.Y.Z` and create a GitHub release.

---

## Documentation

| Document | Purpose |
| -------- | ------- |
| [DAATAN_CORE.md](./DAATAN_CORE.md) | Source of Truth — vision and principles |
| [TECH.md](./TECH.md) | Technical architecture, infrastructure, and project structure |
| [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) | Deployment procedures and operations |
| [docs/SECRETS.md](./docs/SECRETS.md) | Secrets management and security |
| [PRODUCT.md](./PRODUCT.md) | Product vision and feature documentation |
| [FORECASTS_FLOW.md](./FORECASTS_FLOW.md) | End-to-end forecast creation and resolution flow |
| [public/docs/forecast-pipeline.html](./public/docs/forecast-pipeline.html) | Visual diagram of the Create pipeline and the six writers that update a forecast's estimate — served live (noindex) at [daatan.com/docs/forecast-pipeline.html](https://daatan.com/docs/forecast-pipeline.html) ([staging](https://staging.daatan.com/docs/forecast-pipeline.html)) |
| [public/docs/ai-estimate.html](./public/docs/ai-estimate.html) | "The AI estimate, in plain words" slide deck — a copy of `Daatan/retro` `decks/ai-estimate/index.html` (edit it there, then copy it here); served live (noindex) at [daatan.com/docs/ai-estimate.html](https://daatan.com/docs/ai-estimate.html) |
| [Glossary](https://github.com/Daatan/docs/blob/main/glossary.md) | Terminology definitions (lives in the shared docs repo) |
| [VERSIONING.md](./VERSIONING.md) | Semantic versioning rules |
| [TESTING.md](./TESTING.md) | Testing strategy and guidelines |
| [SECURITY.md](./SECURITY.md) | Security policy and vulnerability reporting |
| [POST_MORTEM.md](./POST_MORTEM.md) | Incident history and retrospectives |
| [docs/bots.md](./docs/bots.md) | Autonomous bot system design and usage |
| [docs/BOT_APPROVAL_WORKFLOW.md](./docs/BOT_APPROVAL_WORKFLOW.md) | Bot approval workflow (v1.7.31+) |
| [docs/LLM_ARCHITECTURE.md](./docs/LLM_ARCHITECTURE.md) | LLM provider chain, prompts, Oracul integration |
| [docs/API.md](./docs/API.md) | HTTP API reference |
| [docs/DATABASE.md](./docs/DATABASE.md) | Database map: tables by domain, probability scales, estimate stream, gotchas |
| [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) | Deployment pipeline (canonical) |
| [docs/ROLLBACK.md](./docs/ROLLBACK.md) | Rollback procedures |
| [INFRASTRUCTURE_SPLIT.md](./INFRASTRUCTURE_SPLIT.md) | Pointer: the infrastructure doc moved to Daatan/docs |
| [docs/TROUBLESHOOTING-AUTH.md](./docs/TROUBLESHOOTING-AUTH.md) | Auth troubleshooting |

---

## Contributing

1. Create a feature branch: `git checkout -b feature/my-feature`
2. Validate against [DAATAN_CORE.md](./DAATAN_CORE.md)
3. Make changes and commit — bump `package.json` `version` past `origin/main` (enforced by the pre-commit hook and the `version.yml` PR check)
4. Push and create a Pull Request (never push directly to `main`)
5. **Never merge without explicit approval**

---

## License

Proprietary — all rights reserved. See [LICENSE](./LICENSE).
