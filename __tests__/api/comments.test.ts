import { vi } from 'vitest'

// Mock session/auth and moderation
const { mockAuth, mockCheckContent } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockCheckContent: vi.fn().mockResolvedValue({ isOffensive: false, reason: '' }),
}))

vi.mock('@/auth', () => ({ auth: mockAuth }))

vi.mock('@/lib/services/moderation', () => ({
  checkContent: mockCheckContent,
}))

import { describe, it, expect, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { GET as getComments, POST as createComment } from '@/app/api/comments/route'
import { PATCH as updateComment, DELETE as deleteComment } from '@/app/api/comments/[id]/route'
import { POST as addReaction, DELETE as removeReaction } from '@/app/api/comments/[id]/react/route'
import { resetRateLimitStore } from '@/lib/rate-limit'

// Mock authOptions for backward compatibility if any middleware/helper needs it
vi.mock('@/lib/auth', () => ({
  authOptions: {},
}))

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

vi.mock('@/lib/services/telegram', () => ({
  notifyNewComment: vi.fn(),
  notifyServerError: vi.fn(),
  notifySecurityError: vi.fn(),
}))

vi.mock('@/lib/services/notification', () => ({
  createNotification: vi.fn(),
}))

// Mock prisma
vi.mock('@/lib/prisma', () => ({
  prisma: {
    comment: {
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(),
    },
    prediction: {
      findUnique: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
    },
    commentReaction: {
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
    commentTranslation: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  },
}))

describe('Comments API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckContent.mockResolvedValue({ isOffensive: false, reason: '' })
  })

  describe('GET /api/comments', () => {
    it('returns comments for a prediction', async () => {
      const { prisma } = await import('@/lib/prisma')

      vi.mocked(prisma.comment.findMany).mockResolvedValue([
        {
          id: 'comment1',
          text: 'Test comment',
          authorId: 'user1',
          predictionId: 'pred1',
          parentId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
          author: {
            id: 'user1',
            name: 'Test User',
            username: 'testuser',
            image: null,
            rs: 100,
          },
          reactions: [],
          _count: { replies: 0 },
        },
      ] as any)

      vi.mocked(prisma.comment.count).mockResolvedValue(1)

      const request = new NextRequest('http://localhost/api/comments?predictionId=pred1')
      const response = await getComments(request)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.comments).toHaveLength(1)
      expect(data.comments[0].text).toBe('Test comment')
      expect(data.pagination.total).toBe(1)
    })

    it('filters out deleted comments', async () => {
      const { prisma } = await import('@/lib/prisma')

      const request = new NextRequest('http://localhost/api/comments?predictionId=pred1')
      await getComments(request)

      expect(prisma.comment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            deletedAt: null,
          }),
        })
      )
    })
  })

  describe('GET /api/comments — visibility rule', () => {
    const published = { isPublic: true, status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] } }
    const viewers = [
      ['anonymous', null, [{ predictionId: null }, { prediction: published }]],
      ['another user', { user: { id: 'other-1', role: 'USER' } },
        [{ predictionId: null }, { prediction: { OR: [{ authorId: 'other-1' }, published] } }]],
      ['an owner', { user: { id: 'author-1', role: 'USER' } },
        [{ predictionId: null }, { prediction: { OR: [{ authorId: 'author-1' }, published] } }]],
      ['an admin', { user: { id: 'admin-1', role: 'ADMIN' } }, undefined],
      ['an approver', { user: { id: 'approver-1', role: 'APPROVER' } }, undefined],
    ] as const

    describe.each(['', '?predictionId=pred1'])('GET /api/comments%s', (qs) => {
      it.each(viewers)('limits %s to comments on forecasts they may view', async (_who, session, or) => {
        const { prisma } = await import('@/lib/prisma')
        vi.mocked(prisma.comment.findMany).mockResolvedValue([])
        vi.mocked(prisma.comment.count).mockResolvedValue(0)
        mockAuth.mockResolvedValue(session)

        const res = await getComments(new NextRequest(`http://localhost/api/comments${qs}`))
        expect(res.status).toBe(200)

        const { where } = vi.mocked(prisma.comment.findMany).mock.calls[0][0]!
        expect(where?.OR).toEqual(or)
        expect(vi.mocked(prisma.comment.count).mock.calls[0][0]!.where).toEqual(where)
      })
    })
  })

  describe('POST /api/comments', () => {
    it('creates a comment when authenticated', async () => {
      const { prisma } = await import('@/lib/prisma')

      mockAuth.mockResolvedValue({
        user: { id: 'user1', email: 'test@example.com' },
      } as any)

      vi.mocked(prisma.prediction.findUnique).mockResolvedValue({
        id: 'pred1',
        claimText: 'Test prediction',
        authorId: 'author1',
        slug: 'test-prediction',
        isPublic: true,
        status: 'ACTIVE',
      } as any)

      vi.mocked(prisma.comment.create).mockResolvedValue({
        id: 'comment1',
        text: 'New comment',
        authorId: 'user1',
        predictionId: 'pred1',
        forecastId: null,
        parentId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        author: {
          id: 'user1',
          name: 'Test User',
          username: 'testuser',
          image: null,
          rs: 100,
        },
        reactions: [],
        _count: { replies: 0 },
      } as any)

      const request = new NextRequest('http://localhost/api/comments', {
        method: 'POST',
        body: JSON.stringify({
          text: 'New comment',
          predictionId: 'cm7g45u1l0001y999z999z99x', // valid cuid format
        }),
      })

      const response = await createComment(request, { params: Promise.resolve({}) } as any)
      const data = await response.json()

      expect(response.status).toBe(201)
      expect(data.text).toBe('New comment')
    })

    it('returns 401 when not authenticated', async () => {
      mockAuth.mockResolvedValue(null)

      const request = new NextRequest('http://localhost/api/comments', {
        method: 'POST',
        body: JSON.stringify({
          text: 'New comment',
          predictionId: 'cm7g45u1l0001y999z999z99x', // valid cuid format
        }),
      })

      const response = await createComment(request, { params: Promise.resolve({}) } as any)

      expect(response.status).toBe(401)
    })

    it('validates that predictionId is required', async () => {
      mockAuth.mockResolvedValue({
        user: { id: 'user1', email: 'test@example.com' },
      } as any)

      const request = new NextRequest('http://localhost/api/comments', {
        method: 'POST',
        body: JSON.stringify({
          text: 'New comment',
          // Missing predictionId
        }),
      })

      const response = await createComment(request, { params: Promise.resolve({}) } as any)

      expect(response.status).toBe(400)
    })
  })

  describe('POST /api/comments — visibility rule', () => {
    const forecast = { id: 'pred1', claimText: 'Test prediction', authorId: 'author-1', slug: 'test-prediction', isPublic: true, status: 'ACTIVE' }
    const sessions = {
      'another user': { user: { id: 'other-1', role: 'USER' } },
      owner: { user: { id: 'author-1', role: 'USER' } },
      admin: { user: { id: 'admin-1', role: 'ADMIN' } },
      approver: { user: { id: 'approver-1', role: 'APPROVER' } },
    }
    const post = () =>
      createComment(
        new NextRequest('http://localhost/api/comments', {
          method: 'POST',
          body: JSON.stringify({ text: 'New comment', predictionId: 'cm7g45u1l0001y999z999z99x' }),
        }),
        { params: Promise.resolve({}) } as any,
      )

    beforeEach(async () => {
      resetRateLimitStore()
      const { prisma } = await import('@/lib/prisma')
      vi.mocked(prisma.comment.create).mockResolvedValue({
        id: 'comment1',
        text: 'New comment',
        author: { id: 'u', name: 'Test User', username: 'testuser', image: null, rs: 100 },
        reactions: [],
        _count: { replies: 0 },
      } as any)
    })

    it('reads the visibility fields of the forecast', async () => {
      const { prisma } = await import('@/lib/prisma')
      mockAuth.mockResolvedValue(sessions['another user'])
      vi.mocked(prisma.prediction.findUnique).mockResolvedValue(forecast as any)
      const res = await post()
      expect(res.status).toBe(201)
      expect(vi.mocked(prisma.prediction.findUnique).mock.calls[0][0]).toMatchObject({
        select: { isPublic: true, status: true, authorId: true },
      })
    })

    describe.each([
      ['a draft', { status: 'DRAFT' }],
      ['a pending-approval forecast', { status: 'PENDING_APPROVAL' }],
      ['an unlisted forecast', { isPublic: false }],
    ])('on %s', (_label, overrides) => {
      it('is a 404 for another user, the same as an unknown forecast', async () => {
        const { prisma } = await import('@/lib/prisma')
        mockAuth.mockResolvedValue(sessions['another user'])
        vi.mocked(prisma.prediction.findUnique).mockResolvedValue(null)
        const unknown = await post()
        vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ ...forecast, ...overrides } as any)
        const res = await post()

        expect(res.status).toBe(404)
        expect(await res.json()).toEqual(await unknown.json())
        expect(mockCheckContent).not.toHaveBeenCalled()
        expect(prisma.comment.create).not.toHaveBeenCalled()
      })

      it.each(['owner', 'admin', 'approver'] as const)('creates the comment for the %s', async (who) => {
        const { prisma } = await import('@/lib/prisma')
        mockAuth.mockResolvedValue(sessions[who])
        vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ ...forecast, ...overrides } as any)
        const res = await post()
        expect(res.status).toBe(201)
        expect(prisma.comment.create).toHaveBeenCalled()
      })
    })
  })

  describe('POST /api/comments — reply parent', () => {
    const forecastId = 'cm7g45u1l0001y999z999z99x'
    const reply = () =>
      createComment(
        new NextRequest('http://localhost/api/comments', {
          method: 'POST',
          body: JSON.stringify({ text: 'A reply', predictionId: forecastId, parentId: 'parent-1' }),
        }),
        { params: Promise.resolve({}) } as any,
      )

    beforeEach(async () => {
      resetRateLimitStore()
      const { prisma } = await import('@/lib/prisma')
      mockAuth.mockResolvedValue({ user: { id: 'user1', role: 'USER' } })
      vi.mocked(prisma.prediction.findUnique).mockResolvedValue({
        id: forecastId, claimText: 'Test', authorId: 'author-1', slug: 's', isPublic: true, status: 'ACTIVE',
      } as any)
      vi.mocked(prisma.comment.create).mockResolvedValue({
        id: 'comment2', text: 'A reply', author: { id: 'user1', name: 'U', username: 'u', image: null, rs: 100 },
        reactions: [], _count: { replies: 0 },
      } as any)
    })

    it('accepts a reply to a comment on the same forecast', async () => {
      const { prisma } = await import('@/lib/prisma')
      vi.mocked(prisma.comment.findUnique).mockResolvedValue({ id: 'parent-1', authorId: 'a', deletedAt: null, predictionId: forecastId } as any)
      const res = await reply()
      expect(res.status).toBe(201)
    })

    it.each([
      ['on another forecast', { predictionId: 'cm7g45u1l0001y999z999z99y' }],
      ['on no forecast', { predictionId: null }],
    ])('is a 404 for a parent %s, the same as a missing parent', async (_label, parent) => {
      const { prisma } = await import('@/lib/prisma')
      vi.mocked(prisma.comment.findUnique).mockResolvedValue(null)
      const missing = await reply()
      vi.mocked(prisma.comment.findUnique).mockResolvedValue({ id: 'parent-1', authorId: 'a', deletedAt: null, ...parent } as any)
      const res = await reply()

      expect(res.status).toBe(404)
      expect(await res.json()).toEqual(await missing.json())
      expect(prisma.comment.create).not.toHaveBeenCalled()
    })
  })

  describe('PATCH /api/comments/[id]', () => {
    it('updates own comment', async () => {
      const { prisma } = await import('@/lib/prisma')

      mockAuth.mockResolvedValue({
        user: { id: 'user1', email: 'test@example.com' },
      } as any)

      vi.mocked(prisma.comment.findUnique).mockResolvedValue({
        id: 'comment1',
        authorId: 'user1',
        deletedAt: null,
      } as any)

      vi.mocked(prisma.comment.update).mockResolvedValue({
        id: 'comment1',
        text: 'Updated comment',
        authorId: 'user1',
        predictionId: 'pred1',
        forecastId: null,
        parentId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        author: {
          id: 'user1',
          name: 'Test User',
          username: 'testuser',
          image: null,
          rs: 100,
        },
        reactions: [],
        _count: { replies: 0 },
      } as any)

      const request = new NextRequest('http://localhost/api/comments/comment1', {
        method: 'PATCH',
        body: JSON.stringify({
          text: 'Updated comment',
        }),
      })

      const response = await updateComment(request, { params: Promise.resolve({ id: 'comment1' }) })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.text).toBe('Updated comment')
    })

    it('returns 403 when trying to update someone elses comment', async () => {
      const { prisma } = await import('@/lib/prisma')

      mockAuth.mockResolvedValue({
        user: { id: 'user1', email: 'test@example.com' },
      } as any)

      vi.mocked(prisma.comment.findUnique).mockResolvedValue({
        id: 'comment1',
        authorId: 'user2', // Different user
        deletedAt: null,
      } as any)

      const request = new NextRequest('http://localhost/api/comments/comment1', {
        method: 'PATCH',
        body: JSON.stringify({
          text: 'Updated comment',
        }),
      })

      const response = await updateComment(request, { params: Promise.resolve({ id: 'comment1' }) })

      expect(response.status).toBe(403)
    })
  })

  describe('DELETE /api/comments/[id]', () => {
    it('soft deletes own comment', async () => {
      const { prisma } = await import('@/lib/prisma')

      mockAuth.mockResolvedValue({
        user: { id: 'user1', email: 'test@example.com' },
      } as any)

      vi.mocked(prisma.comment.findUnique).mockResolvedValue({
        id: 'comment1',
        authorId: 'user1',
        deletedAt: null,
      } as any)

      vi.mocked(prisma.user.findUnique).mockResolvedValue({
        id: 'user1',
      } as any)

      vi.mocked(prisma.comment.update).mockResolvedValue({} as any)

      const request = new NextRequest('http://localhost/api/comments/comment1', {
        method: 'DELETE',
      })

      const response = await deleteComment(request, { params: Promise.resolve({ id: 'comment1' }) })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.success).toBe(true)
      expect(prisma.comment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'comment1' },
          data: expect.objectContaining({
            deletedAt: expect.any(Date),
          }),
        })
      )
    })

    it('allows admin to delete any comment', async () => {
      const { prisma } = await import('@/lib/prisma')

      mockAuth.mockResolvedValue({
        user: { id: 'admin1', email: 'admin@example.com', role: 'ADMIN' },
      } as any)

      vi.mocked(prisma.comment.findUnique).mockResolvedValue({
        id: 'comment1',
        authorId: 'user2', // Different user
        deletedAt: null,
      } as any)

      vi.mocked(prisma.comment.update).mockResolvedValue({} as any)

      const request = new NextRequest('http://localhost/api/comments/comment1', {
        method: 'DELETE',
      })

      const response = await deleteComment(request, { params: Promise.resolve({ id: 'comment1' }) })

      expect(response.status).toBe(200)
    })

    it('allows RESOLVER to delete any comment', async () => {
      const { prisma } = await import('@/lib/prisma')

      mockAuth.mockResolvedValue({
        user: { id: 'resolver1', email: 'resolver@example.com', role: 'RESOLVER' },
      } as any)

      vi.mocked(prisma.comment.findUnique).mockResolvedValue({
        id: 'comment1',
        authorId: 'user2', // Different user - resolver can still delete
        deletedAt: null,
      } as any)

      vi.mocked(prisma.comment.update).mockResolvedValue({} as any)

      const request = new NextRequest('http://localhost/api/comments/comment1', {
        method: 'DELETE',
      })

      const response = await deleteComment(request, { params: Promise.resolve({ id: 'comment1' }) })

      expect(response.status).toBe(200)
      expect(prisma.comment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'comment1' },
          data: expect.objectContaining({
            deletedAt: expect.any(Date),
          }),
        })
      )
    })
  })

  describe('POST /api/comments/[id]/react', () => {
    it('adds a reaction to a comment', async () => {
      const { prisma } = await import('@/lib/prisma')

      mockAuth.mockResolvedValue({
        user: { id: 'user1', email: 'test@example.com' },
      } as any)

      vi.mocked(prisma.comment.findUnique).mockResolvedValue({
        deletedAt: null,
        prediction: { isPublic: true, status: 'ACTIVE', authorId: 'author1' },
      } as any)

      vi.mocked(prisma.commentReaction.upsert).mockResolvedValue({
        id: 'reaction1',
        userId: 'user1',
        commentId: 'comment1',
        type: 'LIKE',
        createdAt: new Date(),
        user: {
          id: 'user1',
          name: 'Test User',
          username: 'testuser',
        },
      } as any)

      const request = new NextRequest('http://localhost/api/comments/comment1/react', {
        method: 'POST',
        body: JSON.stringify({
          type: 'LIKE',
        }),
      })

      const response = await addReaction(request, { params: Promise.resolve({ id: 'comment1' }) })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.type).toBe('LIKE')
    })

    it('returns 401 when not authenticated', async () => {
      mockAuth.mockResolvedValue(null)

      const request = new NextRequest('http://localhost/api/comments/comment1/react', {
        method: 'POST',
        body: JSON.stringify({
          type: 'LIKE',
        }),
      })

      const response = await addReaction(request, { params: Promise.resolve({ id: 'comment1' }) })

      expect(response.status).toBe(401)
    })
  })

  describe('POST /api/comments/[id]/react — visibility rule', () => {
    const forecast = { isPublic: true, status: 'ACTIVE', authorId: 'author-1' }
    const sessions = {
      'another user': { user: { id: 'other-1', role: 'USER' } },
      owner: { user: { id: 'author-1', role: 'USER' } },
      admin: { user: { id: 'admin-1', role: 'ADMIN' } },
      approver: { user: { id: 'approver-1', role: 'APPROVER' } },
    }
    const react = () =>
      addReaction(
        new NextRequest('http://localhost/api/comments/comment1/react', {
          method: 'POST',
          body: JSON.stringify({ type: 'LIKE' }),
        }),
        { params: Promise.resolve({ id: 'comment1' }) },
      )

    beforeEach(async () => {
      const { prisma } = await import('@/lib/prisma')
      vi.mocked(prisma.commentReaction.upsert).mockResolvedValue({ id: 'reaction1', type: 'LIKE' } as any)
    })

    it("reads the comment's deletion time and its forecast's visibility fields", async () => {
      const { prisma } = await import('@/lib/prisma')
      mockAuth.mockResolvedValue(sessions['another user'])
      vi.mocked(prisma.comment.findUnique).mockResolvedValue({ deletedAt: null, prediction: forecast } as any)
      await react()
      expect(prisma.comment.findUnique).toHaveBeenCalledWith({
        where: { id: 'comment1' },
        select: { deletedAt: true, prediction: { select: { isPublic: true, status: true, authorId: true } } },
      })
    })

    it('is a 404 for an unknown or deleted comment', async () => {
      const { prisma } = await import('@/lib/prisma')
      mockAuth.mockResolvedValue(sessions.owner)
      vi.mocked(prisma.comment.findUnique).mockResolvedValue(null)
      expect((await react()).status).toBe(404)
      vi.mocked(prisma.comment.findUnique).mockResolvedValue({ deletedAt: new Date(), prediction: forecast } as any)
      expect((await react()).status).toBe(404)
      expect(prisma.commentReaction.upsert).not.toHaveBeenCalled()
    })

    it('accepts a reaction on a comment on no forecast', async () => {
      const { prisma } = await import('@/lib/prisma')
      mockAuth.mockResolvedValue(sessions['another user'])
      vi.mocked(prisma.comment.findUnique).mockResolvedValue({ deletedAt: null, prediction: null } as any)
      expect((await react()).status).toBe(200)
    })

    describe.each([
      ['a draft', { status: 'DRAFT' }],
      ['a pending-approval forecast', { status: 'PENDING_APPROVAL' }],
      ['an unlisted forecast', { isPublic: false }],
    ])('a comment on %s', (_label, overrides) => {
      it('is a 404 for another user, the same as an unknown comment', async () => {
        const { prisma } = await import('@/lib/prisma')
        mockAuth.mockResolvedValue(sessions['another user'])
        vi.mocked(prisma.comment.findUnique).mockResolvedValue(null)
        const unknown = await react()
        vi.mocked(prisma.comment.findUnique).mockResolvedValue({ deletedAt: null, prediction: { ...forecast, ...overrides } } as any)
        const res = await react()

        expect(res.status).toBe(404)
        expect(await res.json()).toEqual(await unknown.json())
        expect(prisma.commentReaction.upsert).not.toHaveBeenCalled()
      })

      it.each(['owner', 'admin', 'approver'] as const)('accepts the reaction from the %s', async (who) => {
        const { prisma } = await import('@/lib/prisma')
        mockAuth.mockResolvedValue(sessions[who])
        vi.mocked(prisma.comment.findUnique).mockResolvedValue({ deletedAt: null, prediction: { ...forecast, ...overrides } } as any)
        const res = await react()
        expect(res.status).toBe(200)
        expect(prisma.commentReaction.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ where: { userId_commentId: { userId: sessions[who].user.id, commentId: 'comment1' } } }),
        )
      })
    })
  })

  describe('DELETE /api/comments/[id]/react', () => {
    it('removes a reaction from a comment', async () => {
      const { prisma } = await import('@/lib/prisma')

      mockAuth.mockResolvedValue({
        user: { id: 'user1', email: 'test@example.com' },
      } as any)

      vi.mocked(prisma.commentReaction.deleteMany).mockResolvedValue({ count: 1 } as any)

      const request = new NextRequest('http://localhost/api/comments/comment1/react', {
        method: 'DELETE',
      })

      const response = await removeReaction(request, { params: Promise.resolve({ id: 'comment1' }) })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.success).toBe(true)
    })
  })
})
