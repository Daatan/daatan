import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('../../services/moderation', () => ({ checkContent: vi.fn(async () => ({ isOffensive: false, reason: '' })) }))
vi.mock('../../utils/scraper', () => ({ fetchUrlContent: vi.fn() }))
vi.mock('../../services/oracleSearch', () => ({ oracleSearch: vi.fn(async () => []) }))
vi.mock('../index', () => ({ llmService: { generateContent: vi.fn(), primarySearches: vi.fn(() => false) } }))
vi.mock('../searchQuery', () => ({ buildSearchQuery: vi.fn(async (t: string) => t) }))
vi.mock('../bedrock-prompts', async (importOriginal) => ({
  promptTemplate: (await importOriginal<typeof import('../bedrock-prompts')>()).promptTemplate,
  getPromptTemplate: vi.fn(async () => 'TEMPLATE'),
  // Echo the articles text into the prompt so a test can see what the model was shown.
  fillPrompt: vi.fn((_t: string, vars: Record<string, unknown>) => `PROMPT\n${String(vars.articlesText ?? '')}`),
}))
vi.mock('../../services/translation', () => ({ localizeForecastForAuthor: vi.fn(async () => null) }))
vi.mock('../groundedDateLookup', () => ({ lookupGroundedEventDate: vi.fn() }))
// The release check (daatan#2297) keeps every date unless a test says otherwise; the gate is real.
vi.mock('../groundedDateRelease', async importActual => ({
  ...(await importActual<typeof import('../groundedDateRelease')>()),
  checkGroundedDateRelease: vi.fn(async () => 'none'),
}))
vi.mock('../rulesDirection', () => ({
  ensureRulesDirection: vi.fn(async (_c: string, rules: string) => ({ direction: 'consistent', initial: 'consistent', rules, fixed: false })),
}))
vi.mock('../rulesStrength', () => ({
  checkRulesStrength: vi.fn(async () => ({ verdict: 'ok', kind: 'none', yesTrigger: '', fixedRules: '' })),
}))
vi.mock('../claimDefinedness', () => ({
  checkClaimDefinedness: vi.fn(async () => ({ verdict: 'ok' })),
}))

import { draftWithGroundedDate, generateExpressPrediction } from '../expressPrediction'
import { llmService } from '../index'
import { oracleSearch } from '../../services/oracleSearch'
import { lookupGroundedEventDate } from '../groundedDateLookup'
import { checkGroundedDateRelease } from '../groundedDateRelease'
import { fetchUrlContent } from '../../utils/scraper'
import { checkContent } from '../../services/moderation'

// daatan#1706 option 2: when the first draft admits its resolution date is "assumed",
// look the deciding event's date up on the web and draft again with it in front of the
// model. Everything here is about the orchestration — when the lookup fires, what the
// re-draft is shown, and that no failure on this path can cost the author their draft.
const BASE = {
  claimText: 'The Federal Reserve will cut the federal funds rate at its next FOMC meeting.',
  resolveByDatetime: '2026-12-31T23:59:59Z',
  detailsText: 'Context.',
  tags: ['Economy'],
  resolutionRules: 'Resolved by the FOMC statement.',
  outcomeType: 'BINARY',
  options: [],
  probabilitySuggestion: 50,
  probabilityReasoning: 'Reasoning.',
  relevantArticleIndices: [1],
  dateBasis: 'assumed',
}
const REDRAFT = { ...BASE, resolveByDatetime: '2026-10-28T23:59:59Z', dateBasis: 'from_sources' }
const FOUND = {
  status: 'found' as const,
  event: 'FOMC meeting',
  date: '2026-10-28',
  sourceUrl: 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm',
}
const ARTICLE = { title: 'Fed watch', url: 'https://example.com/fed', snippet: 'Markets expect a cut.', source: 'Example' }

