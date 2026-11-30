import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/prisma', () => ({
  prisma: { prediction: { findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() } },
}))
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }))
vi.mock('@/lib/services/daatan-author', () => ({ getOrCreateDaatanUser: vi.fn() }))
vi.mock('@/lib/services/embedding', () => ({ embedAndStoreForecast: vi.fn() }))
vi.mock('@/lib/llm/headline', () => ({ generateAndStoreHeadline: vi.fn() }))
vi.mock('@/lib/services/temporal-classifier', () => ({ classifyAndStoreTemporal: vi.fn() }))
vi.mock('@/lib/services/creation-estimate', () => ({ scheduleCreationEstimate: vi.fn() }))
vi.mock('@/lib/services/bornTrueCheck', () => ({ scheduleBornTrueCheck: vi.fn() }))
vi.mock('@/lib/services/translation', () => ({ translatePredictionToAllLocales: vi.fn() }))
vi.mock('@/lib/utils/retry', () => ({ withRetry: (fn: () => Promise<unknown>) => fn() }))

import { prisma } from '@/lib/prisma'
import { getOrCreateDaatanUser } from '@/lib/services/daatan-author'
import { embedAndStoreForecast } from '@/lib/services/embedding'
import { generateAndStoreHeadline } from '@/lib/llm/headline'
import { classifyAndStoreTemporal } from '@/lib/services/temporal-classifier'
import { scheduleCreationEstimate } from '@/lib/services/creation-estimate'
import { scheduleBornTrueCheck } from '@/lib/services/bornTrueCheck'
import { translatePredictionToAllLocales } from '@/lib/services/translation'
import { MIN_HORIZON_DAYS, type TopicSuggestion } from '../suggest'
import {
  DRAFT_MEMORY_DAYS,
  EXPIRED_DRAFT_NOTE,
  MAX_DRAFTS_SHOWN,
  TOPIC_DRAFT_SOURCE,
  createTopicDrafts,
  expireStaleTopicDrafts,
  expiryCutoff,
  isPendingTopicDraft,
  loadRecentTopicDrafts,
  prepareTopicDraftApproval,
  runTopicDraftFollowUps,
} from '../drafts'

const suggestion = (claimText: string): TopicSuggestion => ({
  story: 'Coalition',
  claimText,
  resolutionRules: 'YES if the agreement is signed by December 6, 2026, per credible news reports. NO otherwise.',
  resolveByDatetime: '2026-12-06T23:59:59.000Z',
  reason: 'The talks resumed this week.',
  sources: 3,
  urls: ['https://a.com/1'],
})

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('createTopicDrafts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getOrCreateDaatanUser).mockResolvedValue({ id: 'daatan' })
    vi.mocked(prisma.prediction.findMany).mockResolvedValue([] as never)
    vi.mocked(embedAndStoreForecast).mockResolvedValue()
  })

  it('saves each suggestion as a private PENDING_APPROVAL draft by the Daatan account', async () => {
    vi.mocked(prisma.prediction.create).mockResolvedValueOnce({ id: 'p1', slug: 'yashar-and-likud-will-sign' } as never)
    const out = await createTopicDrafts([suggestion('Yashar and Likud will sign a coalition agreement by December 6, 2026.')])

    expect(prisma.prediction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        authorId: 'daatan',
        claimText: 'Yashar and Likud will sign a coalition agreement by December 6, 2026.',
        outcomeType: 'BINARY',
        resolutionRules: expect.stringContaining('YES if the agreement is signed'),
        resolveByDatetime: new Date('2026-12-06T23:59:59.000Z'),
        source: TOPIC_DRAFT_SOURCE,
        status: 'PENDING_APPROVAL',
        isPublic: false,
      }),
      select: { id: true, slug: true },
    })
    expect(embedAndStoreForecast).toHaveBeenCalledWith('p1', 'Yashar and Likud will sign a coalition agreement by December 6, 2026.')
    expect(out).toEqual({
      drafts: [{ id: 'p1', slug: 'yashar-and-likud-will-sign', story: 'Coalition', claimText: 'Yashar and Likud will sign a coalition agreement by December 6, 2026.', resolveByDatetime: '2026-12-06T23:59:59.000Z' }],
      errors: [],
    })
  })

  it('takes the next free slug', async () => {
    vi.mocked(prisma.prediction.findMany).mockResolvedValueOnce([{ slug: 'eisenkot-will-ask-for-an-extension' }] as never)
    vi.mocked(prisma.prediction.create).mockResolvedValueOnce({ id: 'p1', slug: 'x' } as never)
    await createTopicDrafts([suggestion('Eisenkot will ask for an extension')])
    const data = vi.mocked(prisma.prediction.create).mock.calls[0][0].data
    expect(data.slug).not.toBe('eisenkot-will-ask-for-an-extension')
    expect(data.slug).toMatch(/^eisenkot-will-ask-for-an-extension-/)
  })

  it('keeps going after one failed write and reports it', async () => {
    vi.mocked(prisma.prediction.create)
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce({ id: 'p2', slug: 'b' } as never)
    const out = await createTopicDrafts([suggestion('A will happen by December 6, 2026.'), suggestion('B will happen by December 6, 2026.')])
    expect(out.drafts.map((d) => d.id)).toEqual(['p2'])
    expect(out.errors).toEqual([{ claimText: 'A will happen by December 6, 2026.', error: 'db down' }])
  })

  it('does not fail the draft when the embedding fails', async () => {
    vi.mocked(prisma.prediction.create).mockResolvedValueOnce({ id: 'p1', slug: 'a' } as never)
    vi.mocked(embedAndStoreForecast).mockRejectedValueOnce(new Error('vertex down'))
    const out = await createTopicDrafts([suggestion('A will happen by December 6, 2026.')])
    await flush()
    expect(out.drafts).toHaveLength(1)
  })

  it('writes nothing and looks up no author for no suggestions', async () => {
    expect(await createTopicDrafts([])).toEqual({ drafts: [], errors: [] })
    expect(getOrCreateDaatanUser).not.toHaveBeenCalled()
    expect(prisma.prediction.create).not.toHaveBeenCalled()
  })
})

