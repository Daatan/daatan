import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { resetRateLimitStore } from '@/lib/rate-limit'
import {
  authorizeCredentials,
  SIGNIN_FAILURE_WINDOW_MS,
  SIGNIN_MAX_FAILURES,
} from '@/lib/auth/credentials'

const { findUnique, compare } = vi.hoisted(() => ({ findUnique: vi.fn(), compare: vi.fn() }))

vi.mock('@/lib/prisma', () => ({
  prisma: { user: { findUnique } },
}))

vi.mock('bcryptjs', () => ({
  default: { compare },
}))

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}))

const EMAIL = 'user@example.com'
const GOOD = 'correct-password'
const BAD = 'wrong-password'

const dbUser = {
  id: 'u1',
  email: EMAIL,
  name: 'User',
  password: 'hash',
  role: 'USER',
  username: 'user',
  rs: 0,
  eloRating: 1200,
}

async function failTimes(n: number, email = EMAIL) {
  for (let i = 0; i < n; i++) {
    expect(await authorizeCredentials({ email, password: BAD })).toBeNull()
  }
}

describe('authorizeCredentials', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    resetRateLimitStore()
    findUnique.mockImplementation(async ({ where }: { where: { email: string } }) =>
      where.email === EMAIL ? dbUser : null)
    compare.mockImplementation(async (password: string) => password === GOOD)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns the user for a correct password', async () => {
    const user = await authorizeCredentials({ email: EMAIL, password: GOOD })
    expect(user).toEqual({
      id: 'u1', email: EMAIL, name: 'User', role: 'USER', username: 'user', rs: 0, eloRating: 1200,
    })
  })

  it('returns null for a wrong password, an unknown email, or missing fields', async () => {
    expect(await authorizeCredentials({ email: EMAIL, password: BAD })).toBeNull()
    expect(await authorizeCredentials({ email: 'nobody@example.com', password: GOOD })).toBeNull()
    expect(await authorizeCredentials({ email: EMAIL })).toBeNull()
    expect(await authorizeCredentials(undefined)).toBeNull()
  })

  it('still checks the password while under the failure limit', async () => {
    await failTimes(SIGNIN_MAX_FAILURES - 1)
    compare.mockClear()

    expect(await authorizeCredentials({ email: EMAIL, password: GOOD })).not.toBeNull()
    expect(compare).toHaveBeenCalledTimes(1)
  })

  it('rejects without a DB lookup or bcrypt compare once the limit is reached', async () => {
    await failTimes(SIGNIN_MAX_FAILURES)
    findUnique.mockClear()
    compare.mockClear()

    expect(await authorizeCredentials({ email: EMAIL, password: GOOD })).toBeNull()
    expect(findUnique).not.toHaveBeenCalled()
    expect(compare).not.toHaveBeenCalled()
  })

  it('returns the same failure for a throttled attempt as for a wrong password', async () => {
    const wrongPassword = await authorizeCredentials({ email: EMAIL, password: BAD })
    await failTimes(SIGNIN_MAX_FAILURES - 1)
    const throttled = await authorizeCredentials({ email: EMAIL, password: GOOD })

    expect(throttled).toStrictEqual(wrongPassword)
  })

  it('counts failures for unknown emails the same way', async () => {
    const unknown = 'nobody@example.com'
    await failTimes(SIGNIN_MAX_FAILURES, unknown)
    findUnique.mockClear()

    expect(await authorizeCredentials({ email: unknown, password: BAD })).toBeNull()
    expect(findUnique).not.toHaveBeenCalled()
  })

  it('keys the counter on the trimmed, lower-cased email', async () => {
    await failTimes(SIGNIN_MAX_FAILURES, '  User@Example.COM ')
    compare.mockClear()

    expect(await authorizeCredentials({ email: EMAIL, password: GOOD })).toBeNull()
    expect(compare).not.toHaveBeenCalled()
  })

  it('does not affect other emails', async () => {
    await failTimes(SIGNIN_MAX_FAILURES, 'nobody@example.com')

    expect(await authorizeCredentials({ email: EMAIL, password: GOOD })).not.toBeNull()
  })

  it('allows attempts again once the window has passed', async () => {
    await failTimes(SIGNIN_MAX_FAILURES)
    vi.advanceTimersByTime(SIGNIN_FAILURE_WINDOW_MS)
    compare.mockClear()

    expect(await authorizeCredentials({ email: EMAIL, password: GOOD })).not.toBeNull()
    expect(compare).toHaveBeenCalledTimes(1)
  })

  it('does not extend the window with throttled attempts', async () => {
    await failTimes(SIGNIN_MAX_FAILURES)
    vi.advanceTimersByTime(SIGNIN_FAILURE_WINDOW_MS - 60_000)
    expect(await authorizeCredentials({ email: EMAIL, password: GOOD })).toBeNull()

    vi.advanceTimersByTime(60_000)
    expect(await authorizeCredentials({ email: EMAIL, password: GOOD })).not.toBeNull()
  })

  it('resets the counter after a successful sign-in', async () => {
    await failTimes(SIGNIN_MAX_FAILURES - 1)
    expect(await authorizeCredentials({ email: EMAIL, password: GOOD })).not.toBeNull()

    await failTimes(SIGNIN_MAX_FAILURES - 1)
    expect(await authorizeCredentials({ email: EMAIL, password: GOOD })).not.toBeNull()
  })

  it('caps concurrent attempts at the limit', async () => {
    const results = await Promise.all(
      Array.from({ length: SIGNIN_MAX_FAILURES + 5 }, () =>
        authorizeCredentials({ email: EMAIL, password: BAD })),
    )

    expect(results.every((r) => r === null)).toBe(true)
    expect(compare).toHaveBeenCalledTimes(SIGNIN_MAX_FAILURES)
  })

  it('rejects an over-long email without a DB lookup', async () => {
    expect(await authorizeCredentials({ email: `${'a'.repeat(250)}@example.com`, password: GOOD })).toBeNull()
    expect(findUnique).not.toHaveBeenCalled()
  })
})
