import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({ prisma: { evidencePoolArticle: { findMany: vi.fn() } } }))
vi.mock('@/lib/llm', () => ({ llmService: { generateContent: vi.fn() } }))
vi.mock('@/lib/services/evidence-pool', () => ({ CURRENT_VERSION_ONLY: { supersededAt: null } }))

import { prisma } from '@/lib/prisma'
import { llmService } from '@/lib/llm'
import { suggestOutcomeTime } from '../outcome-time-suggestion'

const generate = vi.mocked(llmService.generateContent)
const now = new Date('2026-12-27T12:00:00Z')
const forecast = {
  id: 'p1', claimText: 'X will win.', resolutionRules: null, createdAt: new Date('2026-06-01T00:00:00Z'),
  resolveByDatetime: new Date('2026-12-20T23:59:59Z'), claimDeadline: null,
}
const row = (url: string, publishedDate: string | null, stance: number | null, settled = false) => ({
  url, title: `T ${url}`, source: 's', publishedDate, stance, settled, claimsDetail: [{ claim: `claim of ${url}` }],
})
const answer = (a: object) => generate.mockResolvedValue({ text: JSON.stringify({ event: 'E', event_date: null, ...a }) } as never)
const prompt = () => generate.mock.calls[0][0].prompt

describe('suggestOutcomeTime (daatan#2739)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(prisma.evidencePoolArticle.findMany).mockResolvedValue([
      row('late', '2026-12-12T08:00:00Z', 0.9),
      row('first', '2026-12-10T20:13:00Z', 1, true),
      row('against', '2026-12-09T10:00:00Z', -0.9),
      row('weak', '2026-12-09T11:00:00Z', 0.2),
      row('undated', null, 1),
      row('future', '2026-12-28T10:00:00Z', 1),
      row('day', '2026-12-11', 0.8),
    ] as never)
  })

  it('lists only dated articles on the outcome side, oldest first', async () => {
    answer({ by_deadline: false, article: null })
    await suggestOutcomeTime(forecast, 'correct', now)
    expect(prompt()).toContain('1 | 2026-12-10 20:13 | s | T first | claim of first\n2 | 2026-12-11 00:00 | s | T day')
    expect(prompt()).toContain('3 | 2026-12-12 08:00 | s | T late')
    for (const gone of ['against', 'weak', 'undated', 'future']) expect(prompt()).not.toContain(`T ${gone}`)
    expect(generate.mock.calls[0][0]).toMatchObject({ stage: 'outcome_time', primaryOnly: true })
  })

  it("returns the picked article's own time", async () => {
    answer({ by_deadline: false, article: 1 })
    expect(await suggestOutcomeTime(forecast, 'correct', now)).toMatchObject({ kind: 'event', at: '2026-12-10T20:13:00.000Z', url: 'first', dateOnly: false })
    answer({ by_deadline: false, article: 2 })
    expect(await suggestOutcomeTime(forecast, 'correct', now)).toMatchObject({ url: 'day', dateOnly: true })
  })

  it('turns "by deadline" into the deadline, and into nothing while it has not passed', async () => {
    answer({ by_deadline: true, article: null })
    expect(await suggestOutcomeTime(forecast, 'wrong', now)).toEqual({ kind: 'deadline', at: '2026-12-20T23:59:59.000Z', event: 'E' })
    expect(await suggestOutcomeTime(forecast, 'wrong', new Date('2026-12-19T00:00:00Z'))).toBeNull()
  })

  it('returns null for no article or a number outside the list', async () => {
    for (const article of [null, 0, -1, 99]) {
      answer({ by_deadline: false, article })
      expect(await suggestOutcomeTime(forecast, 'correct', now)).toBeNull()
    }
  })
})
