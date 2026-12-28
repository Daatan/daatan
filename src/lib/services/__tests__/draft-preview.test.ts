import { beforeEach, describe, expect, it, vi } from 'vitest'

// Only findUnique exists on the mock, so any write to the forecast would throw.
vi.mock('@/lib/prisma', () => ({ prisma: { prediction: { findUnique: vi.fn() } } }))
vi.mock('@/lib/llm', () => ({ llmService: { generateContent: vi.fn() } }))
vi.mock('@/lib/llm/contextSummary', async (original) => ({
  ...(await original<typeof import('@/lib/llm/contextSummary')>()), buildContextPrompt: vi.fn(async () => 'prompt'),
}))
vi.mock('@/lib/llm/searchQuery', () => ({ buildSearchQuery: vi.fn(async () => 'query') }))
vi.mock('@/lib/services/oracleSearch', () => ({ oracleSearch: vi.fn() }))
vi.mock('@/lib/services/oracle', () => ({ DEFAULT_MAX_ARTICLES: 15, getOraculForecast: vi.fn() }))
vi.mock('@/lib/services/temporal-classifier', () => ({ classifyClaim: vi.fn() }))

import { prisma } from '@/lib/prisma'
import { llmService } from '@/lib/llm'
import { getOraculForecast } from '@/lib/services/oracle'
import { oracleSearch } from '@/lib/services/oracleSearch'
import { classifyClaim } from '@/lib/services/temporal-classifier'
import { previewDraft, retroDraftSources } from '../draft-preview'

const deadline = new Date('2027-01-31T23:59:59Z')
const draft = {
  id: 'p', status: 'PENDING_APPROVAL', claimText: 'X will happen.', detailsText: null, resolutionRules: 'Rules',
  resolveByDatetime: deadline, outcomeType: 'BINARY', createdAt: new Date('2026-12-27'), classifiedAt: null,
  claimDirection: null, claimDeadline: null, claimArchetype: null, retroSimulation: null,
}
const stored = (over = {}) => vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ ...draft, ...over } as never)

beforeEach(() => {
  vi.clearAllMocks()
  stored()
  vi.mocked(oracleSearch).mockResolvedValue([
    { url: 'u1', title: 'One', snippet: 's' },
    { url: 'u2', title: 'Two', snippet: 's', source: 'Outlet', publishedDate: '2026-12-26T08:00:00Z' },
  ])
  vi.mocked(classifyClaim).mockResolvedValue({ direction: 'ARRIVAL', archetype: 'NONE', claimDeadline: deadline } as never)
  vi.mocked(getOraculForecast).mockResolvedValue({ forecast: { mean: 0.2, sources: [{ url: 'u2', stance: 0.4 }] }, logId: null } as never)
  vi.mocked(llmService.generateContent).mockResolvedValue({ text: 'Talks resumed.' } as never)
})

describe('previewDraft', () => {
  it('returns the summary, the number and every article found, used ones first', async () => {
    expect(await previewDraft('p', 'admin')).toEqual({
      ok: true,
      preview: {
        asOf: null, summary: 'Talks resumed.', probability: 60, insufficientData: false,
        sources: [
          { url: 'u2', title: 'Two', outlet: 'Outlet', publishedDate: '2026-12-26', stance: 0.4 },
          { url: 'u1', title: 'One', outlet: null, publishedDate: null, stance: null },
        ],
      },
    })
    expect(getOraculForecast).toHaveBeenCalledWith('X will happen.',
      expect.objectContaining({ claimDirection: 'ARRIVAL', claimDeadline: deadline, resolutionRules: 'Rules' }),
      { source: 'draft-preview', userId: 'admin', predictionId: 'p' })
  })

  it('uses the stored classification when there is one', async () => {
    stored({ classifiedAt: new Date(), claimDirection: 'SURVIVAL' })
    await previewDraft('p', 'admin')
    expect(classifyClaim).not.toHaveBeenCalled()
    expect(getOraculForecast).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ claimDirection: 'SURVIVAL' }), expect.anything())
  })

  it('keeps the sources when the Oracul abstains and the summary fails', async () => {
    vi.mocked(getOraculForecast).mockResolvedValue({ forecast: null, logId: null, insufficientData: true } as never)
    vi.mocked(llmService.generateContent).mockRejectedValue(new Error('down'))
    const r = await previewDraft('p', 'admin')
    expect(r).toMatchObject({ ok: true, preview: { summary: null, probability: null, insufficientData: true } })
    expect(r.ok && r.preview.sources).toHaveLength(2)
  })

  it('asks for no probability on a multiple-choice draft', async () => {
    stored({ outcomeType: 'MULTIPLE_CHOICE' })
    expect(await previewDraft('p', 'admin')).toMatchObject({ ok: true, preview: { probability: null, summary: 'Talks resumed.' } })
    expect(getOraculForecast).not.toHaveBeenCalled()
  })

  it('gives a retro draft its stored analysis and never searches today\'s news', async () => {
    const evidence = { sent: [{ url: 'a', title: 'A', source: 'Outlet', publishedAt: '2026-11-09T10:00:00Z' }], oracul: { sources: [{ url: 'a', stance: 0.2 }] } }
    stored({ retroSimulation: { asOf: new Date('2026-11-10'), oraculProbability: 0.41, evidence } })
    expect(await previewDraft('p', 'admin')).toEqual({
      ok: true,
      preview: {
        asOf: '2026-11-10', summary: null, probability: 41, insufficientData: false,
        sources: [{ url: 'a', title: 'A', outlet: 'Outlet', publishedDate: '2026-11-09', stance: 0.2 }],
      },
    })
    expect(oracleSearch).not.toHaveBeenCalled()
  })

  it('refuses a live forecast before any search', async () => {
    stored({ status: 'ACTIVE' })
    expect(await previewDraft('p', 'admin')).toMatchObject({ ok: false, status: 400 })
    expect(oracleSearch).not.toHaveBeenCalled()
  })

  it('says so when the search finds nothing', async () => {
    vi.mocked(oracleSearch).mockResolvedValue([])
    expect(await previewDraft('p', 'admin')).toMatchObject({ ok: false, status: 503 })
  })
})

it('reads no sources from a row without generator evidence', () => {
  expect(retroDraftSources(null)).toEqual([])
})
