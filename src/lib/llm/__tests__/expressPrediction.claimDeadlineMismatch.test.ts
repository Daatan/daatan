import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../../services/moderation', () => ({ checkContent: vi.fn(async () => ({ isOffensive: false, reason: '' })) }))
vi.mock('../../utils/scraper', () => ({ fetchUrlContent: vi.fn() }))
vi.mock('../../services/oracleSearch', () => ({ oracleSearch: vi.fn(async () => []) }))
vi.mock('../index', () => ({ llmService: { generateContent: vi.fn() } }))
vi.mock('../searchQuery', () => ({ buildSearchQuery: vi.fn(async (t: string) => t) }))
vi.mock('../bedrock-prompts', async (importOriginal) => ({
  promptTemplate: (await importOriginal<typeof import('../bedrock-prompts')>()).promptTemplate,
  getPromptTemplate: vi.fn(async () => 'TEMPLATE'),
  fillPrompt: vi.fn(() => 'PROMPT'),
}))
vi.mock('../../services/translation', () => ({ localizeForecastForAuthor: vi.fn(async () => null) }))

import { generateExpressPrediction } from '../expressPrediction'
import { llmService } from '../index'
import { oracleSearch } from '../../services/oracleSearch'

// daatan#1706 proposal 5: run the same claim-text/deadline cross-check
// POST /api/forecasts uses at creation (#1404) inside generateExpressPrediction
// too, so a mismatch surfaces on the review screen before the author ever
// tries to publish. `claimDeadlineMismatch` is computed by expressPrediction.ts
// itself from the mocked LLM's claimText/resolveByDatetime — unlike the fully
// mocked-pipeline tests elsewhere, this asserts real post-processing logic, not
// the mock's own return value.
function mockPrediction(overrides: Record<string, unknown>) {
  vi.mocked(llmService.generateContent).mockImplementation(
    async ({ schema }: { schema?: unknown }) =>
      schema
        ? {
          text: JSON.stringify({
            claimText: 'A testable claim',
            resolveByDatetime: '2026-11-03T23:59:59Z',
            detailsText: 'Context.',
            tags: ['Politics'],
            resolutionRules: 'Resolved by official results.',
            outcomeType: 'BINARY',
            options: [],
            probabilitySuggestion: 50,
            probabilityReasoning: 'Reasoning.',
            relevantArticleIndices: [1],
            dateBasis: 'assumed',
            ...overrides,
          }),
        }
        : { text: 'topic' } as never,
  )
}

describe('generateExpressPrediction — assumedYear (#2586)', () => {
  it('reports the year as ours when the input names only a month, whatever dateBasis the model gives', async () => {
    const year = new Date().getUTCFullYear() + 1
    const prediction = {
      claimText: `Israel will reopen its embassy in Dublin by June 30, ${year}`,
      resolveByDatetime: `${year}-06-30T23:59:59Z`,
      dateBasis: 'explicit_in_claim',
    }
    mockPrediction(prediction)
    const assumed = await generateExpressPrediction('Israel will reopen its embassy in Dublin till June', undefined, true)
    expect(assumed.dateBasis).toBe('explicit_in_claim')
    expect(assumed.assumedYear?.month).toBe(5)

    mockPrediction(prediction)
    const stated = await generateExpressPrediction(`Israel will reopen its embassy in Dublin till June ${year}`, undefined, true)
    expect(stated.assumedYear).toBeNull()
  })
})

describe('generateExpressPrediction — claimDeadlineMismatch (#1706)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('flags a mismatch (skipSources path) when the claim names a date that disagrees with resolveByDatetime', async () => {
    mockPrediction({
      claimText: 'Israel will hold Knesset elections by June 15, 2027',
      resolveByDatetime: '2027-12-31T23:59:59Z',
    })

    const result = await generateExpressPrediction('some input', undefined, /* skipSources */ true)

    expect(result.claimDeadlineMismatch).not.toBeNull()
    expect(new Date(result.claimDeadlineMismatch!).getUTCFullYear()).toBe(2027)
    expect(new Date(result.claimDeadlineMismatch!).getUTCMonth()).toBe(5) // June, 0-indexed
  })

  it('daatan#2734: flags rules that name another deadline', async () => {
    mockPrediction({
      claimText: 'The thing will happen by December 31, 2099',
      resolveByDatetime: '2099-12-31T23:59:59Z',
      resolutionRules: 'Resolves YES if it happens by December 31, 2098.',
    })

    const result = await generateExpressPrediction('some input', undefined, true)

    expect(result.claimDeadlineMismatch).toBeNull()
    expect(result.rulesDeadlineMismatch).toBe('2098-12-31T23:59:59.999Z')
  })

  it('is null (skipSources path) when the claim and resolveByDatetime agree', async () => {
    mockPrediction({
      claimText: 'Israel will hold Knesset elections by December 31, 2027',
      resolveByDatetime: '2027-12-31T23:59:59Z',
    })

    const result = await generateExpressPrediction('some input', undefined, true)

    expect(result.claimDeadlineMismatch).toBeNull()
  })

  it('is null (skipSources path) when the claim names no explicit date at all', async () => {
    mockPrediction({
      claimText: 'A testable claim with no date in it',
      resolveByDatetime: '2026-11-03T23:59:59Z',
    })

    const result = await generateExpressPrediction('some input', undefined, true)

    expect(result.claimDeadlineMismatch).toBeNull()
  })

  it('flags a mismatch on the sourced (non-skipSources) path too', async () => {
    mockPrediction({
      claimText: 'Israel will hold Knesset elections by June 15, 2027',
      resolveByDatetime: '2027-12-31T23:59:59Z',
    })
    vi.mocked(oracleSearch).mockResolvedValue([
      { title: 'Knesset election news', url: 'https://example.com/a', snippet: 's', source: 'example.com', publishedDate: undefined },
    ])

    const result = await generateExpressPrediction('Israel elections')

    expect(result.claimDeadlineMismatch).not.toBeNull()
  })
})
