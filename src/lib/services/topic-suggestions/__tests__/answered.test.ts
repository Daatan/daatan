import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/prisma', () => ({ prisma: { prediction: { findMany: vi.fn(), updateMany: vi.fn() } } }))
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }))
vi.mock('@/lib/capabilities', () => ({ aiResearchEnabled: vi.fn() }))
vi.mock('@/lib/services/resolutionResearch', () => ({ runResolutionResearch: vi.fn() }))
vi.mock('@/lib/services/telegram', () => ({ notifyTopicDraftAnswered: vi.fn() }))
vi.mock('../drafts', () => ({ TOPIC_DRAFT_SOURCE: 'topic_suggestion' }))

import { prisma } from '@/lib/prisma'
import { aiResearchEnabled } from '@/lib/capabilities'
import { runResolutionResearch } from '@/lib/services/resolutionResearch'
import { notifyTopicDraftAnswered } from '@/lib/services/telegram'
import { ANSWERED_DRAFT_NOTE, CHECK_BUDGET_MS, removeAnsweredTopicDrafts } from '../answered'

const draft = (id: string) => ({
  id,
  slug: id,
  authorId: 'daatan',
  claimText: `Q ${id}`,
  outcomeType: 'BINARY',
  resolutionRules: `R ${id}`,
  publishedAt: null,
  createdAt: new Date('2026-12-17T10:00:00.000Z'),
  resolveByDatetime: new Date('2027-03-31T23:59:59.000Z'),
  options: [],
})
const verdict = (outcome: string, retrievedLinks: string[] = ['https://a.com/1']) => ({
  outcome,
  reasoning: 'Listed on 2026-11-23.',
  evidenceLinks: ['https://a.com/1'],
  retrievedLinks,
})
const waiting = (...ids: string[]) => vi.mocked(prisma.prediction.findMany).mockResolvedValueOnce(ids.map(draft) as never)
/** One verdict (or error) per draft id. */
const verdicts = (byId: Record<string, unknown>) =>
  vi.mocked(runResolutionResearch).mockImplementation((async (d: { id: string }) => {
    const v = byId[d.id]
    if (v instanceof Error) throw v
    return v
  }) as never)

