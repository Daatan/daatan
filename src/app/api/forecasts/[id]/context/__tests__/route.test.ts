/**
 * @jest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// ---------------------------------------------------------------------------
// Mocks — must be declared before any import that transitively uses them
// ---------------------------------------------------------------------------

// Strip authentication — call the inner handler directly with a mock user
vi.mock('@/lib/api-middleware', () => ({
  withAuth: (handler: Function) =>
    async (request: Request, context: { params: Promise<{ id: string }> }) => {
      const params = await context.params
      return handler(request, { id: 'user-1', role: 'USER' }, { ...context, params })
    },
}))

vi.mock('@/lib/capabilities', () => ({ aiResearchEnabled: () => true }))
vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }))

vi.mock('@/lib/prisma', () => ({
  prisma: { contextTiming: { create: vi.fn().mockReturnValue({ catch: vi.fn() }) } },
}))

vi.mock('@/lib/services/context', () => ({
  getContextTimeline: vi.fn(),
  getForecastForContextUpdate: vi.fn(),
  countUserContextUpdates: vi.fn(),
  saveContextUpdate: vi.fn(),
  listContextSnapshots: vi.fn(),
  getForecastVisibility: vi.fn().mockResolvedValue({ id: 'pred-1', isPublic: true, status: 'ACTIVE', authorId: 'author-1' }),
  getLatestEvidenceEstimate: vi.fn(),
}))

vi.mock('@/lib/services/oracleSearch', () => ({ oracleSearch: vi.fn() }))
vi.mock('@/lib/llm/searchQuery', () => ({ buildSearchQuery: vi.fn() }))
vi.mock('@/lib/llm/bedrock-prompts', () => ({
  getPromptTemplate: vi.fn().mockResolvedValue('Template {{claimText}}'),
  fillPrompt: vi.fn().mockImplementation((t, v) => t + ' ' + Object.values(v).join(' ')),
}))

const generateContentMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/llm', () => ({ llmService: { generateContent: generateContentMock } }))

vi.mock('@/lib/llm/expressPrediction', () => ({ guessChances: vi.fn() }))
vi.mock('@/lib/services/oracle', () => ({
  getOraculForecast: vi.fn(),
  recordOraculFallback: vi.fn(),
  DEFAULT_MAX_ARTICLES: 10,
  INTERACTIVE_FORECAST_TIMEOUT_MS: 12_000,
}))
vi.mock('@/lib/services/forecast-sources', () => ({ getArticleMetaByUrl: vi.fn().mockResolvedValue(new Map()) }))
vi.mock('@/lib/services/evidence-pool', async (importOriginal) => ({
  // `articleIdsByUrl` is taken from the REAL module — see the news-indexer route test's
  // identical mock for why a hand-copied stub here would be the wrong thing.
  ...(await importOriginal<typeof import('@/lib/services/evidence-pool')>()),
  addArticlesToPool: vi.fn(),
  claimArticlesForExtraction: vi.fn(),
  failClaimedArticles: vi.fn(),
}))
vi.mock('@/lib/services/pooled-estimate', () => ({ resolvePooledEstimate: vi.fn() }))

vi.mock('@/lib/api-error', () => ({
  apiError: (msg: string, status: number) => new Response(JSON.stringify({ error: msg }), { status }),
  handleRouteError: () => new Response(JSON.stringify({ error: 'fail' }), { status: 500 }),
}))

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))

// ---------------------------------------------------------------------------
// Imports after mocks
// ---------------------------------------------------------------------------
import { GET, POST, CONTEXT_SEARCH_WINDOW_DAYS, CONTEXT_SEARCH_MIN_RESULTS, CONTEXT_SEARCH_WIDEN_BELOW, CONTEXT_SEARCH_WIDE_WINDOW_DAYS } from '../route'
import {
  getContextTimeline,
  getForecastForContextUpdate,
  countUserContextUpdates,
  saveContextUpdate,
  listContextSnapshots,
  getLatestEvidenceEstimate,
} from '@/lib/services/context'
import { oracleSearch } from '@/lib/services/oracleSearch'
import { buildSearchQuery } from '@/lib/llm/searchQuery'
import { getOraculForecast, INTERACTIVE_FORECAST_TIMEOUT_MS } from '@/lib/services/oracle'
import { guessChances } from '@/lib/llm/expressPrediction'
import { addArticlesToPool, claimArticlesForExtraction, failClaimedArticles } from '@/lib/services/evidence-pool'
import { resolvePooledEstimate } from '@/lib/services/pooled-estimate'
import { resetRateLimitStore } from '@/lib/rate-limit'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const BASE_PREDICTION = {
  id: 'pred-1',
  claimText: 'Will X happen?',
  status: 'ACTIVE',
  contextUpdatedAt: null,
  detailsText: null,
  claimDirection: null,
  claimDeadline: null,
  createdAt: new Date('2026-01-01'),
  claimArchetype: null,
  resolutionRules: null,
  newsAnchor: null,
  isPublic: true,
  authorId: 'author-1',
  confidence: null,
}

const SEARCH_RESULTS = [
  { title: 'A', url: 'https://a.com/1', snippet: 's1', source: 'a.com', publishedDate: '2026-07-01' },
  { title: 'B', url: 'https://b.com/2', snippet: 's2', source: 'b.com', publishedDate: '2026-07-01' },
]

const ORACLE_FORECAST_ONE_SOURCE = {
  question: 'Will X happen?',
  mean: 0.4,
  std: 0.1,
  ci_low: 0.2,
  ci_high: 0.6,
  articles_used: 1,
  settled: false,
  sources: [
    { source_id: 'b', source_name: 'B', url: 'https://b.com/2', stance: 0.4, certainty: 0.7, credibility_weight: 1.0, relevance_score: 0.8, claims: ['claim'] },
  ],
}

function makeRequest(id = 'pred-1') {
  return new NextRequest(`http://localhost/api/forecasts/${id}/context`, { method: 'POST' })
}

// Drains the streamed SSE response and returns the parsed `done` event's payload.
async function collectDoneEvent(response: Response) {
  const text = await response.text()
  const events = text
    .split('\n\n')
    .filter((chunk) => chunk.startsWith('data: '))
    .map((chunk) => JSON.parse(chunk.slice('data: '.length)))
  const done = events.find((e) => e.type === 'done')
  if (!done) throw new Error(`no 'done' event in stream: ${text}`)
  return done
}

describe('POST /api/forecasts/[id]/context', () => {
  beforeEach(() => {
    resetRateLimitStore()
    vi.clearAllMocks()
    vi.mocked(getForecastForContextUpdate).mockResolvedValue(BASE_PREDICTION as never)
    vi.mocked(countUserContextUpdates).mockResolvedValue(0)
    vi.mocked(buildSearchQuery).mockResolvedValue('x query')
    vi.mocked(oracleSearch).mockResolvedValue(SEARCH_RESULTS as never)
    generateContentMock.mockResolvedValue({ text: 'A fresh summary.' })
    vi.mocked(addArticlesToPool).mockResolvedValue(undefined)
    vi.mocked(failClaimedArticles).mockResolvedValue(undefined)
    vi.mocked(saveContextUpdate).mockResolvedValue({ id: 'snap-1' } as never)
    vi.mocked(listContextSnapshots).mockResolvedValue([] as never)
    vi.mocked(getLatestEvidenceEstimate).mockResolvedValue(null)
    // Default: everything searched is newly claimed — existing (pre-fix)
    // behavior for a route that previously had no gate at all.
    vi.mocked(claimArticlesForExtraction).mockResolvedValue([
      { result: 'claimed', articleId: 'row-1' },
      { result: 'claimed', articleId: 'row-2' },
    ])
    vi.mocked(getOraculForecast).mockResolvedValue({
      forecast: ORACLE_FORECAST_ONE_SOURCE,
      logId: 'log-1',
      insufficientData: false,
    } as never)
    vi.mocked(resolvePooledEstimate).mockResolvedValue({
      mean: 0.4, std: 0.1, ciLow: 0.2, ciHigh: 0.6, settled: false, articlesUsed: 1,
      snapshotSources: ORACLE_FORECAST_ONE_SOURCE.sources.map((s) => ({ ...s, sourceName: s.source_name })),
      estimateSource: 'pool', insufficientData: false, reason: null, poolSize: 2, singleRunMean: 0.4,
    } as never)
  })

  // daatan#2534: the automatic evidence path already takes a forecast that is closed for
  // stakes and awaiting resolution (daatan#2122); the manual update refused it.
  describe('a run with nothing to say about the claim (daatan#2243)', () => {
    const summaryEvent = async (response: Response) =>
      (await response.text())
        .split('\n\n')
        .filter((chunk) => chunk.startsWith('data: '))
        .map((chunk) => JSON.parse(chunk.slice('data: '.length)))
        .find((e) => e.type === 'summary')
    const run = () =>
      POST(new NextRequest('http://localhost/api/forecasts/pred-1/context', { method: 'POST' }), {
        params: Promise.resolve({ id: 'pred-1' }),
      } as never)

    it.each(['NO_RELEVANT_FACTS', 'NO_RELEVANT_FACTS.', 'The provided articles do not mention the claim.'])(
      'keeps the text on the page when the model answers %j',
      async (text) => {
        vi.mocked(getForecastForContextUpdate).mockResolvedValue({
          ...BASE_PREDICTION,
          detailsText: 'The last useful text.',
        } as never)
        generateContentMock.mockResolvedValue({ text })
        const event = await summaryEvent(await run())
        expect(event.newContext).toBe('The last useful text.')
        expect(saveContextUpdate).toHaveBeenCalledWith(expect.objectContaining({ summary: '' }))
      },
    )

    it('does not hand the model a page text that only describes its own articles', async () => {
      vi.mocked(getForecastForContextUpdate).mockResolvedValue({
        ...BASE_PREDICTION,
        detailsText: 'The provided articles do not mention the claim.',
      } as never)
      await summaryEvent(await run())
      const prompts = generateContentMock.mock.calls.map(([a]) => String((a as { prompt: string }).prompt)).join()
      expect(prompts).not.toContain('The provided articles do not mention the claim.')
    })

    it('stores a real summary as written', async () => {
      const event = await summaryEvent(await run())
      expect(event.newContext).toBe('A fresh summary.')
      expect(saveContextUpdate).toHaveBeenCalledWith(expect.objectContaining({ summary: 'A fresh summary.' }))
    })
  })

  describe('which forecasts can be updated (daatan#2534)', () => {
    const DAY = 86_400_000

    it('updates a forecast that is closed for stakes and awaiting resolution', async () => {
      vi.mocked(getForecastForContextUpdate).mockResolvedValue(
        { ...BASE_PREDICTION, status: 'PENDING', resolveByDatetime: new Date(Date.now() + 20 * DAY) } as never,
      )

      const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) })

      expect(res.status).toBe(200)
      await collectDoneEvent(res)
      expect(vi.mocked(saveContextUpdate)).toHaveBeenCalled()
    })

    it.each([
      ['a resolved forecast', { status: 'RESOLVED_CORRECT', resolveByDatetime: new Date(Date.now() - DAY) }],
      ['one awaiting resolution past the evidence grace period', { status: 'PENDING', resolveByDatetime: new Date(Date.now() - 61 * DAY) }],
    ])('refuses %s', async (_label, overrides) => {
      vi.mocked(getForecastForContextUpdate).mockResolvedValue({ ...BASE_PREDICTION, ...overrides } as never)

      const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) })

      expect(res.status).toBe(400)
      expect(vi.mocked(countUserContextUpdates)).not.toHaveBeenCalled()
    })
  })

  describe('extraction claim gate (daatan#1172)', () => {
    it('only sends newly-claimed articles to the Oracul — an unchanged article must not be re-extracted', async () => {
      vi.mocked(claimArticlesForExtraction).mockResolvedValue([
        { result: 'skip_complete', articleId: 'row-1' },
        { result: 'claimed', articleId: 'row-2' },
      ])

      const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) })
      await collectDoneEvent(res)

      expect(getOraculForecast).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          articles: [expect.objectContaining({ url: 'https://b.com/2' })],
        }),
        expect.anything(),
      )
    })

    it('asks the Oracul with the INTERACTIVE budget, not the background default (daatan#1254)', async () => {
      // This route races the whole estimation against ESTIMATION_TIMEOUT_MS (23s), so the
      // Oracul call must fit inside it. The service default is 30s — sized for the
      // background push/sweep paths — and inheriting it here would mean the race abandons
      // a call that is still running: the same timeout inversion, one hop further in.
      vi.mocked(claimArticlesForExtraction).mockResolvedValue([
      { result: 'claimed', articleId: 'row-1' },
      { result: 'claimed', articleId: 'row-2' },
    ])

      const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) })
      await collectDoneEvent(res)

      expect(getOraculForecast).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ timeoutMs: INTERACTIVE_FORECAST_TIMEOUT_MS }),
        expect.anything(),
      )
      expect(INTERACTIVE_FORECAST_TIMEOUT_MS).toBeLessThan(23_000)
    })

    it('forwards the claim\'s resolutionRules to the Oracul (daatan#1375)', async () => {
      vi.mocked(claimArticlesForExtraction).mockResolvedValue([
      { result: 'claimed', articleId: 'row-1' },
      { result: 'claimed', articleId: 'row-2' },
    ])
      vi.mocked(getForecastForContextUpdate).mockResolvedValue({
        ...BASE_PREDICTION,
        resolutionRules: 'Only an official government announcement counts.',
      } as never)

      const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) })
      await collectDoneEvent(res)

      const [, opts] = vi.mocked(getOraculForecast).mock.calls[0]
      expect(opts?.resolutionRules).toBe('Only an official government announcement counts.')
    })

    it('reads the existing pool aggregate directly, without calling the Oracul or the LLM fallback, when every searched article is already unchanged', async () => {
      vi.mocked(claimArticlesForExtraction).mockResolvedValue([
        { result: 'skip_complete', articleId: 'row-1' },
        { result: 'skip_complete', articleId: 'row-2' },
      ])

      const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) })
      const done = await collectDoneEvent(res)

      expect(getOraculForecast).not.toHaveBeenCalled()
      expect(guessChances).not.toHaveBeenCalled()
      expect(addArticlesToPool).not.toHaveBeenCalled()
      // resolvePooledEstimate was still called (with an empty fallback set) to
      // read the CURRENT pool, so the estimate reflects existing evidence
      // rather than silently going stale.
      expect(resolvePooledEstimate).toHaveBeenCalledWith(
        'pred-1',
        expect.objectContaining({ articlesUsed: 0 }),
        [],
        // Trailing claimText is the settlement match gate's `question` (daatan#1264).
        null, null, expect.any(Map), expect.any(Date), null, 'Will X happen?',
      )
      expect(done.snapshot).toBeTruthy()
      const saved = vi.mocked(saveContextUpdate).mock.calls[0][0]
      expect(saved.externalProbability).toBe(70) // stanceToPercent(0.4) from the mocked pool result
    })

    it('threads the abstention reason and pool size into the write layer (daatan#1473)', async () => {
      // The analyze path is the one that wiped a 115-article, verifier-approved 97% — and the
      // one that persisted nothing about WHY it abstained, so "why did analyze abstain on a
      // rich pool?" could not be answered from the data at all.
      vi.mocked(resolvePooledEstimate).mockResolvedValue({
        mean: 0, std: 0, ciLow: 0, ciHigh: 0, settled: false, articlesUsed: 0,
        snapshotSources: [], estimateSource: 'pool-insufficient', insufficientData: true,
        reason: 'all_articles_off_topic', poolSize: 115, singleRunMean: 0,
      } as never)

      const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) })
      await collectDoneEvent(res)

      const saved = vi.mocked(saveContextUpdate).mock.calls[0][0]
      expect(saved.insufficientData).toBe(true)
      expect(saved.externalProbability).toBeNull()
      expect(saved.insufficientReason).toBe('all_articles_off_topic')
      expect(saved.poolSize).toBe(115)
    })

    it('does not fabricate a number when nothing is new AND the pool itself cannot be read', async () => {
      vi.mocked(claimArticlesForExtraction).mockResolvedValue([
        { result: 'skip_complete', articleId: 'row-1' },
        { result: 'skip_complete', articleId: 'row-2' },
      ])
      vi.mocked(resolvePooledEstimate).mockResolvedValue({
        mean: 0, std: 0, ciLow: 0, ciHigh: 0, settled: false, articlesUsed: 0,
        snapshotSources: [], estimateSource: 'single-run', insufficientData: false,
        reason: null, poolSize: null, singleRunMean: 0,
      } as never)

      const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) })
      await collectDoneEvent(res)

      const saved = vi.mocked(saveContextUpdate).mock.calls[0][0]
      expect(saved.externalProbability).toBeNull()
      expect(guessChances).not.toHaveBeenCalled()
    })

    it('claims the searched articles keyed to this prediction under the analyze origin', async () => {
      await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) })

      expect(claimArticlesForExtraction).toHaveBeenCalledWith(
        'pred-1',
        [
          expect.objectContaining({ url: 'https://a.com/1' }),
          expect.objectContaining({ url: 'https://b.com/2' }),
        ],
        'analyze',
        // daatan#1651: the claim step gates on publish date relative to the forecast's creation.
        { claimCreatedAt: expect.toSatisfy((v: unknown) => v === undefined || v === null || v instanceof Date) },
      )
    })
  })

  describe('search window + claim release (daatan#1754)', () => {
    it('bounds the search to the last CONTEXT_SEARCH_WINDOW_DAYS days', async () => {
      const before = Date.now()
      await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

      const [, , options] = vi.mocked(oracleSearch).mock.calls[0]
      const dateFrom = options?.dateFrom
      expect(dateFrom).toBeInstanceOf(Date)
      const ageMs = before - (dateFrom as Date).getTime()
      const windowMs = CONTEXT_SEARCH_WINDOW_DAYS * 24 * 60 * 60 * 1000
      // The route reads the clock after `before`, so its window starts at most `windowMs` before it.
      expect(ageMs).toBeLessThanOrEqual(windowMs)
      expect(ageMs).toBeGreaterThan(windowMs - 5_000)
      expect(options?.dateTo).toBeUndefined()
    })

    it('asks the Oracul to top thin news-indexer results up to the article budget (daatan#1757)', async () => {
      await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

      const [, limit, options] = vi.mocked(oracleSearch).mock.calls[0]
      expect(CONTEXT_SEARCH_MIN_RESULTS).toBeGreaterThan(0)
      expect(options?.minResults).toBe(CONTEXT_SEARCH_MIN_RESULTS)
      expect(options?.minResults).toBeLessThanOrEqual(limit as number)
    })

    describe('widening a near-empty window (daatan#2210)', () => {
      const THIRD = { title: 'C', url: 'https://c.com/3', snippet: 's3', source: 'c.com', publishedDate: '2026-07-01' }
      const OLDER = { title: 'D', url: 'https://d.com/4', snippet: 's4', source: 'd.com', publishedDate: '2026-06-20' }

      it('does not widen when the narrow window has enough hits', async () => {
        vi.mocked(oracleSearch).mockResolvedValue([...SEARCH_RESULTS, THIRD] as never)
        vi.mocked(claimArticlesForExtraction).mockResolvedValue([
          { result: 'claimed', articleId: 'row-1' },
          { result: 'claimed', articleId: 'row-2' },
          { result: 'claimed', articleId: 'row-3' },
        ])
        expect(SEARCH_RESULTS.length + 1).toBeGreaterThanOrEqual(CONTEXT_SEARCH_WIDEN_BELOW)

        await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

        expect(oracleSearch).toHaveBeenCalledTimes(1)
      })

      it('runs one bounded wider search and appends only new URLs after the narrow hits', async () => {
        vi.mocked(oracleSearch)
          .mockResolvedValueOnce([SEARCH_RESULTS[0]] as never)
          .mockResolvedValueOnce([SEARCH_RESULTS[0], OLDER] as never)
        const before = Date.now()

        await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

        expect(oracleSearch).toHaveBeenCalledTimes(2)
        const [, , wideOptions] = vi.mocked(oracleSearch).mock.calls[1]
        const ageMs = before - (wideOptions?.dateFrom as Date).getTime()
        const wideMs = CONTEXT_SEARCH_WIDE_WINDOW_DAYS * 24 * 60 * 60 * 1000
        expect(ageMs).toBeLessThanOrEqual(wideMs)
        expect(ageMs).toBeGreaterThan(wideMs - 5_000)
        expect(wideOptions?.minResults).toBe(CONTEXT_SEARCH_MIN_RESULTS)

        const [, articles] = vi.mocked(claimArticlesForExtraction).mock.calls[0]
        expect(articles.map((a: { url: string }) => a.url)).toEqual(['https://a.com/1', 'https://d.com/4'])
      })

      it('widens an empty narrow window instead of failing', async () => {
        vi.mocked(oracleSearch)
          .mockResolvedValueOnce([] as never)
          .mockResolvedValueOnce([OLDER] as never)

        const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) })

        expect(res.status).toBe(200)
        await collectDoneEvent(res)
        expect(oracleSearch).toHaveBeenCalledTimes(2)
      })

      it('keeps the narrow hits when the wider search fails', async () => {
        vi.mocked(oracleSearch)
          .mockResolvedValueOnce([SEARCH_RESULTS[0]] as never)
          .mockRejectedValueOnce(new Error('search down'))

        await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

        const [, articles] = vi.mocked(claimArticlesForExtraction).mock.calls[0]
        expect(articles.map((a: { url: string }) => a.url)).toEqual(['https://a.com/1'])
      })

      it('still answers 503 when both windows are empty', async () => {
        vi.mocked(oracleSearch).mockResolvedValue([] as never)

        const res = await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) })

        expect(res.status).toBe(503)
        expect(oracleSearch).toHaveBeenCalledTimes(2)
      })
    })

    it('releases the claims the Oracul omitted after pooling a successful run', async () => {
      await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

      expect(addArticlesToPool).toHaveBeenCalledTimes(1)
      expect(failClaimedArticles).toHaveBeenCalledWith(
        'pred-1',
        ['https://a.com/1', 'https://b.com/2'],
        'oracle_omitted',
        undefined,
      )
      const poolOrder = vi.mocked(addArticlesToPool).mock.invocationCallOrder[0]
      const releaseOrder = vi.mocked(failClaimedArticles).mock.invocationCallOrder[0]
      expect(releaseOrder).toBeGreaterThan(poolOrder)
    })

    it('releases the claims with the failure class when the Oracul returns null, then falls back to the LLM guess on a first estimate', async () => {
      vi.mocked(getOraculForecast).mockResolvedValue({
        forecast: null, logId: 'log-1', failureClass: 'oracle_timeout',
      } as never)
      vi.mocked(guessChances).mockResolvedValue({ probability: 55, reasoning: 'guess' } as never)

      await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

      expect(failClaimedArticles).toHaveBeenCalledWith(
        'pred-1',
        ['https://a.com/1', 'https://b.com/2'],
        'oracle_timeout',
        undefined,
      )
      expect(addArticlesToPool).not.toHaveBeenCalled()
      expect(guessChances).toHaveBeenCalledTimes(1)
    })

    describe('Oracul failure on a forecast that already has an estimate (daatan#2151)', () => {
      const failedCall = { forecast: null, logId: 'log-1', failureClass: 'oracle_timeout' }

      it('keeps the published estimate: no LLM guess, no number stored, claims still released', async () => {
        vi.mocked(getForecastForContextUpdate).mockResolvedValue({ ...BASE_PREDICTION, confidence: 66 } as never)
        vi.mocked(getOraculForecast).mockResolvedValue(failedCall as never)

        await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

        expect(guessChances).not.toHaveBeenCalled()
        expect(failClaimedArticles).toHaveBeenCalledWith('pred-1', ['https://a.com/1', 'https://b.com/2'], 'oracle_timeout', undefined)
        expect(saveContextUpdate).toHaveBeenCalledWith(expect.objectContaining({
          externalProbability: null,
          insufficientData: false,
          oracleSnapshot: null,
        }))
      })

      it('re-checks a "no estimate" row read before the Oracul wait: a pool number published meanwhile wins', async () => {
        vi.mocked(getLatestEvidenceEstimate).mockResolvedValue({ externalProbability: 66 } as never)
        vi.mocked(getOraculForecast).mockResolvedValue(failedCall as never)

        await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

        expect(getLatestEvidenceEstimate).toHaveBeenCalledWith('pred-1')
        expect(guessChances).not.toHaveBeenCalled()
        expect(saveContextUpdate).toHaveBeenCalledWith(expect.objectContaining({ externalProbability: null }))
      })

      it('still stores the guess when the forecast has no estimate at all', async () => {
        vi.mocked(getOraculForecast).mockResolvedValue(failedCall as never)
        vi.mocked(guessChances).mockResolvedValue({ probability: 5, reasoning: 'guess' } as never)

        await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

        expect(guessChances).toHaveBeenCalledTimes(1)
        expect(saveContextUpdate).toHaveBeenCalledWith(expect.objectContaining({ externalProbability: 5 }))
      })
    })

    it('releases the claims on an Oracul abstention without falling back to the LLM guess', async () => {
      vi.mocked(getOraculForecast).mockResolvedValue({
        forecast: null, logId: 'log-1', insufficientData: true, failureClass: 'oracle_abstain',
      } as never)

      await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

      expect(failClaimedArticles).toHaveBeenCalledWith(
        'pred-1',
        ['https://a.com/1', 'https://b.com/2'],
        'oracle_abstain',
        undefined,
      )
      expect(addArticlesToPool).not.toHaveBeenCalled()
      expect(guessChances).not.toHaveBeenCalled()
    })

    it('only releases the rows this run actually claimed, not the unchanged ones', async () => {
      vi.mocked(claimArticlesForExtraction).mockResolvedValue([
        { result: 'unchanged', articleId: 'row-1' },
        { result: 'claimed', articleId: 'row-2' },
      ] as never)
      vi.mocked(getOraculForecast).mockResolvedValue({ forecast: null, logId: 'log-1' } as never)
      vi.mocked(guessChances).mockResolvedValue({ probability: 55, reasoning: 'guess' } as never)

      await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))

      expect(failClaimedArticles).toHaveBeenCalledWith('pred-1', ['https://b.com/2'], 'oracle_null', undefined)
    })
  })
})

// daatan#2152: the timeline used to ship every heavy row's full Oracul payload (claimsDetail,
// provenance, sourcesSummary mirror) — 7.4 MB on the Knesset Speaker forecast.
describe('POST /api/forecasts/[id]/context — visibility rule', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetRateLimitStore()
  })

  it('is a 404 for a signed-in non-owner on an unlisted forecast, the same as an unknown id', async () => {
    const request = () => new NextRequest('http://localhost/api/forecasts/pred-1/context', { method: 'POST' })
    vi.mocked(getForecastForContextUpdate).mockResolvedValue(null)
    const unknown = await POST(request(), { params: Promise.resolve({ id: 'pred-1' }) })
    vi.mocked(getForecastForContextUpdate).mockResolvedValue({ ...BASE_PREDICTION, isPublic: false } as never)
    const res = await POST(request(), { params: Promise.resolve({ id: 'pred-1' }) })

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual(await unknown.json())
    expect(vi.mocked(countUserContextUpdates)).not.toHaveBeenCalled()
  })
})

describe('context timeline payload trim (daatan#2152)', () => {
  const heavyRow = (id: string) => ({
    id,
    predictionId: 'pred-1',
    summary: 's',
    sources: [{ url: 'https://b.com/2', title: 'B', source: 'b.com' }],
    externalProbability: 40,
    insufficientData: false,
    createdAt: new Date('2026-11-10T00:00:00.000Z'),
    sourcesSummary: [{ sourceId: 'b', stance: 0.4 }],
    oracleSnapshot: {
      mean: 40, std: 10, ciLow: 20, ciHigh: 60, articlesUsed: 1, settled: false,
      sources: [{
        sourceId: 'b', sourceName: 'B', url: 'https://b.com/2', stance: 0.4, certainty: 0.7,
        credibilityWeight: 1, claims: ['claim'], settled: null,
        claimsDetail: [{ claim: 'claim', antecedent_text_en: 'x'.repeat(500) }], extractorModel: 'm',
      }],
    },
  })

  function expectTrimmed(timeline: Array<Record<string, unknown>>) {
    expect(timeline).toHaveLength(2)
    for (const snap of timeline) expect(snap).not.toHaveProperty('sourcesSummary')
    const latest = timeline[0].oracleSnapshot as { sources: Array<Record<string, unknown>> }
    expect(latest.sources).toHaveLength(1)
    expect(latest.sources[0]).toMatchObject({ sourceName: 'B', url: 'https://b.com/2', settled: null })
    expect(latest.sources[0]).not.toHaveProperty('claimsDetail')
    expect(latest.sources[0]).not.toHaveProperty('extractorModel')
    expect(timeline[1].oracleSnapshot).toMatchObject({ mean: 40, ciLow: 20, ciHigh: 60, sources: [] })
    expect(timeline[1].sources).toEqual([{ url: 'https://b.com/2', title: 'B', source: 'b.com' }])
  }

  beforeEach(() => {
    resetRateLimitStore()
    vi.clearAllMocks()
    vi.mocked(getForecastForContextUpdate).mockResolvedValue(BASE_PREDICTION as never)
    vi.mocked(countUserContextUpdates).mockResolvedValue(0)
    vi.mocked(buildSearchQuery).mockResolvedValue('x query')
    vi.mocked(oracleSearch).mockResolvedValue(SEARCH_RESULTS as never)
    vi.mocked(addArticlesToPool).mockResolvedValue(undefined)
    vi.mocked(failClaimedArticles).mockResolvedValue(undefined)
    generateContentMock.mockResolvedValue({ text: 'A fresh summary.' })
    vi.mocked(claimArticlesForExtraction).mockResolvedValue([
      { result: 'claimed', articleId: 'row-1' },
      { result: 'claimed', articleId: 'row-2' },
    ])
    vi.mocked(getOraculForecast).mockResolvedValue({
      forecast: ORACLE_FORECAST_ONE_SOURCE, logId: 'log-1', insufficientData: false,
    } as never)
    vi.mocked(resolvePooledEstimate).mockResolvedValue({
      mean: 0.4, std: 0.1, ciLow: 0.2, ciHigh: 0.6, settled: false, articlesUsed: 1,
      snapshotSources: ORACLE_FORECAST_ONE_SOURCE.sources.map((s) => ({ ...s, sourceName: s.source_name })),
      estimateSource: 'pool', insufficientData: false, reason: null, poolSize: 2, singleRunMean: 0.4,
    } as never)
    vi.mocked(saveContextUpdate).mockResolvedValue(heavyRow('a') as never)
    vi.mocked(listContextSnapshots).mockResolvedValue([heavyRow('a'), heavyRow('b')] as never)
  })

  it('GET returns the slim timeline', async () => {
    vi.mocked(getContextTimeline).mockResolvedValue({
      id: 'pred-1', detailsText: null, contextUpdatedAt: null, contextSnapshots: [heavyRow('a'), heavyRow('b')],
    } as never)
    const res = await GET(new NextRequest('http://localhost/api/forecasts/pred-1/context'), {
      params: Promise.resolve({ id: 'pred-1' }),
    })
    const body = await res.json()
    expectTrimmed(body.snapshots)
  })

  it('the POST done event carries the slim timeline and a slim snapshot', async () => {
    const done = await collectDoneEvent(await POST(makeRequest(), { params: Promise.resolve({ id: 'pred-1' }) }))
    expectTrimmed(done.timeline)
    expect(done.snapshot).not.toHaveProperty('sourcesSummary')
    expect(done.snapshot.oracleSnapshot.sources[0]).not.toHaveProperty('claimsDetail')
  })
})
