import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { confirmEmail } = vi.hoisted(() => ({ confirmEmail: vi.fn() }))
vi.mock('@/lib/services/auth-email', () => ({ confirmEmail }))

import { POST } from '../route'
import { resetRateLimitStore } from '@/lib/rate-limit'

const post = (body: unknown) => POST(new NextRequest('http://localhost/api/auth/verify-email', {
  method: 'POST', body: JSON.stringify(body),
}))

describe('POST /api/auth/verify-email (#2220)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetRateLimitStore()
  })

  it('confirms with a live link', async () => {
    confirmEmail.mockResolvedValue(true)
    expect((await post({ email: 'a@example.com', token: 't' })).status).toBe(200)
    expect(confirmEmail).toHaveBeenCalledWith('a@example.com', 't')
  })

  it('refuses an expired or used link', async () => {
    confirmEmail.mockResolvedValue(false)
    expect((await post({ email: 'a@example.com', token: 't' })).status).toBe(400)
  })

  it('refuses a malformed request without touching the database', async () => {
    expect((await post({ email: 'not-an-email' })).status).toBe(400)
    expect(confirmEmail).not.toHaveBeenCalled()
  })
})
