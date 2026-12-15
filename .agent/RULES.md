# Antigravity Project Rules

## 🚨 CRITICAL GIT WORKFLOW RULES

### NEVER Push to the Remote Repository Without Permission
- **NEVER EVER merge to main without explicit request from user. Always use PR.**
- **NEVER** push a feature branch or PR branch to origin without explicit permission.
- **NEVER** merge or push directly to `main` or `staging`.
- **STOP** after local verification and wait for the user to say "push the PR" or "deploy to prod."

### NO UNAUTHORIZED PRODUCTION UPDATES
- **NEVER** create or push a version tag (e.g., `git tag v1.x.x`) without explicit permission.
- **NEVER** apply Terraform changes to the production environment unless specifically instructed for a targeted resource (e.g., `-target=...`).
- **NEVER** use SSM, an IAP session or other direct server commands to modify production configuration or files unless it is an emergency restoration requested by the user.

## PR Quality Requirements

### Before Creating Any PR
ALWAYS run these checks locally before pushing:
1. **Run tests**: `npm test`
2. **Run build**: `npm run build`
3. **Run linter**: `npm run lint`

### Zero Tolerance for Errors
- PRs must have 0 test failures.
- PRs must have 0 build errors.
- PRs must have 0 lint errors.

## Decision Making

### Be Decisive
- For routine tasks (file edits, refactoring, bug fixes): just do it.
- Only ask for confirmation on:
  - Destructive operations (deleting files, dropping tables).
  - Major architectural changes.
  - Production infrastructure modifications.
  - Ambiguous requirements.

### When Uncertain
- Make reasonable assumptions and state them.
- Prefer action over asking clarifying questions.
- If truly ambiguous, ask ONE focused question.

## Communication Style
- Be concise and direct.
- Skip obvious explanations.
- No need to summarize what you just did unless asked.
- Don't repeat yourself.

## Coding Standards

### React/Next.js
- Use functional components with hooks.
- Prefer Server Components where possible.
- Use App Router patterns.
- Always wrap `useSearchParams()` in a `<Suspense>` boundary.

### Database & API
- Always use Prisma for database operations.
- Use Zod for request validation (schemas in `src/lib/validations/`).
- Add indexes for frequently queried fields.

### Testing
- Use Vitest for unit tests.
- Mock external services using `vi.hoisted` for stability.

## Interactive Commands
- **NEVER** run commands that require user input.
- Server access: production and staging are GCE VMs (`daatan-prod`, `daatan-staging`); reach them over IAP + OS Login (`gcloud compute ssh <vm> --project daatan --zone europe-west3-a --tunnel-through-iap`), never a direct SSH. AWS SSM (`aws ssm send-command`) has no target: the last EC2 box, prod, was destroyed on 2026-12-15 (#2566), and there is no EC2 rollback.
- Git commands: Use `GIT_PAGER=cat` and `--no-pager` to prevent hangs.

## Next.js App Router Gotchas
- Cache Components is on (`cacheComponents: true` in `next.config.js`, Next 16): route segment configs (`export const dynamic` / `revalidate` / `runtime`) are build errors — don't add them. A route that reads no request data needs `await connection()` (`next/server`); see CLAUDE.md "Common patterns".
