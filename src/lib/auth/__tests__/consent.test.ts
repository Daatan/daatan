import { describe, it, expect, vi, beforeEach } from 'vitest'

const { account, user, cookie } = vi.hoisted(() => ({
  account: vi.fn(),
  user: vi.fn(),
  cookie: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: { account: { findUnique: account }, user: { findUnique: user } } }))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: cookie }) }))

import { LEGAL_LAST_UPDATED } from '@/components/legal/version'
import { consentRecord, hasConsentCookie, isUnconsentedGoogleSignUp } from '../consent'

describe('Google sign-up consent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    account.mockResolvedValue(null)
    user.mockResolvedValue(null)
    cookie.mockReturnValue(undefined)
  })

  it('refuses a new account without the consent cookie', async () => {
    expect(await isUnconsentedGoogleSignUp('g-1', 'new@example.com')).toBe(true)
  })

  it('refuses consent given to an older version of the texts', async () => {
    cookie.mockReturnValue({ value: '2000-01-01' })
    expect(await isUnconsentedGoogleSignUp('g-1', 'new@example.com')).toBe(true)
  })

  it('admits a new account that consented to the current texts', async () => {
    cookie.mockReturnValue({ value: LEGAL_LAST_UPDATED })
    expect(await isUnconsentedGoogleSignUp('g-1', 'new@example.com')).toBe(false)
    expect(await hasConsentCookie()).toBe(true)
  })

  it('never blocks an existing Google account', async () => {
    account.mockResolvedValue({ userId: 'u1' })
    expect(await isUnconsentedGoogleSignUp('g-1', 'old@example.com')).toBe(false)
  })

  it('leaves an existing email without a Google account to Auth.js', async () => {
    user.mockResolvedValue({ id: 'u1' })
    expect(await isUnconsentedGoogleSignUp('g-1', 'old@example.com')).toBe(false)
  })

  it('records the time and the current version', () => {
    expect(consentRecord()).toEqual({ termsAcceptedAt: expect.any(Date), termsVersion: LEGAL_LAST_UPDATED })
  })
})