describe('expireStaleTopicDrafts', () => {
  const now = new Date('2026-12-01T06:03:00.000Z')
  const row = (id: string) => ({ id, claimText: `Q ${id}`, resolveByDatetime: new Date('2026-12-03T23:59:59.000Z') })
  beforeEach(() => vi.clearAllMocks())

  it('voids each pending draft whose deadline is under EXPIRY_HORIZON_DAYS away, guarded on the status', async () => {
    vi.mocked(prisma.prediction.findMany).mockResolvedValueOnce([row('p1')] as never)
    vi.mocked(prisma.prediction.updateMany).mockResolvedValueOnce({ count: 1 })

    expect(await expireStaleTopicDrafts(now)).toEqual([row('p1')])
    expect(prisma.prediction.findMany).toHaveBeenCalledWith({
      where: { source: TOPIC_DRAFT_SOURCE, status: 'PENDING_APPROVAL', resolveByDatetime: { lt: expiryCutoff(now) } },
      select: { id: true, claimText: true, resolveByDatetime: true },
    })
    expect(prisma.prediction.updateMany).toHaveBeenCalledWith({
      where: { id: 'p1', status: 'PENDING_APPROVAL' },
      data: { status: 'VOID', resolutionOutcome: 'void', resolvedAt: now, resolutionNote: EXPIRED_DRAFT_NOTE },
    })
  })

  it('does not report a draft approved between the read and the write', async () => {
    vi.mocked(prisma.prediction.findMany).mockResolvedValueOnce([row('p1'), row('p2')] as never)
    vi.mocked(prisma.prediction.updateMany).mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 })
    expect(await expireStaleTopicDrafts(now)).toEqual([row('p2')])
  })

  it('writes nothing when no draft is stale', async () => {
    vi.mocked(prisma.prediction.findMany).mockResolvedValueOnce([] as never)
    expect(await expireStaleTopicDrafts(now)).toEqual([])
    expect(prisma.prediction.updateMany).not.toHaveBeenCalled()
  })

  it('keeps a draft with the nearest allowed deadline in the queue for four more runs, voids it on the fifth', () => {
    // Drafted by the 06:03 run of day 0, with the nearest deadline that run allows: the end of
    // the day MIN_HORIZON_DAYS out.
    const day0 = new Date('2026-12-01T06:03:00.000Z')
    const deadline = new Date('2026-12-08T23:59:59.000Z')
    expect(deadline.getTime() - day0.getTime()).toBeGreaterThanOrEqual(MIN_HORIZON_DAYS * 86_400_000)
    const runOn = (k: number) => new Date(day0.getTime() + k * 86_400_000)
    for (const k of [1, 2, 3, 4]) expect(deadline < expiryCutoff(runOn(k))).toBe(false)
    expect(deadline < expiryCutoff(runOn(5))).toBe(true)
  })
})

