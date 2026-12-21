import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { findUnique, authMock, translateComment, getCachedCommentTranslation } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  authMock: vi.fn(),
  translateComment: vi.fn(),
  getCachedCommentTranslation: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: authMock }))
vi.mock('@/lib/prisma', () => ({ prisma: { comment: { findUnique } } }))
vi.mock('@/lib/services/translation', () => ({ translateComment, getCachedCommentTranslation }))

import { POST } from '../route'
import { resetRateLimitStore } from '@/lib/rate-limit'

const call = () =>
  POST(
    new NextRequest('http://localhost/api/comments/c1/translate', {
      method: 'POST',
      body: JSON.stringify({ language: 'he' }),
    }),
    { params: Promise.resolve({ id: 'c1' }) },
  )

const forecast = { isPublic: true, status: 'ACTIVE', authorId: 'author-1' }

const sessions = {
  anonymous: null,
  'another user': { user: { id: 'other-1', role: 'USER' } },
  owner: { user: { id: 'author-1', role: 'USER' } },
  admin: { user: { id: 'admin-1', role: 'ADMIN' } },
  approver: { user: { id: 'approver-1', role: 'APPROVER' } },
}

describe('POST /api/comments/[id]/translate — visibility rule', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetRateLimitStore()
    translateComment.mockResolvedValue('תגובה')
    getCachedCommentTranslation.mockResolvedValue(null)
  })

  it("reads only the comment's deletion time and its forecast's visibility fields", async () => {
    authMock.mockResolvedValue(null)
    findUnique.mockResolvedValue({ deletedAt: null, prediction: forecast })
    await call()
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: 'c1' },
      select: { deletedAt: true, prediction: { select: { isPublic: true, status: true, authorId: true } } },
    })
  })

  it('translates a comment on a public forecast for anyone, without reading the session', async () => {
    authMock.mockResolvedValue(null)
    findUnique.mockResolvedValue({ prediction: forecast })
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ translatedText: 'תגובה' })
    expect(translateComment).toHaveBeenCalledWith('c1', 'he')
    expect(authMock).not.toHaveBeenCalled()
  })

  it('translates a comment on no forecast for anyone', async () => {
    authMock.mockResolvedValue(null)
    findUnique.mockResolvedValue({ prediction: null })
    const res = await call()
    expect(res.status).toBe(200)
    expect(translateComment).toHaveBeenCalledWith('c1', 'he')
  })

  it('is a 404 for an unknown comment', async () => {
    authMock.mockResolvedValue(null)
    findUnique.mockResolvedValue(null)
    const res = await call()
    expect(res.status).toBe(404)
    expect(translateComment).not.toHaveBeenCalled()
  })

  it.each(['anonymous', 'owner', 'admin'] as const)(
    'is a 404 for a deleted comment, the same as an unknown comment (%s)',
    async (who) => {
      authMock.mockResolvedValue(sessions[who])
      findUnique.mockResolvedValue(null)
      const unknown = await call()
      findUnique.mockResolvedValue({ deletedAt: new Date('2026-11-01'), prediction: forecast })
      const res = await call()

      expect(res.status).toBe(404)
      expect(await res.json()).toEqual(await unknown.json())
      expect(translateComment).not.toHaveBeenCalled()
    },
  )

  describe.each([
    ['a draft', { status: 'DRAFT' }],
    ['a pending-approval forecast', { status: 'PENDING_APPROVAL' }],
    ['an unlisted forecast', { isPublic: false }],
  ])('a comment on %s', (_label, overrides) => {
    it.each(['anonymous', 'another user'] as const)('is a 404 for %s, the same as an unknown comment', async (who) => {
      authMock.mockResolvedValue(sessions[who])
      findUnique.mockResolvedValue(null)
      const unknown = await call()
      findUnique.mockResolvedValue({ prediction: { ...forecast, ...overrides } })
      const res = await call()

      expect(res.status).toBe(404)
      expect(await res.json()).toEqual(await unknown.json())
      expect(translateComment).not.toHaveBeenCalled()
    })

    it.each(['owner', 'admin', 'approver'] as const)('is translated for the %s', async (who) => {
      authMock.mockResolvedValue(sessions[who])
      findUnique.mockResolvedValue({ prediction: { ...forecast, ...overrides } })
      const res = await call()
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ translatedText: 'תגובה' })
    })
  })
})

describe('POST /api/comments/[id]/translate — stored translations', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetRateLimitStore()
    authMock.mockResolvedValue(null)
    findUnique.mockResolvedValue({ deletedAt: null, prediction: forecast })
  })

  it('answers from the stored translation without calling the LLM or counting against the limits', async () => {
    getCachedCommentTranslation.mockResolvedValue('תגובה שמורה')

    for (let i = 0; i < 40; i++) {
      const res = await call()
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ translatedText: 'תגובה שמורה' })
    }
    expect(getCachedCommentTranslation).toHaveBeenCalledWith('c1', 'he')
    expect(translateComment).not.toHaveBeenCalled()
  })

  it('translates on a miss, and refuses the 31st miss in an hour from one address', async () => {
    getCachedCommentTranslation.mockResolvedValue(null)
    translateComment.mockResolvedValue('תגובה')

    for (let i = 0; i < 30; i++) expect((await call()).status).toBe(200)
    expect((await call()).status).toBe(429)
    expect(translateComment).toHaveBeenCalledTimes(30)
  })
})
