/**
 * @jest-environment node
 * Coverage for withAuth: the shared session/role guard wrapping API routes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { z } from 'zod'

const { mockAuth, mockLogInfo } = vi.hoisted(() => ({ mockAuth: vi.fn(), mockLogInfo: vi.fn() }))

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: mockLogInfo, warn: vi.fn(), error: vi.fn() }),
}))

const mockNotifySecurityError = vi.fn()
const mockNotifyServerError = vi.fn()
const mockNotifyStuckUser = vi.fn()
const mockNotifyCreationFailed = vi.fn()
vi.mock('@/lib/services/telegram', () => ({
  notifyServerError: (...args: unknown[]) => mockNotifyServerError(...args),
  notifySecurityError: (...args: unknown[]) => mockNotifySecurityError(...args),
  notifyStuckUser: (...args: unknown[]) => mockNotifyStuckUser(...args),
  notifyForecastCreationFailed: (...args: unknown[]) => mockNotifyCreationFailed(...args),
}))

import { withAuth } from '@/lib/api-middleware'
import { resetStuckUserTracker } from '@/lib/services/stuck-user-alert'
import { apiError } from '@/lib/api-error'

function makeRequest(pathname = '/api/test') {
  return new NextRequest(new URL(`https://daatan.com${pathname}`))
}

describe('withAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStuckUserTracker()
  })

  it('rejects with 401 when there is no session', async () => {
    mockAuth.mockResolvedValue(null)
    const handler = vi.fn()
    const wrapped = withAuth(handler)

    const res = await wrapped(makeRequest(), { params: Promise.resolve({}) })

    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error).toBe('Unauthorized')
    expect(handler).not.toHaveBeenCalled()
    // Logged only: anonymous refusals are alerted on from the access logs, not pinged per request.
    expect(mockNotifySecurityError).not.toHaveBeenCalled()
  })

  it('rejects with 401 when session has no user id', async () => {
    mockAuth.mockResolvedValue({ user: { id: undefined, role: 'USER' } })
    const handler = vi.fn()
    const wrapped = withAuth(handler)

    const res = await wrapped(makeRequest(), { params: Promise.resolve({}) })

    expect(res.status).toBe(401)
    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects with 403 when role is not in the allowed list', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u1', email: 'u1@daatan.test', role: 'USER' } })
    const handler = vi.fn()
    const wrapped = withAuth(handler, { roles: ['ADMIN'] })

    const res = await wrapped(makeRequest('/api/admin'), { params: Promise.resolve({}) })

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error).toContain('Forbidden')
    expect(handler).not.toHaveBeenCalled()
    expect(mockNotifySecurityError).toHaveBeenCalledWith(
      '/api/admin',
      403,
      expect.stringContaining('ADMIN'),
      { id: 'u1', email: 'u1@daatan.test' },
      'unknown',
    )
  })

  it('passes the client IP with the 403 notification', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u1', email: 'u1@daatan.test', role: 'USER' } })
    const wrapped = withAuth(vi.fn(), { roles: ['ADMIN'] })
    const req = new NextRequest(new URL('https://daatan.com/api/admin/users'), {
      headers: { 'x-real-ip': '203.0.113.7' },
    })

    const res = await wrapped(req, { params: Promise.resolve({}) })

    expect(res.status).toBe(403)
    expect(mockNotifySecurityError).toHaveBeenCalledWith(
      '/api/admin/users',
      403,
      expect.any(String),
      { id: 'u1', email: 'u1@daatan.test' },
      '203.0.113.7',
    )
  })

  it('calls the handler when authenticated with no role restriction', async () => {
    const user = { id: 'u1', email: 'u1@daatan.test', role: 'USER', rs: 10 }
    mockAuth.mockResolvedValue({ user })
    const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
    const wrapped = withAuth(handler)

    const res = await wrapped(makeRequest(), { params: Promise.resolve({ id: '42' }) })

    expect(res.status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
    const [, passedUser, context] = handler.mock.calls[0]
    expect(passedUser).toEqual(user)
    expect(context).toEqual({ params: { id: '42' } })
  })

  it('calls the handler when the user role is in the allowed list', async () => {
    const user = { id: 'admin-1', email: 'admin@daatan.test', role: 'ADMIN', rs: 10 }
    mockAuth.mockResolvedValue({ user })
    const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
    const wrapped = withAuth(handler, { roles: ['ADMIN', 'APPROVER'] })

    const res = await wrapped(makeRequest(), { params: Promise.resolve({}) })

    expect(res.status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('treats an empty roles array as "any authenticated user"', async () => {
    const user = { id: 'u1', email: 'u1@daatan.test', role: 'USER', rs: 10 }
    mockAuth.mockResolvedValue({ user })
    const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
    const wrapped = withAuth(handler, { roles: [] })

    const res = await wrapped(makeRequest(), { params: Promise.resolve({}) })

    expect(res.status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('catches handler errors and returns a 500 via handleRouteError', async () => {
    const user = { id: 'u1', email: 'u1@daatan.test', role: 'USER', rs: 10 }
    mockAuth.mockResolvedValue({ user })
    const handler = vi.fn().mockRejectedValue(new Error('boom'))
    const wrapped = withAuth(handler)

    const res = await wrapped(makeRequest(), { params: Promise.resolve({}) })

    expect(res.status).toBe(500)
    expect(mockNotifyServerError).toHaveBeenCalled()
  })

  it('does not notify Telegram for ZodError-style handler failures', async () => {
    const user = { id: 'u1', email: 'u1@daatan.test', role: 'USER', rs: 10 }
    mockAuth.mockResolvedValue({ user })
    const { z } = await import('zod')
    const zodError = new z.ZodError([{ code: 'custom', message: 'bad input', path: ['field'] }])
    const handler = vi.fn().mockRejectedValue(zodError)
    const wrapped = withAuth(handler)

    const res = await wrapped(makeRequest(), { params: Promise.resolve({}) })

    expect(res.status).toBe(400)
    expect(mockNotifyServerError).not.toHaveBeenCalled()
  })

  it('propagates auth() throwing as a caught error (500)', async () => {
    mockAuth.mockRejectedValue(new Error('session store unavailable'))
    const handler = vi.fn()
    const wrapped = withAuth(handler)

    const res = await wrapped(makeRequest(), { params: Promise.resolve({}) })

    expect(res.status).toBe(500)
    expect(handler).not.toHaveBeenCalled()
  })

  describe('write audit log', () => {
    const user = { id: 'u-audit', email: 'a@daatan.test', role: 'USER', rs: 10 }
    const auditCalls = () => mockLogInfo.mock.calls.filter((c) => c[1] === 'Authenticated API write')

    it('logs user id, method, path and client IP for an authenticated POST', async () => {
      mockAuth.mockResolvedValue({ user })
      const wrapped = withAuth(vi.fn().mockResolvedValue(new Response(null, { status: 200 })))
      const req = new NextRequest(new URL('https://daatan.com/api/forecasts/abc/context'), {
        method: 'POST',
        headers: { 'x-real-ip': '203.0.113.7' },
      })

      await wrapped(req, { params: Promise.resolve({ id: 'abc' }) })

      expect(auditCalls()).toEqual([
        [{ userId: 'u-audit', method: 'POST', pathname: '/api/forecasts/abc/context', ip: '203.0.113.7' }, 'Authenticated API write'],
      ])
    })

    it('does not log reads', async () => {
      mockAuth.mockResolvedValue({ user })
      const wrapped = withAuth(vi.fn().mockResolvedValue(new Response(null, { status: 200 })))

      await wrapped(makeRequest('/api/profile'), { params: Promise.resolve({}) })

      expect(auditCalls()).toEqual([])
    })

    it('does not log a write that was refused for the role', async () => {
      mockAuth.mockResolvedValue({ user })
      const wrapped = withAuth(vi.fn(), { roles: ['ADMIN'] })
      const req = new NextRequest(new URL('https://daatan.com/api/admin/x'), { method: 'POST' })

      const res = await wrapped(req, { params: Promise.resolve({}) })

      expect(res.status).toBe(403)
      expect(auditCalls()).toEqual([])
    })
  })

  describe('stuck-user alert (#1787)', () => {
    const user = { id: 'u-stuck', email: 's@daatan.test', name: 'Divine Sparks', role: 'USER' }
    const post = (pathname: string) => new NextRequest(new URL(`https://daatan.com${pathname}`), { method: 'POST' })
    const zodError = () => new z.ZodError([{ code: 'too_big', maximum: 5, origin: 'array', inclusive: true, message: 'Too big', path: ['tags'] }])

    it('sends one alert after 3 ZodError failures on POST /api/forecasts, none for the 4th–8th', async () => {
      mockAuth.mockResolvedValue({ user })
      const wrapped = withAuth(vi.fn().mockRejectedValue(zodError()))

      for (let i = 0; i < 2; i++) await wrapped(post('/api/forecasts'), { params: Promise.resolve({}) })
      expect(mockNotifyStuckUser).not.toHaveBeenCalled()

      for (let i = 0; i < 6; i++) {
        const res = await wrapped(post('/api/forecasts'), { params: Promise.resolve({}) })
        expect(res.status).toBe(400)
      }
      expect(mockNotifyStuckUser).toHaveBeenCalledTimes(1)
      expect(mockNotifyStuckUser).toHaveBeenCalledWith(expect.objectContaining({
        user: expect.objectContaining({ id: 'u-stuck', name: 'Divine Sparks' }),
        routes: ['POST /api/forecasts'],
        firstIssue: 'tags: Too big',
        count: 3,
      }))
      expect(mockNotifyServerError).not.toHaveBeenCalled()
    })

    it('counts handler-returned 400s on the publish route too', async () => {
      mockAuth.mockResolvedValue({ user })
      const wrapped = withAuth(vi.fn().mockImplementation(async () => apiError('Resolution date must be in the future', 400)))

      for (let i = 0; i < 3; i++) await wrapped(post('/api/forecasts/abc/publish'), { params: Promise.resolve({ id: 'abc' }) })

      expect(mockNotifyStuckUser).toHaveBeenCalledTimes(1)
      expect(mockNotifyStuckUser.mock.calls[0][0]).toMatchObject({
        routes: ['POST /api/forecasts/[id]/publish'],
        firstIssue: 'Resolution date must be in the future',
      })
    })

    it('ignores 400s on routes outside the create/publish path', async () => {
      mockAuth.mockResolvedValue({ user })
      const wrapped = withAuth(vi.fn().mockRejectedValue(zodError()))

      for (let i = 0; i < 5; i++) await wrapped(post('/api/comments'), { params: Promise.resolve({}) })

      expect(mockNotifyStuckUser).not.toHaveBeenCalled()
    })
  })

  describe('creation-failure alert (daatan#2772)', () => {
    const user = { id: 'u-new', email: 'n@daatan.test', name: 'New User', role: 'USER' }
    const post = (pathname: string, body?: object) =>
      new NextRequest(new URL(`https://daatan.com${pathname}`), { method: 'POST', body: body && JSON.stringify(body) })
    const ctx = () => ({ params: Promise.resolve({}) })
    beforeEach(() => mockAuth.mockResolvedValue({ user }))

    it('alerts on the first refusal, with the text the handler already read', async () => {
      const wrapped = withAuth(async (req) => {
        await req.json()
        return apiError('Resolution date must be in the future', 400)
      })
      const res = await wrapped(post('/api/forecasts', { claimText: 'It will rain' }), ctx())

      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('Resolution date must be in the future')
      expect(mockNotifyCreationFailed).toHaveBeenCalledTimes(1)
      expect(mockNotifyCreationFailed).toHaveBeenCalledWith({
        user: expect.objectContaining({ id: 'u-new', name: 'New User' }),
        step: 'Create',
        error: '400: Resolution date must be in the future',
        text: 'It will rain',
      })
    })

    it.each([
      ['/api/forecasts/express/generate', 429, 'Draft'],
      ['/api/forecasts/import-market', 422, 'Import from a market'],
      ['/api/forecasts/abc/publish', 404, 'Publish'],
    ])('covers %s answering %i', async (path, status, step) => {
      await withAuth(async () => apiError('no', status))(post(path), ctx())
      expect(mockNotifyCreationFailed).toHaveBeenCalledWith(expect.objectContaining({ step, error: `${status}: no`, text: undefined }))
    })

    it('carries the real message of an unexpected error', async () => {
      const res = await withAuth(vi.fn().mockRejectedValue(new Error('db is down')))(post('/api/forecasts'), ctx())
      expect(res.status).toBe(500)
      expect(mockNotifyCreationFailed).toHaveBeenCalledWith(expect.objectContaining({ error: '500: db is down' }))
    })

    it('stays silent on success, on other routes and for signed-out visitors', async () => {
      await withAuth(async () => new Response(null, { status: 201 }))(post('/api/forecasts'), ctx())
      await withAuth(async () => apiError('no', 400))(post('/api/comments'), ctx())
      mockAuth.mockResolvedValue(null)
      await withAuth(async () => apiError('no', 400))(post('/api/forecasts'), ctx())
      expect(mockNotifyCreationFailed).not.toHaveBeenCalled()
    })

    it('a failing alert does not change the answer', async () => {
      mockNotifyCreationFailed.mockImplementationOnce(() => { throw new Error('boom') })
      const res = await withAuth(async () => apiError('no', 400))(post('/api/forecasts'), ctx())
      expect(res.status).toBe(400)
    })
  })
})
