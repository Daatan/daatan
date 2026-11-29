import { expect, type Page } from '@playwright/test'

/**
 * Signs in through the Playwright test credentials provider (registered only
 * when the server runs with PLAYWRIGHT_TEST=true) and saves the session.
 *
 * Posts to the provider callback directly: `pages.signIn` sends
 * /api/auth/signin to the app's own page, which renders no form for this
 * provider, so there is no "User ID" field to fill.
 */
export async function signInAsTestUser(page: Page, userId: string, authFile: string) {
  const csrf = await page.request.get('/api/auth/csrf')
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }

  const res = await page.request.post('/api/auth/callback/playwright', {
    form: { csrfToken, userId, callbackUrl: '/' },
  })
  expect(res.ok(), `sign-in callback returned ${res.status()}`).toBeTruthy()

  const session = await page.request.get('/api/auth/session')
  const body = (await session.json()) as { user?: { id?: string } } | null
  expect(body?.user?.id, 'no session after sign-in').toBe(userId)

  await page.context().storageState({ path: authFile })
}
