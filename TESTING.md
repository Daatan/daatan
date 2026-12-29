# Testing Guide

## Overview

DAATAN uses Vitest for unit and integration testing and Playwright for end-to-end tests. Tests related to your changes must pass before code can be pushed (pre-push hook), and CI must be green before merging.

## Running Tests

```bash
# Run all unit tests (vitest.config.ts — happy-dom environment)
npm test

# Run tests in watch mode (development)
npx vitest

# Run specific test file
npm test -- __tests__/api/profile-language.test.ts

# Run only tests related to given source files
npm run test:related -- src/lib/foo.ts

# Run with coverage (thresholds in vitest.config.ts)
npm run test:coverage

# Integration tests (vitest.config.integration.ts — node environment, real Postgres)
# *.integration.test.ts files; they start the pgvector test DB from
# docker-compose.test.yml (host port 5433) and run serially
npm run test:integration

# End-to-end (Playwright): tests/e2e (playwright.config.ts, dev server on :3000)
npm run test:e2e
# Self-host edition e2e: tests/e2e-selfhost (playwright.selfhost.config.ts)
npm run test:e2e:selfhost
# Either suite against an already-running instance (no webServer is started);
# the server needs PLAYWRIGHT_TEST=true for the test sign-in provider
PLAYWRIGHT_BASE_URL=http://localhost:3000 npm run test:e2e
```

`npm test` excludes `tests/**` and `*.integration.test.ts`; it does pick up the Lambda tests in
`infra/**/index.test.mjs`.

## Test Structure

Unit tests live in two places:
- top-level `__tests__/{api,lib,services,config,components}/`
- co-located `__tests__/` folders next to the code under `src/` (most of them)

### API Route Tests
Location: `__tests__/api/` or `src/app/api/**/__tests__/`

Example:
```typescript
import { GET } from '@/app/api/endpoint/route'
import { vi, describe, it, expect } from 'vitest'

describe('API Endpoint', () => {
  it('returns expected data', async () => {
    // Test implementation
  })
})
```

### Component Tests
Location: `src/app/**/__tests__/` or `src/components/__tests__/`

Example:
```typescript
import { render, screen } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import Component from '../Component'

describe('Component', () => {
  it('renders correctly', () => {
    render(<Component />)
    expect(screen.getByText('Expected Text')).toBeInTheDocument()
  })
})
```

## Mocking

### Prisma
```typescript
const prismaMock = {
  user: {
    findMany: vi.fn(),
    update: vi.fn(),
  },
}

vi.mock('@/lib/prisma', () => ({
  prisma: prismaMock,
}))
```

### NextAuth
Server-side session comes from `auth()` in `src/auth.ts` (NextAuth v5):
```typescript
vi.mock('@/auth', () => ({
  auth: vi.fn(() => Promise.resolve({ user: { id: '123' } })),
}))
```

### Next.js Navigation / `next-auth/react`
Already mocked globally in `src/test/setup.ts` (which also sets dummy env vars and
`SKIP_ENV_VALIDATION`).

## Test Coverage Requirements

- **API Routes**: Must have tests for:
  - Success cases
  - Error handling
  - Authentication checks
  - Input validation

- **Components**: Must have tests for:
  - Rendering
  - User interactions
  - Edge cases (loading, error states)

- **Utilities**: Must have tests for:
  - Core logic
  - Edge cases
  - Error handling

## Best Practices

1. **Test behavior, not implementation**
   - Focus on what the user sees/experiences
   - Don't test internal state unless necessary

2. **Use descriptive test names**
   ```typescript
   it('returns 401 when user is not authenticated', async () => {})
   ```

3. **Arrange-Act-Assert pattern**
   ```typescript
   // Arrange
   const mockData = { ... }
   
   // Act
   const result = await function(mockData)
   
   // Assert
   expect(result).toBe(expected)
   ```

4. **Mock external dependencies**
   - Database calls
   - API requests
   - Authentication

5. **Test error cases**
   - Always test both success and failure paths
   - Test edge cases (null, undefined, empty arrays)

## Common Issues

### Tests failing locally but passing in CI
- Check environment variables
- Ensure all dependencies are installed
- Clear node_modules and reinstall

### Mock not working
- Ensure mock is defined before import
- Use `vi.clearAllMocks()` in `beforeEach`
- Check mock path matches actual import path

### Async test timeout
- Increase timeout: `it('test', async () => {}, 10000)`
- Ensure all promises are awaited
- Check for infinite loops

### Type errors in files you did not touch
Both causes are stale generated files, and the pre-push hook stops on them:
- **A rebase brought in a schema change.** The Prisma client is generated on install, so its types
  still describe the old schema (`Property '…' does not exist on type 'PrismaClient'`). Run
  `npx prisma generate`; there is nothing to commit.
- **Errors under `.next/types`.** `tsconfig.json` includes the route types of your last local build,
  which may name routes that no longer exist. Delete `.next` and run the check again.

### Several worktrees of this repo
Give each worktree its own `npm ci`. If `node_modules` is a symlink into another checkout,
`npm install` and `npx prisma generate` write through it and change that checkout's packages and
Prisma client.

### Looking at a page as a signed-in user
A server started with `PLAYWRIGHT_TEST=true` has a test sign-in; `signInAsTestUser()` in
`tests/playwright-sign-in.ts` shows the calls. It needs a migrated database: start `postgres-test`
from `docker-compose.test.yml` and run `npx prisma migrate deploy` against it. For clean
screenshots, set `daatan_analytics_consent` to `denied` in localStorage, which keeps the consent
banner away, and pick the language with the `NEXT_LOCALE` cookie.

## Pre-commit & Pre-push Checks

The **pre-commit** hook runs fast checks only:
1. Version-bump check (`scripts/check-version-bump.sh` — the version must advance past `origin/main`'s on any non-`main` branch)
2. `lint-staged` (lints staged `*.{ts,tsx}` files)

The **pre-push** hook runs the heavier verification:
1. Type check (`npm run typecheck`)
2. Targeted tests (`scripts/run-related-tests.sh origin/main` — `vitest related` on changed `.ts`/`.tsx` files, excluding integration tests)
3. Auth-change detection (non-blocking warning)

Full test suite + integration tests run in CI. If any blocking check fails, the commit/push is blocked.

## CI/CD Integration

GitHub Actions (`.github/workflows/deploy.yml`) runs on every PR:
- `Type check`, `Lint`
- `Unit tests` — the full suite in 4 shards, on PRs and on pushes to `main`
- `Integration Tests` (`npm run test:integration`) — required since #1985
- `Build & Test` — the required status check: fails (never skips) when any job above failed, then `next build` (PRs), `npm audit --audit-level=critical`, env-var parity check

On `v*` tag runs all test jobs are skipped: the tagged commit already passed them on `main`, and the release only proceeds once that commit's staging deploy succeeded (#1990).

plus the separate `Version bump` workflow (`.github/workflows/version.yml`), and
`Docker Build Check` when a PR touches `Dockerfile`/`.dockerignore` (not required). Playwright e2e
tests are not part of PR CI: `Nightly self-host + e2e` (`.github/workflows/nightly-selfhost.yml`,
also `workflow_dispatch`) builds the self-host images, boots them with Postgres via
`docker-compose.selfhost.yml` in the runner, runs `scripts/selfhost-smoke.sh` and `tests/e2e-selfhost`,
then restarts the app as the SaaS edition and runs `tests/e2e`. A failure shows only as the run's status.

All checks must pass before merging.
