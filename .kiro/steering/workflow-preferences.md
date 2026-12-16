# Workflow Preferences

## Decision Making
- Be decisive and take action without excessive confirmation
- For routine tasks (file edits, refactoring, bug fixes): just do it
- Only ask for confirmation on:
  - Destructive operations (deleting files, dropping tables)
  - Major architectural changes
  - Changes to production infrastructure
  - Ambiguous requirements

## Communication Style
- Be concise and direct
- Skip obvious explanations
- No need to summarize what you just did unless asked
- Don't repeat yourself

## Code Changes
- Make changes directly, don't ask "should I proceed?"
- Fix obvious issues without asking
- Add tests only when explicitly requested
- Keep refactoring minimal unless asked for cleanup

## When Uncertain
- Make reasonable assumptions and state them
- Prefer action over asking clarifying questions
- If truly ambiguous, ask ONE focused question

## Deployment Tasks
- **NEVER EVER merge to main without explicit request from user. Always use PR.**
- **NEVER** push a PR branch to the remote repository without explicit permission from the user.
- **NEVER** deploy to production (via tags, releases, or merges to main) without explicit permission from the user.
- The task is considered complete when the changes are verified locally and the user has been notified.
- Wait for a direct instruction like "push the PR" or "deploy to prod" before taking action on remote environments.
- Check Docker build logs if pages are missing from production - local builds may differ from Docker builds.

## Next.js App Router Gotchas
- Cache Components is on (`cacheComponents: true` in `next.config.js`, Next 16): route segment configs (`export const dynamic` / `revalidate` / `runtime`) are build errors — don't add them. A route that reads no request data needs `await connection()` (`next/server`); see CLAUDE.md "Common patterns".
- `useSearchParams()` in a client component requires a `<Suspense>` boundary

## File Operations
- Create/modify files directly
- Don't ask permission for each file
- Group related changes together

## Git Commands
- Git commands can hang waiting for pager input in non-interactive mode
- ALWAYS use this pattern: `GIT_PAGER=cat git log ...` (set env var before command)
- For extra safety, also add `--no-pager` flag: `GIT_PAGER=cat git --no-pager log -5`
- Always limit output with `-n` or `| head` to prevent large outputs

## Interactive Commands
- NEVER run commands that require user input (password prompts, interactive menus, etc.)
- Server access: production and staging are GCE VMs (`daatan-prod`, `daatan-staging`); reach them over IAP + OS Login (`gcloud compute ssh <vm> --project daatan --zone europe-west3-a --tunnel-through-iap`), never a direct SSH. AWS SSM (`aws ssm send-command`) has no target: the last EC2 box, prod, was destroyed on 2026-12-15 (#2566), and there is no EC2 rollback
- Linters: Skip or use `--fix` flag if linter requires interactive setup
- If a command prompts for input, stop and inform the user what needs to be configured
