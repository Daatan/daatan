import { describe, it, expect, vi, beforeEach } from 'vitest'

const { findUnique } = vi.hoisted(() => ({ findUnique: vi.fn() }))
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique } } }))
vi.mock('bcryptjs', () => ({ default: { compare: vi.fn(async (p: string) => p === 'right') } }))

import { authorizeCredentials, EmailNotVerifiedError } from '../credentials'
import { resetRateLimitStore } from '@/lib/rate-limit'

const account = (over: Record<string, unknown>) => ({
  id: 'u1', email: 'a@example.com', password: 'hash', emailVerified: null, emailVerificationRequired: false, ...over,
})
const signIn = (password = 'right') => authorizeCredentials({ email: 'a@example.com', password })

describe('credentials sign-in and email confirmation (#2220)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetRateLimitStore()
  })

  it('lets an account created before the requirement sign in unconfirmed', async () => {
    findUnique.mockResolvedValue(account({}))
    await expect(signIn()).resolves.toMatchObject({ id: 'u1' })
  })

  it('refuses a new account until it is confirmed, with its own code', async () => {
    findUnique.mockResolvedValue(account({ emailVerificationRequired: true }))
    await expect(signIn()).rejects.toBeInstanceOf(EmailNotVerifiedError)
    await expect(signIn()).rejects.toMatchObject({ code: 'email_not_verified' })
  })

  it('lets a confirmed new account sign in', async () => {
    findUnique.mockResolvedValue(account({ emailVerificationRequired: true, emailVerified: new Date() }))
    await expect(signIn()).resolves.toMatchObject({ id: 'u1' })
  })

  it('says nothing about confirmation when the password is wrong', async () => {
    findUnique.mockResolvedValue(account({ emailVerificationRequired: true }))
    await expect(signIn('wrong')).resolves.toBeNull()
  })
})
