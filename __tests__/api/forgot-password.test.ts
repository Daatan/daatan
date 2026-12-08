import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// daatan#2499: the route used to log the requester's email address at info, and to log
// "sent" whatever Resend answered. The sender now logs Resend's answer, without the address.

const { log, sendPasswordResetEmail, createVerificationToken, findUserByEmail } = vi.hoisted(() => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  sendPasswordResetEmail: vi.fn(),
  createVerificationToken: vi.fn(),
  findUserByEmail: vi.fn(),
}))

vi.mock('@/lib/logger', () => ({ createLogger: () => log }))
vi.mock('@/lib/services/auth-email', () => ({ sendPasswordResetEmail, createVerificationToken }))
vi.mock('@/lib/services/user', () => ({ findUserByEmail }))

import { POST } from '@/app/api/auth/forgot-password/route'

const ADDRESS = 'someone@example.com'
const request = () =>
  new NextRequest('http://localhost/api/auth/forgot-password', {
    method: 'POST',
    body: JSON.stringify({ email: ADDRESS }),
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
  })

beforeEach(() => vi.clearAllMocks())

describe('POST /api/auth/forgot-password', () => {
  it('sends the reset email and never logs the address', async () => {
    findUserByEmail.mockResolvedValueOnce({ id: 'u1', email: ADDRESS })
    createVerificationToken.mockResolvedValueOnce('tok')
    const res = await POST(request())
    expect(res.status).toBe(200)
    expect(sendPasswordResetEmail).toHaveBeenCalledWith(ADDRESS, 'tok')
    const logged = JSON.stringify([log.debug, log.info, log.warn, log.error].flatMap((fn) => fn.mock.calls))
    expect(logged).not.toContain(ADDRESS)
  })

  it('answers 200 for an unknown address without sending', async () => {
    findUserByEmail.mockResolvedValueOnce(null)
    const res = await POST(request())
    expect(res.status).toBe(200)
    expect(sendPasswordResetEmail).not.toHaveBeenCalled()
  })
})
