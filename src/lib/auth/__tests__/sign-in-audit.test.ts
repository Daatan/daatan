import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockHeaders, mockLogInfo } = vi.hoisted(() => ({ mockHeaders: vi.fn(), mockLogInfo: vi.fn() }))

vi.mock('next/headers', () => ({ headers: () => mockHeaders() }))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: mockLogInfo, warn: vi.fn(), error: vi.fn() }),
}))

import { logSignIn } from '../sign-in-audit'

describe('logSignIn', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('logs user id, provider and the client IP from the request headers', async () => {
    mockHeaders.mockResolvedValue(new Headers({ 'x-real-ip': '203.0.113.7' }))

    await logSignIn({ userId: 'user-1', provider: 'credentials', isNewUser: false })

    expect(mockLogInfo).toHaveBeenCalledWith(
      { userId: 'user-1', provider: 'credentials', ip: '203.0.113.7', isNewUser: false },
      'User signed in',
    )
  })

  it('falls back to the first X-Forwarded-For hop', async () => {
    mockHeaders.mockResolvedValue(new Headers({ 'x-forwarded-for': '198.51.100.4, 10.0.0.1' }))

    await logSignIn({ userId: 'user-1', provider: 'google', isNewUser: true })

    expect(mockLogInfo.mock.calls[0][0]).toMatchObject({ ip: '198.51.100.4', isNewUser: true })
  })

  it('still logs, with ip "unknown", outside a request scope', async () => {
    mockHeaders.mockRejectedValue(new Error('headers() was called outside a request scope'))

    await logSignIn({ userId: 'user-1', provider: 'google' })

    expect(mockLogInfo.mock.calls[0][0]).toMatchObject({ userId: 'user-1', ip: 'unknown' })
  })

  it('never throws, even if logging itself fails', async () => {
    mockHeaders.mockResolvedValue(new Headers())
    mockLogInfo.mockImplementationOnce(() => {
      throw new Error('logger down')
    })

    await expect(logSignIn({ userId: 'user-1', provider: 'google' })).resolves.toBeUndefined()
  })
})