/** Queue the structured drafts in order; un-schema'd calls (topic extraction) get a stub. */
function mockDrafts(...drafts: Array<Record<string, unknown> | Error>) {
  const queue = [...drafts]
  vi.mocked(llmService.generateContent).mockImplementation((async ({ schema }: { schema?: unknown }) => {
    if (!schema) return { text: 'topic' }
    const next = queue.shift()
    if (next === undefined) throw new Error('unexpected extra draft call')
    if (next instanceof Error) throw next
    return { text: JSON.stringify(next) }
  }) as never)
}

function draftPrompts(): string[] {
  return vi.mocked(llmService.generateContent).mock.calls
    .map(([req]) => req as { prompt: string; schema?: unknown })
    .filter(req => req.schema)
    .map(req => req.prompt)
}

describe('generateExpressPrediction — grounded event-date lookup (#1706)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(oracleSearch).mockResolvedValue([ARTICLE] as never)
  })

  it('re-drafts with the looked-up date ahead of the articles, and returns the re-draft', async () => {
    mockDrafts(BASE, REDRAFT)
    vi.mocked(lookupGroundedEventDate).mockResolvedValue(FOUND)

    const result = await generateExpressPrediction('The Fed cuts rates at its next meeting')

    // Started beside the first draft on the author's own words (#1890), so no drafted claim yet.
    expect(lookupGroundedEventDate).toHaveBeenCalledWith(
      'The Fed cuts rates at its next meeting', 'The Fed cuts rates at its next meeting', expect.any(Date), expect.any(AbortSignal),
    )
    const [first, second] = draftPrompts()
    expect(first).not.toContain('[Reference')
    expect(second).toContain('Event: FOMC meeting\nDate: 2026-10-28\nSource: https://www.federalreserve.gov')
    // Prepended, so [Article N] numbering — and relevantArticleIndices — is unchanged.
    expect(second.indexOf('[Reference')).toBeLessThan(second.indexOf('[Article 1]'))

    expect(result.resolveByDatetime).toBe('2026-10-28T23:59:59Z')
    expect(result.dateBasis).toBe('from_sources')
    expect(result.groundedDate).toEqual({ fired: true, ...FOUND, adopted: true })
    // lookup and re-draft are timed on their own (#1890); the lookup starts before draftMs does
    expect(result.stageTimings).toEqual(expect.objectContaining({
      lookupMs: expect.any(Number), redraftMs: expect.any(Number), draftMs: expect.any(Number),
    }))
    expect(result.newsAnchor?.url).toBe(ARTICLE.url)
  })

  it('does not flag the looked-up year as ungrounded — the reference block is part of the grounding text', async () => {
    mockDrafts(
      { ...BASE, resolveByDatetime: '2027-12-31T23:59:59Z' },
      { ...REDRAFT, claimText: 'The RN candidate reaches the second round on April 18, 2027.', resolveByDatetime: '2027-04-18T23:59:59Z' },
    )
    vi.mocked(lookupGroundedEventDate).mockResolvedValue({ ...FOUND, event: 'French presidential election, first round', date: '2027-04-18' })

    const result = await generateExpressPrediction('Le Pen candidate reaches the second round', undefined, /* skipSources */ true)

    expect(result.ungroundedYears).toEqual([])
    expect(result.groundedDate).toMatchObject({ status: 'found', adopted: true })
  })

  it('runs on the source-free path too — it has no articles and assumes most', async () => {
    mockDrafts(BASE, REDRAFT)
    vi.mocked(lookupGroundedEventDate).mockResolvedValue(FOUND)

    const result = await generateExpressPrediction('The Fed cuts rates at its next meeting', undefined, true)

    expect(draftPrompts()[1]).toContain('Date: 2026-10-28')
    expect(result.resolveByDatetime).toBe('2026-10-28T23:59:59Z')
    expect(oracleSearch).not.toHaveBeenCalled()
  })

  it.each(['explicit_in_claim', 'from_sources'])('aborts the speculative lookup when the first draft reports %s', async basis => {
    mockDrafts({ ...BASE, dateBasis: basis })
    vi.mocked(lookupGroundedEventDate).mockResolvedValue({ status: 'unavailable', reason: 'cancelled' })

    const result = await generateExpressPrediction('some input')

    expect(lookupGroundedEventDate).toHaveBeenCalledTimes(1)
    expect((vi.mocked(lookupGroundedEventDate).mock.calls[0][3] as AbortSignal).aborted).toBe(true)
    expect(draftPrompts()).toHaveLength(1)
    expect(result.groundedDate).toEqual({ fired: false })
    expect(result.stageTimings).not.toHaveProperty('lookupMs')
    expect(result.stageTimings).not.toHaveProperty('redraftMs')
  })

  it.each([
    [{ status: 'no_date' } as const, { fired: true, status: 'no_date' }],
    [{ status: 'unavailable', reason: 'timeout' } as const, { fired: true, status: 'unavailable', reason: 'timeout' }],
  ])('keeps the first draft and its "assumed" warning when the lookup is %o', async (lookup, outcome) => {
    mockDrafts(BASE)
    vi.mocked(lookupGroundedEventDate).mockResolvedValue(lookup)

    const result = await generateExpressPrediction('some input')

    expect(draftPrompts()).toHaveLength(1)
    expect(result.dateBasis).toBe('assumed')
    expect(result.resolveByDatetime).toBe(BASE.resolveByDatetime)
    // daatan#2199: the unavailable reason is recorded with the attempt
    expect(result.groundedDate).toEqual(outcome)
    expect(result.stageTimings).toHaveProperty('lookupMs')
    expect(result.stageTimings).not.toHaveProperty('redraftMs')
  })

  describe('a near date that is one edition of a recurring publication (daatan#2297)', () => {
    const NOW = new Date('2026-11-23T12:00:00Z')
    const TIOBE_DRAFT = { ...BASE, claimText: 'Rust will be back in the TIOBE top 10 by December 31, 2027.', resolveByDatetime: '2027-12-31T23:59:59Z' }
    const NEXT_INDEX = { status: 'found' as const, event: 'TIOBE Index December 2026 release', date: '2026-12-01', sourceUrl: '' }
    const draft = (d: Record<string, unknown>) => async () => ({ prediction: d as never, search: null })

    it.each(['open', 'unknown'] as const)('drops the date and keeps the first draft when the check says %s', async verdict => {
      const redraft = vi.fn()
      vi.mocked(lookupGroundedEventDate).mockResolvedValueOnce(NEXT_INDEX)
      vi.mocked(checkGroundedDateRelease).mockResolvedValueOnce(verdict)
      const timings: Record<string, number> = {}

      const first = draft(TIOBE_DRAFT)
      const result = await draftWithGroundedDate('Rust will be back in the TIOBE top 10', '', NOW, async t => (t ? redraft() : first()), undefined, timings, false, null)

      expect(redraft).not.toHaveBeenCalled()
      expect(result.prediction.resolveByDatetime).toBe('2027-12-31T23:59:59Z')
      expect(result.groundedDate).toEqual({ fired: true, status: 'no_date', dropped: { event: NEXT_INDEX.event, date: '2026-12-01', release: verdict } })
      expect(timings).toHaveProperty('releaseCheckMs')
    })

    it('reads the input and the drafted claim, with the event and date the lookup named', async () => {
      vi.mocked(lookupGroundedEventDate).mockResolvedValueOnce(NEXT_INDEX)
      vi.mocked(checkGroundedDateRelease).mockResolvedValueOnce('open')

      await draftWithGroundedDate('Rust will be back in the TIOBE top 10', '', NOW, draft(TIOBE_DRAFT), undefined, {}, false, null)

      expect(checkGroundedDateRelease).toHaveBeenCalledWith(
        'Rust will be back in the TIOBE top 10', TIOBE_DRAFT.claimText, NEXT_INDEX.event, '2026-12-01',
      )
    })

    it('re-drafts with the date when the check says the edition is named', async () => {
      mockDrafts(BASE, REDRAFT)
      vi.mocked(lookupGroundedEventDate).mockResolvedValueOnce(FOUND)
      vi.mocked(checkGroundedDateRelease).mockResolvedValueOnce('named')

      const result = await generateExpressPrediction('some input')

      expect(draftPrompts()).toHaveLength(2)
      expect(result.groundedDate).toEqual({ fired: true, ...FOUND, adopted: true })
    })

    it('does not check a date further out than the gate', async () => {
      const far = { ...NEXT_INDEX, event: 'UEFA Champions League Final 2027', date: '2027-06-05' }
      vi.mocked(lookupGroundedEventDate).mockResolvedValueOnce(far)
      const timings: Record<string, number> = {}

      const result = await draftWithGroundedDate('input', '', NOW, draft(BASE), undefined, timings, false, null)

      expect(checkGroundedDateRelease).not.toHaveBeenCalled()
      expect(timings).not.toHaveProperty('releaseCheckMs')
      expect(result.groundedDate).toMatchObject({ fired: true, status: 'found', date: '2027-06-05' })
    })
  })

  it('keeps the first draft when the re-draft fails — losing the date must not lose the forecast', async () => {
    mockDrafts(BASE, new Error('all providers failed'))
    vi.mocked(lookupGroundedEventDate).mockResolvedValue(FOUND)

    const result = await generateExpressPrediction('some input')

    expect(result.resolveByDatetime).toBe(BASE.resolveByDatetime)
    expect(result.dateBasis).toBe('assumed')
    expect(result.groundedDate).toEqual({ fired: true, ...FOUND, adopted: false })
  })

  it('records adopted:false when the re-draft ignores the date, so the miss is measurable', async () => {
    mockDrafts(BASE, { ...BASE })
    vi.mocked(lookupGroundedEventDate).mockResolvedValue(FOUND)

    const result = await generateExpressPrediction('some input')

    expect(result.groundedDate).toMatchObject({ status: 'found', adopted: false })
    expect(result.dateBasis).toBe('assumed')
  })

  // daatan#2445: a looked-up date with no source is used, but the author is told to check it.
  describe('a looked-up date with no source (daatan#2445)', () => {
    // The recorded prod case (2026-11-26): the date of a new election, answered for a claim
    // about the next government.
    const RECORDED = {
      status: 'found' as const,
      event: 'Last possible deadline for forming a government or triggering new elections after the October 2026 Israeli election',
      date: '2027-05-25',
      sourceUrl: '',
    }
    const ON_RECORDED = { ...BASE, resolveByDatetime: '2027-05-25T23:59:59Z', dateBasis: 'from_sources' }

    it.each([false, true])('does not report it as from_sources (skipSources %s)', async skipSources => {
      mockDrafts(BASE, ON_RECORDED)
      vi.mocked(lookupGroundedEventDate).mockResolvedValue(RECORDED)

      const result = await generateExpressPrediction('An Arab party will be part of the next government', undefined, skipSources)

      expect(result.resolveByDatetime).toBe(ON_RECORDED.resolveByDatetime)
      expect(result.dateBasis).toBe('assumed')
      expect(result.isDefaultHorizonDate).toBe(false)
      expect(result.groundedDate).toEqual({ fired: true, ...RECORDED, adopted: true })
    })

    it('still warns when the date equals a default horizon', async () => {
      const yearEnd = `${new Date().getFullYear() + 1}-12-31`
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${yearEnd.slice(0, 4)}-03-01T12:00:00Z`) })
      try {
        mockDrafts(BASE, { ...ON_RECORDED, resolveByDatetime: `${yearEnd}T23:59:59Z` })
        vi.mocked(lookupGroundedEventDate).mockResolvedValue({ ...RECORDED, date: yearEnd })

        const result = await generateExpressPrediction('some input')

        expect(result.dateBasis).toBe('assumed')
        expect(result.isDefaultHorizonDate).toBe(false)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('omits the Source line when the lookup has no usable URL', async () => {
    mockDrafts(BASE, REDRAFT)
    vi.mocked(lookupGroundedEventDate).mockResolvedValue({ ...FOUND, sourceUrl: '' })

    await generateExpressPrediction('some input')

    // Adjacent lines: no empty "Source:" between the date and the closing sentence.
    expect(draftPrompts()[1]).toContain('Date: 2026-10-28\nThis date is stated')
  })

  it('still propagates a failure of the first draft — there is nothing to fall back to', async () => {
    mockDrafts(new Error('all providers failed'))

    vi.mocked(lookupGroundedEventDate).mockResolvedValue({ status: 'unavailable', reason: 'cancelled' })

    await expect(generateExpressPrediction('some input')).rejects.toThrow('all providers failed')
    // the speculative lookup was already running; it's aborted, not left to finish
    expect((vi.mocked(lookupGroundedEventDate).mock.calls[0][3] as AbortSignal).aborted).toBe(true)
  })

  it('overlaps the lookup with the first draft instead of running it after (#1890)', async () => {
    let releaseDraft!: () => void
    const draftGate = new Promise<void>(r => { releaseDraft = r })
    const queue: Array<Record<string, unknown>> = [BASE, REDRAFT]
    vi.mocked(llmService.generateContent).mockImplementation((async ({ schema }: { schema?: unknown }) => {
      if (!schema) return { text: 'topic' }
      const next = queue.shift()
      if (next === BASE) await draftGate
      return { text: JSON.stringify(next) }
    }) as never)
    vi.mocked(lookupGroundedEventDate).mockImplementation(async () => {
      // the first draft is still blocked here, so the lookup cannot have waited for it
      releaseDraft()
      return FOUND
    })

    const result = await generateExpressPrediction('The Fed cuts rates at its next meeting')

    expect(result.groundedDate).toMatchObject({ status: 'found', adopted: true })
    expect(result.stageTimings).toEqual(expect.objectContaining({ lookupMs: expect.any(Number), lookupWaitMs: expect.any(Number) }))
  })

  it('waits for the drafted claim before looking up a bare URL — the URL names no event', async () => {
    vi.mocked(fetchUrlContent).mockResolvedValue('Fed Watch. Markets expect a cut at the next meeting.')
    mockDrafts(BASE)
    vi.mocked(lookupGroundedEventDate).mockResolvedValue({ status: 'no_date' })

    await generateExpressPrediction('https://example.com/fed-watch')

    expect(lookupGroundedEventDate).toHaveBeenCalledTimes(1)
    expect(lookupGroundedEventDate).toHaveBeenCalledWith('https://example.com/fed-watch', BASE.claimText, expect.any(Date))
  })
})

// daatan#2290: the draft searches itself on the primary leg. The lookup is then only for a
// draft from a leg without search, and never started early.
describe('generateExpressPrediction — draft with Google Search (daatan#2290)', () => {
  /** Queue drafts as `[draft, queries]`; queries undefined = a leg without search answered. */
  function mockSearchDrafts(...drafts: Array<[Record<string, unknown>, number | undefined]>) {
    const queue = [...drafts]
    vi.mocked(llmService.generateContent).mockImplementation((async ({ schema }: { schema?: unknown }) => {
      if (!schema) return { text: 'topic' }
      const next = queue.shift()
      if (next === undefined) throw new Error('unexpected extra draft call')
      const [draft, queries] = next
      return { text: JSON.stringify(draft), ...(queries === undefined ? {} : { search: { queries } }) }
    }) as never)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(oracleSearch).mockResolvedValue([ARTICLE] as never)
    vi.mocked(llmService.primarySearches).mockReturnValue(true)
  })
  afterEach(() => {
    vi.mocked(llmService.primarySearches).mockReturnValue(false)
  })

  it('a searched draft keeps its "assumed" date: no lookup, no re-draft', async () => {
    mockSearchDrafts([BASE, 3])

    const result = await generateExpressPrediction('The Fed cuts rates at its next meeting')

    expect(lookupGroundedEventDate).not.toHaveBeenCalled()
    expect(draftPrompts()).toHaveLength(1)
    expect(result.groundedDate).toEqual({ fired: false })
    expect(result.draftSearch).toEqual({ queries: 3 })
  })

  it('sends the search note only in searchPrompt, ahead of the articles', async () => {
    mockSearchDrafts([REDRAFT, 1])

    await generateExpressPrediction('The Fed cuts rates at its next meeting')

    const req = vi.mocked(llmService.generateContent).mock.calls
      .map(([r]) => r as { prompt: string; searchPrompt?: string; schema?: unknown; googleSearch?: boolean })
      .find((r) => r.schema)!
    expect(req.prompt).not.toContain('[Web search available]')
    expect(req.searchPrompt).toContain('[Web search available]')
    expect(req.searchPrompt!.indexOf('[Web search available]')).toBeLessThan(req.searchPrompt!.indexOf('[Article 1]'))
  })

  it('a fallback draft without search still gets the lookup, after the draft and on the drafted claim', async () => {
    mockSearchDrafts([BASE, undefined], [REDRAFT, 2])
    vi.mocked(lookupGroundedEventDate).mockResolvedValue(FOUND)

    const result = await generateExpressPrediction('The Fed cuts rates at its next meeting')

    expect(lookupGroundedEventDate).toHaveBeenCalledTimes(1)
    expect(lookupGroundedEventDate).toHaveBeenCalledWith('The Fed cuts rates at its next meeting', BASE.claimText, expect.any(Date))
    expect(result.groundedDate).toEqual({ fired: true, ...FOUND, adopted: true })
    // The re-draft's own search, which is what produced the returned draft.
    expect(result.draftSearch).toEqual({ queries: 2 })
  })

  it('does not flag the year of a date the draft found by search', async () => {
    const searched = {
      ...BASE,
      claimText: 'A Democrat will win the next US presidential election.',
      resolveByDatetime: '2028-11-07T23:59:59Z',
      dateBasis: 'from_sources',
    }
    mockSearchDrafts([searched, 2])
    expect((await generateExpressPrediction('A Democrat wins the next US presidential election')).ungroundedYears).toEqual([])

    // Same draft, no search behind it: the year came from the model's memory.
    mockSearchDrafts([searched, 0])
    expect((await generateExpressPrediction('A Democrat wins the next US presidential election')).ungroundedYears).toEqual(['2028'])
  })
})

// #1890: the lookup needs only the user's input, so it starts beside moderation and search
// rather than beside the first draft, and every early way out of the attempt aborts it.
describe('generateExpressPrediction — lookup started beside search (#1890)', () => {
  const INPUT = 'The Fed cuts rates at its next meeting'

  /** The lookup stays in flight until it is aborted, like a slow grounded call. */
  function pendingLookup() {
    vi.mocked(lookupGroundedEventDate).mockImplementation((_input, _claim, _now, signal) => new Promise(resolve => {
      const cancelled = () => resolve({ status: 'unavailable', reason: 'cancelled' })
      if (signal!.aborted) cancelled()
      else signal!.addEventListener('abort', cancelled)
    }))
  }
  const lookupSignal = () => vi.mocked(lookupGroundedEventDate).mock.calls[0][3] as AbortSignal

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(oracleSearch).mockResolvedValue([ARTICLE] as never)
  })

  it('starts the lookup on the input before moderation, the search and the first draft', async () => {
    mockDrafts(BASE, REDRAFT)
    vi.mocked(lookupGroundedEventDate).mockResolvedValue(FOUND)

    await generateExpressPrediction(INPUT)

    const lookupOrder = vi.mocked(lookupGroundedEventDate).mock.invocationCallOrder[0]
    expect(lookupOrder).toBeLessThan(vi.mocked(checkContent).mock.invocationCallOrder[0])
    expect(lookupOrder).toBeLessThan(vi.mocked(oracleSearch).mock.invocationCallOrder[0])
    expect(lookupOrder).toBeLessThan(vi.mocked(llmService.generateContent).mock.invocationCallOrder[0])
    expect(lookupGroundedEventDate).toHaveBeenCalledTimes(1)
    expect(lookupGroundedEventDate).toHaveBeenCalledWith(INPUT, INPUT, expect.any(Date), expect.any(AbortSignal))
  })

  it('starts it beside moderation on the source-free path', async () => {
    let releaseModeration!: () => void
    vi.mocked(checkContent).mockImplementationOnce(() => new Promise(resolve => {
      releaseModeration = () => resolve({ isOffensive: false, reason: '' })
    }))
    mockDrafts(BASE, REDRAFT)
    vi.mocked(lookupGroundedEventDate).mockResolvedValue(FOUND)

    const pending = generateExpressPrediction(INPUT, undefined, true)
    await vi.waitFor(() => expect(checkContent).toHaveBeenCalled())
    expect(lookupGroundedEventDate).toHaveBeenCalledTimes(1)
    expect(llmService.generateContent).not.toHaveBeenCalled()
    releaseModeration()

    expect((await pending).groundedDate).toMatchObject({ status: 'found', adopted: true })
  })

  it('times the lookup from its own start and the wait from when the draft needed it', async () => {
    // The 2026-11-26 10:07 attempt: ~2.7 s before the draft, a 4.2 s draft, a 13.6 s lookup.
    // Started beside the draft, it waited 9.4 s; started beside search, 6.7 s.
    vi.useFakeTimers()
    try {
      const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
      vi.mocked(oracleSearch).mockImplementation(async () => { await sleep(2_700); return [ARTICLE] as never })
      const drafts: Array<[Record<string, unknown>, number]> = [[BASE, 4_200], [REDRAFT, 5_800]]
      vi.mocked(llmService.generateContent).mockImplementation((async ({ schema }: { schema?: unknown }) => {
        if (!schema) return { text: 'topic' }
        const [draft, ms] = drafts.shift()!
        await sleep(ms)
        return { text: JSON.stringify(draft) }
      }) as never)
      vi.mocked(lookupGroundedEventDate).mockImplementation(async () => { await sleep(13_600); return FOUND })

      const pending = generateExpressPrediction(INPUT)
      await vi.advanceTimersByTimeAsync(30_000)
      const { stageTimings } = await pending

      expect(stageTimings).toMatchObject({
        searchMs: 2_700, lookupMs: 13_600, lookupWaitMs: 6_700, redraftMs: 5_800, draftMs: 4_200 + 6_700 + 5_800,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('records no wait for a lookup longer than the draft but shorter than search plus draft', async () => {
    // Started beside the draft, this lookup would have been waited for 2 s.
    vi.useFakeTimers()
    try {
      const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
      vi.mocked(oracleSearch).mockImplementation(async () => { await sleep(5_000); return [ARTICLE] as never })
      vi.mocked(llmService.generateContent).mockImplementation((async ({ schema }: { schema?: unknown }) => {
        if (!schema) return { text: 'topic' }
        await sleep(4_000)
        return { text: JSON.stringify(BASE) }
      }) as never)
      vi.mocked(lookupGroundedEventDate).mockImplementation(async () => { await sleep(6_000); return { status: 'no_date' } })

      const pending = generateExpressPrediction(INPUT)
      await vi.advanceTimersByTimeAsync(20_000)
      const { stageTimings, groundedDate } = await pending

      expect(groundedDate).toEqual({ fired: true, status: 'no_date' })
      expect(stageTimings).toMatchObject({ lookupMs: 6_000, lookupWaitMs: 0, draftMs: 4_000 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts the lookup when moderation rejects the input', async () => {
    pendingLookup()
    vi.mocked(checkContent).mockResolvedValueOnce({ isOffensive: true, reason: 'nope' })

    await expect(generateExpressPrediction(INPUT)).rejects.toThrow(/OFFENSIVE_INPUT/)

    expect(lookupGroundedEventDate).toHaveBeenCalledTimes(1)
    expect(lookupSignal().aborted).toBe(true)
  })

  it('aborts the lookup when moderation rejects the input on the source-free path', async () => {
    pendingLookup()
    vi.mocked(checkContent).mockResolvedValueOnce({ isOffensive: true, reason: 'nope' })

    await expect(generateExpressPrediction(INPUT, undefined, true)).rejects.toThrow(/OFFENSIVE_INPUT/)

    expect(lookupSignal().aborted).toBe(true)
  })

  it('aborts the lookup when the search finds nothing', async () => {
    pendingLookup()
    vi.mocked(oracleSearch).mockResolvedValueOnce([])

    await expect(generateExpressPrediction(INPUT)).rejects.toThrow('NO_ARTICLES_FOUND')

    expect(lookupSignal().aborted).toBe(true)
  })

  it('aborts the lookup when the search fails', async () => {
    pendingLookup()
    vi.mocked(oracleSearch).mockRejectedValueOnce(new Error('Search API error: 429'))

    await expect(generateExpressPrediction(INPUT)).rejects.toThrow('Search API error: 429')

    expect(lookupSignal().aborted).toBe(true)
  })

  it('aborts the lookup as soon as the client goes away, mid-search', async () => {
    pendingLookup()
    mockDrafts(BASE)
    let releaseSearch!: () => void
    vi.mocked(oracleSearch).mockImplementationOnce(() => new Promise(resolve => { releaseSearch = () => resolve([ARTICLE] as never) }))
    const client = new AbortController()

    const pending = generateExpressPrediction(INPUT, undefined, false, undefined, client.signal)
    await vi.waitFor(() => expect(oracleSearch).toHaveBeenCalled())
    expect(lookupSignal().aborted).toBe(false)
    client.abort()
    expect(lookupSignal().aborted).toBe(true)
    releaseSearch()

    expect((await pending).groundedDate).toEqual({ fired: true, status: 'unavailable', reason: 'cancelled' })
  })

  it('starts the lookup already aborted when the client left before it started', async () => {
    pendingLookup()
    mockDrafts(BASE)
    const client = new AbortController()
    client.abort()

    await generateExpressPrediction(INPUT, undefined, false, undefined, client.signal)

    expect(lookupSignal().aborted).toBe(true)
  })
})

describe('draftWithGroundedDate — no lookup handed in (scripts/eval-express-grounded.ts)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('starts the lookup itself, beside the first draft', async () => {
    vi.mocked(lookupGroundedEventDate).mockResolvedValue(FOUND)
    const draft = vi.fn(async () => ({ prediction: BASE as never, search: null }))
      .mockResolvedValueOnce({ prediction: BASE as never, search: null })
      .mockResolvedValueOnce({ prediction: REDRAFT as never, search: null })
    const now = new Date('2026-11-29T12:00:00Z')

    const result = await draftWithGroundedDate('The Fed cuts rates', 'ARTICLES', now, draft, undefined, {}, false)

    expect(lookupGroundedEventDate).toHaveBeenCalledWith('The Fed cuts rates', 'The Fed cuts rates', now, expect.any(AbortSignal))
    expect(vi.mocked(lookupGroundedEventDate).mock.invocationCallOrder[0]).toBeLessThan(draft.mock.invocationCallOrder[0])
    expect(result.groundedDate).toMatchObject({ status: 'found', adopted: true })
  })
})
