import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { findUnique, send, pending } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  send: vi.fn(),
  pending: [] as Array<Promise<unknown>>,
}))
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => { pending.push(task()) },
}))
vi.mock('@/lib/prisma', () => ({
  prisma: { user: { findUnique }, verificationToken: { deleteMany: vi.fn(), create: vi.fn() } },
}))
vi.mock('@/lib/services/resend', () => ({ getResend: () => ({}), sendEmail: send }))

import { POST } from '../route'
import { resetRateLimitStore } from '@/lib/rate-limit'

const ask = async (email: string, ip = '1.1.1.1') => {
  const res = await POST(new NextRequest('http://localhost/api/auth/resend-verification', {
    method: 'POST', headers: { 'x-forwarded-for': ip }, body: JSON.stringify({ email }),
  }))
  await Promise.all(pending.splice(0))
  return res
}

describe('POST /api/auth/resend-verification (#2220)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetRateLimitStore()
    send.mockResolvedValue('id')
  })

  it('answers the same for unknown, confirmed, old and waiting accounts; mails only the waiting one', async () => {
    const accounts = [
      null,
      { emailVerificationRequired: true, emailVerified: new Date() },
      { emailVerificationRequired: false, emailVerified: null },
      { emailVerificationRequired: true, emailVerified: null },
    ]
    const bodies = []
    for (const [i, account] of accounts.entries()) {
      findUnique.mockResolvedValue(account)
      const res = await ask(`u${i}@example.com`, `10.0.0.${i}`)
      bodies.push([res.status, await res.json()])
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('answers the same when the mail provider is down', async () => {
    findUnique.mockResolvedValue({ emailVerificationRequired: true, emailVerified: null })
    send.mockResolvedValue(null)
    const res = await ask('a@example.com')
    expect(await res.json()).toEqual({ ok: true })
  })

  it('limits one address across callers, whether or not it has an account', async () => {
    findUnique.mockResolvedValue(null)
    for (let i = 0; i < 3; i++) expect((await ask('a@example.com', `10.0.1.${i}`)).status).toBe(200)
    expect((await ask('A@example.com', '10.0.1.9')).status).toBe(429)
  })

  it('limits one caller across addresses', async () => {
    findUnique.mockResolvedValue(null)
    for (let i = 0; i < 5; i++) expect((await ask(`v${i}@example.com`)).status).toBe(200)
    expect((await ask('v9@example.com')).status).toBe(429)
  })
})