describe('removeAnsweredTopicDrafts (daatan#2620)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(aiResearchEnabled).mockReturnValue(true)
    vi.mocked(prisma.prediction.updateMany).mockResolvedValue({ count: 1 })
  })
  afterEach(() => vi.useRealTimers())

  it('voids a draft whose answer is known, with its own note and the articles, and tells the channel', async () => {
    waiting('p1')
    verdicts({ p1: verdict('correct') })
    const out = await removeAnsweredTopicDrafts({ apply: true })

    expect(prisma.prediction.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { source: 'topic_suggestion', status: 'PENDING_APPROVAL', resolutionNote: null }, orderBy: { id: 'asc' } }),
    )
    expect(runResolutionResearch).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), { userId: 'daatan', source: 'topic-draft-check' })
    expect(prisma.prediction.updateMany).toHaveBeenCalledWith({
      where: { id: 'p1', status: 'PENDING_APPROVAL', claimText: 'Q p1', resolutionRules: 'R p1', resolveByDatetime: draft('p1').resolveByDatetime },
      data: {
        status: 'VOID',
        resolutionOutcome: 'void',
        resolvedAt: expect.any(Date),
        resolutionNote: `${ANSWERED_DRAFT_NOTE} (yes). Listed on 2026-11-23.`,
        evidenceLinks: ['https://a.com/1'],
      },
    })
    expect(notifyTopicDraftAnswered).toHaveBeenCalledTimes(1)
    expect(out).toMatchObject({ checked: 1, answered: [{ id: 'p1', outcome: 'correct' }], unsupported: [], failed: [], next: null })
  })

  it('removes a question that can no longer come true, and says so', async () => {
    waiting('p1')
    verdicts({ p1: verdict('wrong') })
    await removeAnsweredTopicDrafts({ apply: true })
    expect(vi.mocked(prisma.prediction.updateMany).mock.calls[0][0].data.resolutionNote).toContain('(no)')
  })

  it('keeps an open draft and one that cannot be judged', async () => {
    waiting('p1', 'p2')
    verdicts({ p1: verdict('unresolvable'), p2: verdict('void') })
    const out = await removeAnsweredTopicDrafts({ apply: true })
    expect(prisma.prediction.updateMany).not.toHaveBeenCalled()
    expect(out).toMatchObject({ checked: 2, answered: [], unsupported: [], failed: [] })
  })

  it('keeps a draft when the verdict cites no article the search returned', async () => {
    waiting('p1')
    verdicts({ p1: verdict('correct', []) })
    const out = await removeAnsweredTopicDrafts({ apply: true })
    expect(prisma.prediction.updateMany).not.toHaveBeenCalled()
    expect(notifyTopicDraftAnswered).not.toHaveBeenCalled()
    expect(out.unsupported).toEqual([{ id: 'p1', claimText: 'Q p1', outcome: 'correct' }])
  })

  it('keeps a draft whose check failed and goes on with the others', async () => {
    waiting('p1', 'p2')
    verdicts({ p1: new Error('vertex down'), p2: verdict('correct') })
    const out = await removeAnsweredTopicDrafts({ apply: true })
    expect(out.failed).toEqual([{ id: 'p1', claimText: 'Q p1', error: 'vertex down' }])
    expect(out.answered.map((a) => a.id)).toEqual(['p2'])
  })

  it('says nothing about a draft approved or edited during the check', async () => {
    waiting('p1')
    verdicts({ p1: verdict('correct') })
    vi.mocked(prisma.prediction.updateMany).mockResolvedValueOnce({ count: 0 })
    const out = await removeAnsweredTopicDrafts({ apply: true })
    expect(notifyTopicDraftAnswered).not.toHaveBeenCalled()
    expect(out.answered).toEqual([])
  })

  it('a dry run lists what apply would remove and writes nothing', async () => {
    waiting('p1')
    verdicts({ p1: verdict('correct') })
    const out = await removeAnsweredTopicDrafts({ apply: false })
    expect(out.answered.map((a) => a.id)).toEqual(['p1'])
    expect(prisma.prediction.updateMany).not.toHaveBeenCalled()
    expect(notifyTopicDraftAnswered).not.toHaveBeenCalled()
  })

  it('stops inside its time budget and returns the cursor for the rest', async () => {
    vi.useFakeTimers()
    const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']
    waiting(...ids)
    // 35 s a check, two at a time: the third round would start at 70 s, with 35 s left.
    vi.mocked(runResolutionResearch).mockImplementation(
      (() => new Promise((r) => setTimeout(() => r(verdict('unresolvable')), 35_000))) as never,
    )
    const pending = removeAnsweredTopicDrafts({ apply: true })
    await vi.advanceTimersByTimeAsync(CHECK_BUDGET_MS)
    expect(await pending).toMatchObject({ checked: 4, next: 'p4' })

    waiting('p5', 'p6', 'p7')
    const rest = removeAnsweredTopicDrafts({ apply: true, after: 'p4' })
    await vi.advanceTimersByTimeAsync(CHECK_BUDGET_MS)
    expect(await rest).toMatchObject({ checked: 3, next: null })
    expect(vi.mocked(prisma.prediction.findMany).mock.calls[1][0]?.where).toMatchObject({ id: { gt: 'p4' } })
  })

  it('gives up on a check that outlasts the budget and leaves the draft, even if a verdict comes later', async () => {
    vi.useFakeTimers()
    waiting('p1')
    vi.mocked(runResolutionResearch).mockImplementation(
      (() => new Promise((r) => setTimeout(() => r(verdict('correct')), CHECK_BUDGET_MS + 10_000))) as never,
    )
    const pending = removeAnsweredTopicDrafts({ apply: true })
    await vi.advanceTimersByTimeAsync(CHECK_BUDGET_MS + 20_000)
    expect((await pending).failed).toEqual([{ id: 'p1', claimText: 'Q p1', error: 'no verdict in 105 s' }])
    expect(prisma.prediction.updateMany).not.toHaveBeenCalled()
  })

  it('does nothing where AI research is off', async () => {
    vi.mocked(aiResearchEnabled).mockReturnValue(false)
    expect(await removeAnsweredTopicDrafts({ apply: true })).toMatchObject({ checked: 0, next: null })
    expect(prisma.prediction.findMany).not.toHaveBeenCalled()
  })
})
