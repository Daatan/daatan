/**
 * @jest-environment node
 * Test suite for bot forecast approval and rejection workflows.
 * Covers status transitions, staking, Telegram notifications, and rejection tracking.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Prisma } from '@prisma/client'
import { NextRequest } from 'next/server'

// ─── Mocks ────────────────────────────────────────────────────────────────

const { mockAuth } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/auth', () => ({ authOptions: {} }))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

const mockSendChannelNotification = vi.fn()
vi.mock('@/lib/services/telegram', () => ({
  notifyBotForecastApproved: vi.fn(),
  notifyBotForecastRejected: vi.fn(),
  notifyServerError: vi.fn(),
  notifySecurityError: vi.fn(),
}))

vi.mock('@/lib/services/commitment', () => ({
  createCommitment: vi.fn(),
}))

vi.mock('@/lib/services/topic-suggestions/drafts', () => ({
  TOPIC_DRAFT_SOURCE: 'topic_suggestion',
  prepareTopicDraftApproval: vi.fn().mockResolvedValue(undefined),
  runTopicDraftFollowUps: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    retroSimulation: {
      findUnique: vi.fn(),
    },
    botConfig: {
      findUnique: vi.fn(),
    },
    botRejectedTopic: {
      create: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}))

// ─── Test Fixtures ────────────────────────────────────────────────────────

const APPROVER_SESSION = {
  user: {
    id: 'approver-1',
    email: 'approver@daatan.test',
    role: 'ADMIN',
    rs: 100,
  },
}

const APPROVER_USER = {
  id: 'approver-1',
  name: 'Alice Admin',
  username: 'alice_admin',
}

const BOT_AUTHOR = {
  id: 'bot-user-1',
  name: 'CryptoBot',
  username: 'cryptobot_b',
  isBot: true,
}

function makeBotPrediction(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'pred-1',
    claimText: '🤖 Bitcoin will reach $100k by Dec 2026',
    detailsText: 'Based on historical growth patterns...',
    status: 'PENDING_APPROVAL',
    publishedAt: null,
    resolvedAt: null,
    resolutionOutcome: null,
    resolutionNote: null,
    sentiment: 'positive',
    confidence: 75,
    extractedEntities: ['Bitcoin', 'USD'],
    consensusLine: 'Based on 4 sources, 72% indicate upward pressure',
    sourceSummary: 'Multiple financial sources report bullish sentiment',
    author: BOT_AUTHOR,
    ...overrides,
  }
}

function makeBotConfig(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'bot-config-1',
    userId: 'bot-user-1',
    stakeMin: 50,
    stakeMax: 150,
    requireApprovalForForecasts: true,
    ...overrides,
  }
}

// ─── POST /api/forecasts/[id]/approve ──────────────────────────────────────

describe('POST /api/forecasts/[id]/approve', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns 401 when not authenticated', async () => {
    const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
    mockAuth.mockResolvedValue(null)

    const req = new NextRequest('http://localhost/api/forecasts/pred-1/approve', { method: 'POST' })
    const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

    expect(res.status).toBe(401)
  })

  it('returns 404 when forecast does not exist', async () => {
    const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
    const { prisma } = await import('@/lib/prisma')
    mockAuth.mockResolvedValue(APPROVER_SESSION)
    vi.mocked(prisma.prediction.findFirst).mockResolvedValue(null)

    const req = new NextRequest('http://localhost/api/forecasts/nonexistent/approve', { method: 'POST' })
    const res = await POST(req, { params: Promise.resolve({ id: 'nonexistent' }) })

    expect(res.status).toBe(404)
    expect(await res.json()).toHaveProperty('error')
  })

  it('returns 400 when forecast is not by a bot', async () => {
    const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
    const { prisma } = await import('@/lib/prisma')
    mockAuth.mockResolvedValue(APPROVER_SESSION)

    const humanPrediction = makeBotPrediction({
      author: { ...BOT_AUTHOR, isBot: false },
    })
    vi.mocked(prisma.prediction.findFirst).mockResolvedValue(humanPrediction as any)

    const req = new NextRequest('http://localhost/api/forecasts/pred-1/approve', { method: 'POST' })
    const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

    expect(res.status).toBe(400)
    expect(await res.json()).toHaveProperty('error')
  })

  it('returns 409 when the rules name another deadline than the resolution date (daatan#2734)', async () => {
    const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
    const { prisma } = await import('@/lib/prisma')
    mockAuth.mockResolvedValue(APPROVER_SESSION)
    vi.mocked(prisma.prediction.findFirst).mockResolvedValue(makeBotPrediction({
      resolveByDatetime: new Date('2099-12-31T23:59:59Z'),
      resolutionRules: 'Resolves YES if it happens by December 31, 2098.',
    }) as any)

    const req = new NextRequest('http://localhost/api/forecasts/pred-1/approve', { method: 'POST' })
    const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

    expect(res.status).toBe(409)
    expect(prisma.prediction.update).not.toHaveBeenCalled()
  })

  it('returns 400 when forecast is not PENDING_APPROVAL', async () => {
    const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
    const { prisma } = await import('@/lib/prisma')
    mockAuth.mockResolvedValue(APPROVER_SESSION)

    const activePrediction = makeBotPrediction({ status: 'ACTIVE' })
    vi.mocked(prisma.prediction.findFirst).mockResolvedValueOnce(activePrediction as any)

    const req = new NextRequest('http://localhost/api/forecasts/pred-1/approve', { method: 'POST' })
    const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

    expect(res.status).toBe(400)
    expect(await res.json()).toHaveProperty('error')
  })

  it('transitions status from PENDING_APPROVAL to ACTIVE and sets publishedAt', async () => {
    const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
    const { prisma } = await import('@/lib/prisma')
    mockAuth.mockResolvedValue(APPROVER_SESSION)

    const pending = makeBotPrediction()
    const approved = { ...pending, status: 'ACTIVE', publishedAt: new Date() }

    vi.mocked(prisma.prediction.findFirst)
      .mockResolvedValueOnce(pending as any)
      .mockResolvedValueOnce(approved as any)
    vi.mocked(prisma.prediction.update).mockResolvedValue(approved as any)
    vi.mocked(prisma.botConfig.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.user.findUnique).mockResolvedValue(APPROVER_USER as any)

    const req = new NextRequest('http://localhost/api/forecasts/pred-1/approve', { method: 'POST' })
    const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })
    const data = await res.json()

    expect(res.status).toBe(200)
    expect(data.status).toBe('ACTIVE')
    expect(data.publishedAt).toBeDefined()
    expect(prisma.prediction.update).toHaveBeenCalledWith({
      where: { id: 'pred-1' },
      data: {
        status: 'ACTIVE',
        publishedAt: expect.any(Date),
        // Left on a draft that was voided and then put back in the queue (daatan#2620).
        resolutionOutcome: null,
        resolvedAt: null,
        resolutionNote: null,
        evidenceLinks: Prisma.DbNull,
      },
      include: expect.any(Object),
    })
  })


  describe('topic draft (daatan#2308)', () => {
    const DAATAN = { id: 'daatan-user', name: 'Daatan', username: 'daatan', isBot: true }

    beforeEach(async () => {
      const { prisma } = await import('@/lib/prisma')
      vi.mocked(prisma.prediction.findFirst).mockReset()
      vi.mocked(prisma.retroSimulation.findUnique).mockResolvedValue(null)
      vi.mocked(prisma.botConfig.findUnique).mockResolvedValue(null)
      vi.mocked(prisma.user.findUnique).mockResolvedValue(APPROVER_USER as any)
    })

    it('makes it public before publishing, runs the follow-ups after, and stakes nothing', async () => {
      const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
      const { prisma } = await import('@/lib/prisma')
      const { createCommitment } = await import('@/lib/services/commitment')
      const { notifyBotForecastApproved } = await import('@/lib/services/telegram')
      const { prepareTopicDraftApproval, runTopicDraftFollowUps } = await import('@/lib/services/topic-suggestions/drafts')
      mockAuth.mockResolvedValue(APPROVER_SESSION)

      const pending = makeBotPrediction({ source: 'topic_suggestion', isPublic: false, author: DAATAN, resolveByDatetime: new Date(Date.now() + 30 * 86_400_000) })
      const approved = { ...pending, status: 'ACTIVE', isPublic: true, publishedAt: new Date() }
      vi.mocked(prisma.prediction.findFirst).mockResolvedValueOnce(pending as any)
      vi.mocked(prisma.prediction.update).mockResolvedValue(approved as any)

      const req = new NextRequest('http://localhost/api/forecasts/pred-1/approve', { method: 'POST' })
      const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

      expect(res.status).toBe(200)
      expect(prepareTopicDraftApproval).toHaveBeenCalledWith('pred-1', 'approver-1')
      expect(runTopicDraftFollowUps).toHaveBeenCalledWith('pred-1')
      const prepared = vi.mocked(prepareTopicDraftApproval).mock.invocationCallOrder[0]
      const published = vi.mocked(prisma.prediction.update).mock.invocationCallOrder[0]
      const followed = vi.mocked(runTopicDraftFollowUps).mock.invocationCallOrder[0]
      expect(prepared).toBeLessThan(published)
      expect(published).toBeLessThan(followed)
      expect(createCommitment).not.toHaveBeenCalled()
      expect(notifyBotForecastApproved).toHaveBeenCalled()
    })

    it('refuses a topic draft whose deadline has passed, and changes nothing', async () => {
      const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
      const { prisma } = await import('@/lib/prisma')
      const { prepareTopicDraftApproval, runTopicDraftFollowUps } = await import('@/lib/services/topic-suggestions/drafts')
      mockAuth.mockResolvedValue(APPROVER_SESSION)

      const pending = makeBotPrediction({ source: 'topic_suggestion', isPublic: false, author: DAATAN, resolveByDatetime: new Date(Date.now() - 60_000) })
      vi.mocked(prisma.prediction.findFirst).mockResolvedValueOnce(pending as any)
      vi.mocked(prisma.prediction.update).mockClear()

      const req = new NextRequest('http://localhost/api/forecasts/pred-1/approve', { method: 'POST' })
      const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

      expect(res.status).toBe(409)
      expect((await res.json()).error).toMatch(/deadline has passed/)
      expect(prepareTopicDraftApproval).not.toHaveBeenCalled()
      expect(prisma.prediction.update).not.toHaveBeenCalled()
      expect(runTopicDraftFollowUps).not.toHaveBeenCalled()
    })

    it('leaves a bot draft out of the topic steps', async () => {
      const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
      const { prisma } = await import('@/lib/prisma')
      const { prepareTopicDraftApproval, runTopicDraftFollowUps } = await import('@/lib/services/topic-suggestions/drafts')
      mockAuth.mockResolvedValue(APPROVER_SESSION)

      const pending = makeBotPrediction({ source: 'bot' })
      vi.mocked(prisma.prediction.findFirst).mockResolvedValueOnce(pending as any)
      vi.mocked(prisma.prediction.update).mockResolvedValue({ ...pending, status: 'ACTIVE' } as any)

      const req = new NextRequest('http://localhost/api/forecasts/pred-1/approve', { method: 'POST' })
      await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

      expect(prepareTopicDraftApproval).not.toHaveBeenCalled()
      expect(runTopicDraftFollowUps).not.toHaveBeenCalled()
    })
  })

  describe('retro simulation (daatan#2217)', () => {
    const RETRO = {
      predictionId: 'pred-1',
      asOf: new Date('2026-11-08T00:00:00Z'),
      cutoffAt: new Date('2026-11-15T09:00:00Z'),
      outcome: 'correct',
    }

    // clearAllMocks keeps queued Once values and implementations; neither may cross tests here.
    beforeEach(async () => {
      const { prisma } = await import('@/lib/prisma')
      vi.mocked(prisma.prediction.findFirst).mockReset()
    })
    afterEach(async () => {
      const { prisma } = await import('@/lib/prisma')
      vi.mocked(prisma.retroSimulation.findUnique).mockReset()
    })

    it('resolves it to the recorded outcome without publishing, staking or notifying', async () => {
      const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
      const { prisma } = await import('@/lib/prisma')
      const { createCommitment } = await import('@/lib/services/commitment')
      const { notifyBotForecastApproved } = await import('@/lib/services/telegram')
      mockAuth.mockResolvedValue(APPROVER_SESSION)

      vi.mocked(prisma.prediction.findFirst).mockResolvedValueOnce(makeBotPrediction() as any)
      vi.mocked(prisma.retroSimulation.findUnique).mockResolvedValue(RETRO as any)
      vi.mocked(prisma.prediction.updateMany).mockResolvedValue({ count: 1 })
      vi.mocked(prisma.prediction.findUniqueOrThrow).mockResolvedValue(
        { id: 'pred-1', slug: null, status: 'RESOLVED_CORRECT' } as any,
      )

      const req = new NextRequest('http://localhost/api/forecasts/pred-1/approve', { method: 'POST' })
      const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

      expect(res.status).toBe(200)
      expect((await res.json()).status).toBe('RESOLVED_CORRECT')
      expect(prisma.prediction.updateMany).toHaveBeenCalledWith({
        where: { id: 'pred-1', status: 'PENDING_APPROVAL' },
        data: expect.objectContaining({
          status: 'RESOLVED_CORRECT',
          isPublic: false,
          resolutionOutcome: 'correct',
          resolvedById: 'approver-1',
          resolvedAt: expect.any(Date),
        }),
      })
      expect(prisma.prediction.update).not.toHaveBeenCalled()
      expect(createCommitment).not.toHaveBeenCalled()
      expect(notifyBotForecastApproved).not.toHaveBeenCalled()
    })

    it('resolves a recorded NO as RESOLVED_WRONG', async () => {
      const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
      const { prisma } = await import('@/lib/prisma')
      mockAuth.mockResolvedValue(APPROVER_SESSION)

      vi.mocked(prisma.prediction.findFirst).mockResolvedValueOnce(makeBotPrediction() as any)
      vi.mocked(prisma.retroSimulation.findUnique).mockResolvedValue({ ...RETRO, outcome: 'wrong' } as any)
      vi.mocked(prisma.prediction.updateMany).mockResolvedValue({ count: 1 })
      vi.mocked(prisma.prediction.findUniqueOrThrow).mockResolvedValue(
        { id: 'pred-1', slug: null, status: 'RESOLVED_WRONG' } as any,
      )

      const req = new NextRequest('http://localhost/api/forecasts/pred-1/approve', { method: 'POST' })
      await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

      expect(prisma.prediction.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ status: 'RESOLVED_WRONG', resolutionOutcome: 'wrong' }),
      }))
    })

    it('returns 400 when a concurrent approve/reject already moved it', async () => {
      const { POST } = await import('@/app/api/forecasts/[id]/approve/route')
      const { prisma } = await import('@/lib/prisma')
      mockAuth.mockResolvedValue(APPROVER_SESSION)

      vi.mocked(prisma.prediction.findFirst).mockResolvedValueOnce(makeBotPrediction() as any)
      vi.mocked(prisma.retroSimulation.findUnique).mockResolvedValue(RETRO as any)
      vi.mocked(prisma.prediction.updateMany).mockResolvedValue({ count: 0 })

      const req = new NextRequest('http://localhost/api/forecasts/pred-1/approve', { method: 'POST' })
      const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

      expect(res.status).toBe(400)
      expect(prisma.prediction.findUniqueOrThrow).not.toHaveBeenCalled()
    })
  })
})

// ─── POST /api/forecasts/[id]/reject ───────────────────────────────────────

describe('POST /api/forecasts/[id]/reject', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns 401 when not authenticated', async () => {
    const { POST } = await import('@/app/api/forecasts/[id]/reject/route')
    mockAuth.mockResolvedValue(null)

    const req = new NextRequest('http://localhost/api/forecasts/pred-1/reject', {
      method: 'POST',
      body: JSON.stringify({ keywords: [], description: '' }),
    })
    const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

    expect(res.status).toBe(401)
  })

  it('returns 400 when forecast is not by a bot', async () => {
    const { POST } = await import('@/app/api/forecasts/[id]/reject/route')
    const { prisma } = await import('@/lib/prisma')
    mockAuth.mockResolvedValue(APPROVER_SESSION)

    const humanPrediction = makeBotPrediction({
      author: { ...BOT_AUTHOR, isBot: false },
    })
    vi.mocked(prisma.prediction.findFirst).mockResolvedValue(humanPrediction as any)

    const req = new NextRequest('http://localhost/api/forecasts/pred-1/reject', {
      method: 'POST',
      body: JSON.stringify({ keywords: [], description: '' }),
    })
    const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })

    expect(res.status).toBe(400)
  })






  it('returns response with success=true and prediction data', async () => {
    const { POST } = await import('@/app/api/forecasts/[id]/reject/route')
    const { prisma } = await import('@/lib/prisma')
    mockAuth.mockResolvedValue(APPROVER_SESSION)

    const pending = makeBotPrediction()
    const rejected = { ...pending, status: 'VOID', resolutionOutcome: 'void' }

    vi.mocked(prisma.prediction.findFirst).mockResolvedValueOnce(pending as any)
    vi.mocked(prisma.prediction.update).mockResolvedValue(rejected as any)
    vi.mocked(prisma.botConfig.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.user.findUnique).mockResolvedValue(APPROVER_USER as any)

    const req = new NextRequest('http://localhost/api/forecasts/pred-1/reject', {
      method: 'POST',
      body: JSON.stringify({ keywords: [], description: '' }),
    })
    const res = await POST(req, { params: Promise.resolve({ id: 'pred-1' }) })
    const data = await res.json()

    expect(data.success).toBe(true)
    expect(data.prediction).toBeDefined()
    expect(data.message).toContain('rejected')
  })
})