describe('loadRecentTopicDrafts', () => {
  it("reads the run's own drafts of the last DRAFT_MEMORY_DAYS in any status, newest first", async () => {
    vi.mocked(prisma.prediction.findMany).mockResolvedValueOnce([] as never)
    const now = new Date('2026-11-30T06:00:00Z')
    await loadRecentTopicDrafts(now)
    expect(prisma.prediction.findMany).toHaveBeenCalledWith({
      where: { source: TOPIC_DRAFT_SOURCE, createdAt: { gte: new Date(now.getTime() - DRAFT_MEMORY_DAYS * 86_400_000) } },
      select: { id: true, claimText: true, resolveByDatetime: true },
      orderBy: { createdAt: 'desc' },
      take: MAX_DRAFTS_SHOWN,
    })
  })
})

describe('approval', () => {
  beforeEach(() => vi.clearAllMocks())

  it('knows a pending topic draft from an approved one and from other pending forecasts', async () => {
    vi.mocked(prisma.prediction.findUnique)
      .mockResolvedValueOnce({ status: 'PENDING_APPROVAL', source: TOPIC_DRAFT_SOURCE } as never)
      .mockResolvedValueOnce({ status: 'ACTIVE', source: TOPIC_DRAFT_SOURCE } as never)
      .mockResolvedValueOnce({ status: 'PENDING_APPROVAL', source: 'bot' } as never)
      .mockResolvedValueOnce(null)
    expect(await isPendingTopicDraft('p1')).toBe(true)
    expect(await isPendingTopicDraft('p1')).toBe(false)
    expect(await isPendingTopicDraft('p1')).toBe(false)
    expect(await isPendingTopicDraft('p1')).toBe(false)
    expect(prisma.prediction.findUnique).toHaveBeenCalledWith({ where: { id: 'p1' }, select: { status: true, source: true } })
  })

  it('makes the draft public and records the approver as its real creator', async () => {
    await prepareTopicDraftApproval('p1', 'admin-1')
    expect(prisma.prediction.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { isPublic: true, realCreator: { upsert: { create: { userId: 'admin-1' }, update: {} } } },
    })
  })

  it('classifies the approved text, then schedules the estimate; adds a headline, the born-true check and the translations', async () => {
    const row = { id: 'p1', claimText: 'Edited claim by December 6, 2026.', resolveByDatetime: new Date('2026-12-06T23:59:59Z'), outcomeType: 'BINARY', headline: null }
    vi.mocked(prisma.prediction.findUnique).mockResolvedValueOnce(row as never)
    vi.mocked(generateAndStoreHeadline).mockResolvedValue(undefined as never)
    vi.mocked(translatePredictionToAllLocales).mockResolvedValue()
    let classified = false
    vi.mocked(classifyAndStoreTemporal).mockImplementation(async () => {
      classified = true
      return null
    })
    vi.mocked(scheduleCreationEstimate).mockImplementation(() => {
      expect(classified).toBe(true)
    })

    await runTopicDraftFollowUps('p1')
    await flush()

    expect(classifyAndStoreTemporal).toHaveBeenCalledWith(row)
    expect(scheduleCreationEstimate).toHaveBeenCalledWith('p1')
    expect(generateAndStoreHeadline).toHaveBeenCalledWith('p1', 'Edited claim by December 6, 2026.')
    expect(scheduleBornTrueCheck).toHaveBeenCalledWith('p1')
    expect(translatePredictionToAllLocales).toHaveBeenCalledWith('p1')
  })

  it('still schedules the estimate when classification fails, and keeps a headline the edit already wrote', async () => {
    vi.mocked(prisma.prediction.findUnique).mockResolvedValueOnce({ id: 'p1', claimText: 'c', resolveByDatetime: new Date(), outcomeType: 'BINARY', headline: 'Coalition deal' } as never)
    vi.mocked(classifyAndStoreTemporal).mockRejectedValueOnce(new Error('llm down'))
    vi.mocked(scheduleCreationEstimate).mockImplementation(() => {})
    vi.mocked(translatePredictionToAllLocales).mockRejectedValueOnce(new Error('translate down'))
    await runTopicDraftFollowUps('p1')
    await flush()
    expect(scheduleCreationEstimate).toHaveBeenCalledWith('p1')
    expect(generateAndStoreHeadline).not.toHaveBeenCalled()
  })
})
