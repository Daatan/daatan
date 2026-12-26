import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { Prisma } from '@prisma/client'

const { auth, createReport, findComment, findForecast, notify, updateMany } = vi.hoisted(() => ({
  auth: vi.fn(),
  createReport: vi.fn(),
  findComment: vi.fn(),
  findForecast: vi.fn(),
  notify: vi.fn(),
  updateMany: vi.fn(),
}))
vi.mock('@/auth', () => ({ auth }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    contentReport: { create: createReport, updateMany },
    comment: { findUnique: findComment },
    prediction: { findUnique: findForecast },
  },
}))
vi.mock('@/lib/services/telegram', () => ({
  notifyContentReported: notify,
  notifyServerError: vi.fn(),
  notifySecurityError: vi.fn(),
}))

import { POST } from '../route'
import { PATCH } from '../../admin/reports/[id]/route'
import { resetRateLimitStore } from '@/lib/rate-limit'

const forecast = {
  id: 'p1',
  slug: 'p1',
  claimText: 'A claim',
  authorId: 'author',
  isPublic: true,
  status: 'ACTIVE',
  author: { isBot: false },
}
const comment = { id: 'c1', text: 'A comment', authorId: 'author', deletedAt: null, prediction: forecast }
const noParams = { params: Promise.resolve({}) }

const report = (body: object) =>
  POST(new NextRequest('http://localhost/api/reports', { method: 'POST', body: JSON.stringify(body) }), noParams)

describe('POST /api/reports', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetRateLimitStore()
    auth.mockResolvedValue({ user: { id: 'reader', role: 'USER' } })
    findComment.mockResolvedValue(comment)
    findForecast.mockResolvedValue(forecast)
    createReport.mockResolvedValue({ id: 'r1' })
  })

  it('refuses a signed-out visitor', async () => {
    auth.mockResolvedValue(null)
    expect((await report({ commentId: 'c1', reason: 'spam' })).status).toBe(401)
    expect(createReport).not.toHaveBeenCalled()
  })

  it('stores a comment report under the signed-in person and notifies the admins', async () => {
    const res = await report({ commentId: 'c1', reason: 'abuse', details: '  rude  ', reporterId: 'someone-else' })
    expect(res.status).toBe(201)
    expect(createReport.mock.calls[0][0].data).toEqual({ reporterId: 'reader', commentId: 'c1', reason: 'abuse', details: 'rude' })
    expect(notify).toHaveBeenCalledWith({ kind: 'comment', text: 'A comment', reason: 'abuse', details: 'rude' })
  })

  it('stores a forecast report', async () => {
    expect((await report({ predictionId: 'p1', reason: 'unlawful' })).status).toBe(201)
    expect(createReport.mock.calls[0][0].data).toMatchObject({ predictionId: 'p1' })
  })

  it.each([
    ['no target', { reason: 'spam' }],
    ['two targets', { commentId: 'c1', predictionId: 'p1', reason: 'spam' }],
    ['an unknown reason', { commentId: 'c1', reason: 'dislike' }],
    ['details that are too long', { commentId: 'c1', reason: 'spam', details: 'x'.repeat(1001) }],
  ])('rejects %s', async (_name, body) => {
    expect((await report(body)).status).toBe(400)
    expect(createReport).not.toHaveBeenCalled()
  })

  it('answers 404 for a deleted comment', async () => {
    findComment.mockResolvedValue({ ...comment, deletedAt: new Date() })
    expect((await report({ commentId: 'c1', reason: 'spam' })).status).toBe(404)
  })

  it.each([{ commentId: 'c1' }, { predictionId: 'p1' }])('answers 404 for %o on a forecast the caller may not view', async (target) => {
    findComment.mockResolvedValue({ ...comment, prediction: { ...forecast, isPublic: false } })
    findForecast.mockResolvedValue({ ...forecast, isPublic: false })
    expect((await report({ ...target, reason: 'spam' })).status).toBe(404)
    expect(createReport).not.toHaveBeenCalled()
  })

  it('rejects a bot forecast, but not a comment under one', async () => {
    const bot = { ...forecast, author: { isBot: true } }
    findForecast.mockResolvedValue(bot)
    findComment.mockResolvedValue({ ...comment, prediction: bot })
    expect((await report({ predictionId: 'p1', reason: 'spam' })).status).toBe(400)
    expect((await report({ commentId: 'c1', reason: 'spam' })).status).toBe(201)
  })

  it('rejects a report of your own content', async () => {
    auth.mockResolvedValue({ user: { id: 'author', role: 'USER' } })
    expect((await report({ commentId: 'c1', reason: 'spam' })).status).toBe(400)
  })

  it('answers 409 when an open report already exists', async () => {
    createReport.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }))
    expect((await report({ commentId: 'c1', reason: 'spam' })).status).toBe(409)
    expect(notify).not.toHaveBeenCalled()
  })

  it('limits each person to 10 reports an hour', async () => {
    for (let i = 0; i < 10; i++) expect((await report({ commentId: 'c1', reason: 'spam' })).status).toBe(201)
    expect((await report({ commentId: 'c1', reason: 'spam' })).status).toBe(429)
  })
})

describe('PATCH /api/admin/reports/[id]', () => {
  const close = () =>
    PATCH(new NextRequest('http://localhost/api/admin/reports/r1', { method: 'PATCH' }), {
      params: Promise.resolve({ id: 'r1' }),
    })

  beforeEach(() => {
    vi.clearAllMocks()
    updateMany.mockResolvedValue({ count: 1 })
  })

  it('is refused to an ordinary user', async () => {
    auth.mockResolvedValue({ user: { id: 'reader', role: 'USER' } })
    expect((await close()).status).toBe(403)
    expect(updateMany).not.toHaveBeenCalled()
  })

  it('closes an open report and records who did it', async () => {
    auth.mockResolvedValue({ user: { id: 'admin', role: 'ADMIN' } })
    expect((await close()).status).toBe(200)
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'r1', closedAt: null },
      data: { closedAt: expect.any(Date), closedById: 'admin' },
    })
  })

  it('answers 404 when there is nothing open', async () => {
    auth.mockResolvedValue({ user: { id: 'admin', role: 'ADMIN' } })
    updateMany.mockResolvedValue({ count: 0 })
    expect((await close()).status).toBe(404)
  })
})
