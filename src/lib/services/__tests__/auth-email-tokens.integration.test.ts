import { describe, it, expect } from 'vitest'
import { prisma } from '@/lib/prisma'
import { confirmEmail, createVerificationToken, resetUserPassword } from '../auth-email'

// Single use and expiry rest on a transaction against verification_tokens, and "no lock-out"
// rests on the column defaults, so both need a real database (daatan#2220).
describe('email confirmation and password reset tokens (integration)', () => {
  const email = `tokens-${Date.now()}@example.com`
  const read = () => prisma.user.findUniqueOrThrow({ where: { email } })

  it('spends each link once, refuses expired ones, and ends sessions on reset', async () => {
    // Written the way the previous release writes a user: neither new column named.
    await prisma.user.create({ data: { email, password: 'old' } })
    expect(await read()).toMatchObject({ emailVerificationRequired: false, sessionVersion: 0 })

    const expired = await createVerificationToken(email, 'verify', -1000)
    expect(await confirmEmail(email, expired)).toBe(false)
    expect((await read()).emailVerified).toBeNull()

    const live = await createVerificationToken(email, 'verify', 60_000)
    expect(await confirmEmail(email, live)).toBe(true)
    expect((await read()).emailVerified).not.toBeNull()
    expect(await confirmEmail(email, live)).toBe(false)

    const reset = await createVerificationToken(email, 'reset', 60_000)
    // A reset token is not a confirmation token.
    expect(await confirmEmail(email, reset)).toBe(false)
    expect(await resetUserPassword(email, reset, 'new')).toBe(true)
    expect(await read()).toMatchObject({ password: 'new', sessionVersion: 1 })
    expect(await resetUserPassword(email, reset, 'newer')).toBe(false)
    expect((await read()).password).toBe('new')
  })
})
