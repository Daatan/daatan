import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  streamExpressDraft, suggestMarket, recheckClaimDefinedness, logDefinednessOverride, guessChances,
  createDraftForecast, publishForecast, type DraftStreamEvent,
} from '../expressApi'
import type { GeneratedPrediction } from '../expressFlow'

const logError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/client-logger', () => ({ createClientLogger: () => ({ error: logError, warn: vi.fn(), info: vi.fn() }) }))

const fetchMock = vi.fn<typeof fetch>()
beforeEach(() => {
  fetchMock.mockReset()
  logError.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.unstubAllGlobals() })

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const chunks = (...parts: string[]) => new Response(new ReadableStream({
  start(c) {
    for (const p of parts) c.enqueue(new TextEncoder().encode(p))
    c.close()
  },
}))
const line = (e: unknown) => JSON.stringify(e) + '\n'
const post = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const sent = (i = 0) => fetchMock.mock.calls[i]
const initOf = (i = 0) => fetchMock.mock.calls[i][1] as RequestInit

const draft: GeneratedPrediction = {
  claimText: 'Bitcoin will reach $100k',
  resolveByDatetime: '2030-06-30T12:00:00Z',
  detailsText: 'Context',
  tags: [' Crypto ', 'crypto', 'Markets'],
  resolutionRules: 'Resolved by CoinMarketCap',
  outcomeType: 'BINARY',
  options: [],
  probabilitySuggestion: 0,
  probabilityReasoning: 'Unlikely',
  newsAnchor: { url: 'https://example.com/a', title: 'Anchor', snippet: 'snip' },
  additionalLinks: [{ url: 'https://example.com/b', title: 'Second' }],
}

describe('streamExpressDraft', () => {
  const run = async (res: Response | Promise<Response>, input = { userInput: 'Bitcoin 100k', skipSources: true }) => {
    fetchMock.mockReturnValueOnce(Promise.resolve(res))
    const events: DraftStreamEvent[] = []
    const result = await streamExpressDraft(input, e => { events.push(e) })
    return { result, events }
  }

  it('posts the input as JSON and hands each line to onEvent in order', async () => {
    const { result, events } = await run(chunks(
      line({ stage: 'checking' }) + '\n  \n' + line({ stage: 'searching', data: { message: 'm' } }),
      line({ stage: 'complete', data: draft }),
    ))
    expect(sent()).toStrictEqual(['/api/forecasts/express/generate', post({ userInput: 'Bitcoin 100k', skipSources: true })])
    expect(events).toEqual([{ stage: 'checking' }, { stage: 'searching', data: { message: 'm' } }, { stage: 'complete', data: draft }])
    expect(result).toEqual({ ok: true, data: null })
  })

  it('keeps reading after an error event', async () => {
    const { result, events } = await run(chunks(
      line({ stage: 'error', error: 'GENERATION_FAILED', message: 'Failed: x' }),
      line({ stage: 'checking' }),
    ))
    expect(events.map(e => e.stage)).toEqual(['error', 'checking'])
    expect(result.ok).toBe(true)
  })

  it('holds a line split across chunks until its newline arrives (#2427); a line that is not JSON is logged and skipped', async () => {
    const done = line({ stage: 'complete', data: draft })
    const { result, events } = await run(chunks(done.slice(0, 30), done.slice(30) + 'not json\n' + line({ stage: 'analyzing' })))
    expect(events).toEqual([{ stage: 'complete', data: draft }, { stage: 'analyzing' }])
    expect(logError).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith({ err: expect.any(SyntaxError) }, 'Failed to parse stream data')
    expect(result.ok).toBe(true)
  })

  it('keeps a character whose bytes are split between chunks, and reads a last line with no newline', async () => {
    const bytes = new TextEncoder().encode(line({ stage: 'searching', data: { message: 'מחפש מקורות' } }) + JSON.stringify({ stage: 'analyzing' }))
    const cut = bytes.indexOf(0xd7) + 1 // inside the first two-byte Hebrew letter
    const { events } = await run(new Response(new ReadableStream({
      start(c) {
        c.enqueue(bytes.slice(0, cut))
        c.enqueue(bytes.slice(cut))
        c.close()
      },
    })))
    expect(events).toEqual([{ stage: 'searching', data: { message: 'מחפש מקורות' } }, { stage: 'analyzing' }])
    expect(logError).not.toHaveBeenCalled()
  })

  it('a throw from onEvent is logged the same way; later lines still arrive', async () => {
    fetchMock.mockResolvedValueOnce(chunks(line({ stage: 'checking' }) + line({ stage: 'searching' })))
    const seen: string[] = []
    const boom = new Error('handler')
    const result = await streamExpressDraft({ userInput: 'x', skipSources: false }, e => {
      seen.push(e.stage)
      if (e.stage === 'checking') throw boom
    })
    expect(seen).toEqual(['checking', 'searching'])
    expect(logError).toHaveBeenCalledWith({ err: boom }, 'Failed to parse stream data')
    expect(result.ok).toBe(true)
  })

  it('a non-OK response is an http error and is not read', async () => {
    const res = new Response('nope', { status: 503 })
    const { result, events } = await run(res)
    expect(result).toEqual({ ok: false, error: { kind: 'http', status: 503, body: undefined } })
    expect(res.bodyUsed).toBe(false)
    expect(events).toEqual([])
  })

  it('a response without a body is a no_body error', async () => {
    const { result } = await run(new Response(null, { status: 200 }))
    expect(result).toEqual({ ok: false, error: { kind: 'no_body' } })
  })

  it('a rejected fetch is a request error carrying what was thrown', async () => {
    const offline = new TypeError('Failed to fetch')
    const { result } = await run(Promise.reject(offline))
    expect(result).toEqual({ ok: false, error: { kind: 'request', cause: offline } })
  })

  it('a read failure mid-stream is a request error, after the lines before it', async () => {
    const reset = new Error('connection reset')
    const res = new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(line({ stage: 'checking' }))) },
      pull(c) { c.error(reset) },
    }))
    const { result, events } = await run(res)
    expect(events).toEqual([{ stage: 'checking' }])
    expect(result).toEqual({ ok: false, error: { kind: 'request', cause: reset } })
  })

  it('passes a signal through, and sends no signal key without one', async () => {
    const controller = new AbortController()
    fetchMock.mockResolvedValueOnce(chunks())
    await streamExpressDraft({ userInput: 'x', skipSources: false }, () => {}, controller.signal)
    expect(initOf().signal).toBe(controller.signal)

    await run(chunks())
    expect('signal' in initOf(1)).toBe(false)
  })
})

describe('suggestMarket', () => {
  const match = { externalMarketId: 'm1', provider: 'POLYMARKET', providerLabel: 'Polymarket', question: 'q', yesProbability: 40, url: 'u', score: 90 }

  it('sends the claim with the deadline as an ISO instant and returns the match', async () => {
    fetchMock.mockResolvedValueOnce(json({ match }))
    const result = await suggestMarket({ claimText: 'BTC', resolveBy: '2030-06-30T12:00:00Z' })
    expect(sent()).toStrictEqual(['/api/forecasts/suggest-market', post({ claimText: 'BTC', deadline: '2030-06-30T12:00:00.000Z' })])
    expect(result).toEqual({ ok: true, data: match })
  })

  it.each([undefined, '', 'not a date'])('omits the deadline for %o; no match is null', async (resolveBy) => {
    fetchMock.mockResolvedValueOnce(json({}))
    const result = await suggestMarket({ claimText: 'BTC', resolveBy })
    expect(JSON.parse(initOf().body as string)).toStrictEqual({ claimText: 'BTC' })
    expect(result).toEqual({ ok: true, data: null })
  })

  it('maps a refusal and a failed request', async () => {
    const offline = new Error('offline')
    fetchMock.mockResolvedValueOnce(json({}, 500)).mockRejectedValueOnce(offline)
    expect(await suggestMarket({ claimText: 'BTC', resolveBy: undefined })).toEqual({ ok: false, error: { kind: 'http', status: 500, body: undefined } })
    expect(await suggestMarket({ claimText: 'BTC', resolveBy: undefined })).toEqual({ ok: false, error: { kind: 'request', cause: offline } })
  })
})

describe('definedness', () => {
  const input = { userInput: 'typed', claimText: 'claim', resolutionRules: 'rules' }
  const unclear = { verdict: 'unclear', enforced: true, term: 'reach', question: 'q', options: ['a', 'b'] }

  it('recheck sends kind recheck and returns the verdict; a missing one is null', async () => {
    fetchMock.mockResolvedValueOnce(json({ definedness: unclear })).mockResolvedValueOnce(json({}))
    expect(await recheckClaimDefinedness(input)).toEqual({ ok: true, data: unclear })
    expect(sent()).toStrictEqual(['/api/forecasts/express/definedness', post({ kind: 'recheck', ...input })])
    expect(await recheckClaimDefinedness(input)).toEqual({ ok: true, data: null })
  })

  it('recheck maps a refusal and a failed request', async () => {
    const offline = new Error('offline')
    fetchMock.mockResolvedValueOnce(json({}, 502)).mockRejectedValueOnce(offline)
    expect(await recheckClaimDefinedness(input)).toEqual({ ok: false, error: { kind: 'http', status: 502, body: undefined } })
    expect(await recheckClaimDefinedness(input)).toEqual({ ok: false, error: { kind: 'request', cause: offline } })
  })

  it('override sends kind override with the term, and never rejects', async () => {
    const offline = new Error('offline')
    fetchMock.mockResolvedValueOnce(json({})).mockResolvedValueOnce(json({}, 500)).mockRejectedValueOnce(offline)
    const withTerm = { ...input, term: 'reach' }
    expect(await logDefinednessOverride(withTerm)).toEqual({ ok: true, data: null })
    expect(sent()).toStrictEqual(['/api/forecasts/express/definedness', post({ kind: 'override', ...withTerm })])
    expect(await logDefinednessOverride(withTerm)).toEqual({ ok: false, error: { kind: 'http', status: 500, body: undefined } })
    expect(await logDefinednessOverride(withTerm)).toEqual({ ok: false, error: { kind: 'request', cause: offline } })
  })

  it('override reaches fetch synchronously, before anything the caller starts next', () => {
    fetchMock.mockReturnValue(new Promise(() => {}))
    void logDefinednessOverride({ ...input, term: 'reach' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('guessChances', () => {
  it('sends the anchor and links as articles, the market price, and the signal', async () => {
    const controller = new AbortController()
    fetchMock.mockResolvedValueOnce(json({ probability: 42, reasoning: 'r', extra: 1 }))
    const result = await guessChances({
      ...draft,
      newsAnchor: { ...draft.newsAnchor!, source: 'Reuters' },
      market: { provider: 'P', providerLabel: 'P', question: 'q', url: 'u', probability: 37 },
    }, controller.signal)
    expect(sent()).toStrictEqual(['/api/forecasts/express/guess', {
      ...post({
        claimText: draft.claimText,
        detailsText: draft.detailsText,
        articles: [{ title: 'Anchor', source: 'Reuters', snippet: 'snip' }, { title: 'Second', source: 'Related', snippet: '' }],
        marketProbability: 37,
      }),
      signal: controller.signal,
    }])
    expect(result).toEqual({ ok: true, data: { probability: 42, reasoning: 'r' } })
  })

  it('falls back to "News" for an anchor without a source, and drops a missing market price', async () => {
    fetchMock.mockResolvedValueOnce(json({ probability: 1, reasoning: '' }))
    await guessChances({ ...draft, market: { provider: 'P', providerLabel: 'P', question: 'q', url: 'u', probability: null } })
    expect(JSON.parse(initOf().body as string)).toStrictEqual({
      claimText: draft.claimText,
      detailsText: draft.detailsText,
      articles: [{ title: 'Anchor', source: 'News', snippet: 'snip' }, { title: 'Second', source: 'Related', snippet: '' }],
    })
  })

  it('a refusal is an http error and is not read', async () => {
    const res = json({ error: 'busy' }, 429)
    fetchMock.mockResolvedValueOnce(res)
    expect(await guessChances(draft)).toEqual({ ok: false, error: { kind: 'http', status: 429, body: undefined } })
    expect(res.bodyUsed).toBe(false)
  })

  it('an abort is a request error carrying the AbortError', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    }))
    const pending = guessChances(draft, controller.signal)
    controller.abort()
    const result = await pending
    expect(result.ok).toBe(false)
    expect(result.ok ? null : result.error).toMatchObject({ kind: 'request', cause: { name: 'AbortError' } })
  })
})

describe('createDraftForecast', () => {
  it('sends the draft fields in this order, with tags normalized and a 0% estimate kept', async () => {
    fetchMock.mockResolvedValueOnce(json({ id: 'p1', status: 'DRAFT' }, 201))
    const result = await createDraftForecast(draft, { isPublic: false, asDaatan: true })
    expect(sent()).toStrictEqual(['/api/forecasts', post({
      claimText: draft.claimText,
      detailsText: draft.detailsText,
      resolutionRules: draft.resolutionRules,
      resolveByDatetime: draft.resolveByDatetime,
      outcomeType: 'BINARY',
      tags: ['Crypto', 'Markets'],
      newsAnchorUrl: 'https://example.com/a',
      newsAnchorTitle: 'Anchor',
      isPublic: false,
      asDaatan: true,
      confidence: 0,
    })])
    expect(result).toEqual({ ok: true, data: { id: 'p1', status: 'DRAFT' } })
  })

  it('multiple choice sends its options; no anchor or market is a manual source; no estimate sends no confidence', async () => {
    fetchMock.mockResolvedValue(json({ id: 'p1' }, 201))
    const mc = { ...draft, outcomeType: 'MULTIPLE_CHOICE' as const, options: ['A', 'B'], newsAnchor: null, probabilitySuggestion: null }
    await createDraftForecast(mc, { isPublic: true, asDaatan: false })
    expect(JSON.parse(initOf().body as string)).toMatchObject({ outcomePayload: { options: ['A', 'B'] }, source: 'manual', isPublic: true })
    expect(JSON.parse(initOf().body as string)).not.toHaveProperty('asDaatan')
    expect(JSON.parse(initOf().body as string)).not.toHaveProperty('confidence')

    fetchMock.mockResolvedValueOnce(json({ id: 'p2' }, 201))
    await createDraftForecast({ ...mc, externalMarketId: 'm1' }, { isPublic: true, asDaatan: false })
    expect(JSON.parse(initOf(1).body as string)).toMatchObject({ externalMarketId: 'm1' })
    expect(JSON.parse(initOf(1).body as string)).not.toHaveProperty('source')
  })

  it('a refusal carries the route\'s error body', async () => {
    const body = { error: 'Validation failed', details: [{ path: ['tags'] }] }
    fetchMock.mockResolvedValueOnce(json(body, 400))
    expect(await createDraftForecast(draft, { isPublic: true, asDaatan: false })).toEqual({ ok: false, error: { kind: 'http', status: 400, body } })
  })

  it('an error body that is not JSON, or a failed request, is a request error carrying what was thrown', async () => {
    const offline = new Error('offline')
    fetchMock.mockResolvedValueOnce(new Response('Bad gateway', { status: 502 })).mockRejectedValueOnce(offline)
    const notJson = await createDraftForecast(draft, { isPublic: true, asDaatan: false })
    expect(notJson.ok ? null : notJson.error).toMatchObject({ kind: 'request', cause: expect.any(SyntaxError) })
    expect(await createDraftForecast(draft, { isPublic: true, asDaatan: false })).toEqual({ ok: false, error: { kind: 'request', cause: offline } })
  })
})

describe('publishForecast', () => {
  it('posts with no headers or body', async () => {
    fetchMock.mockResolvedValueOnce(json({ id: 'p1', status: 'ACTIVE' }))
    expect(await publishForecast('p1')).toEqual({ ok: true, data: null })
    expect(sent()).toStrictEqual(['/api/forecasts/p1/publish', { method: 'POST' }])
  })

  it('maps a refusal with its body, and a failed request', async () => {
    const offline = new Error('offline')
    fetchMock.mockResolvedValueOnce(json({ error: 'Already published' }, 409)).mockRejectedValueOnce(offline)
    expect(await publishForecast('p1')).toEqual({ ok: false, error: { kind: 'http', status: 409, body: { error: 'Already published' } } })
    expect(await publishForecast('p1')).toEqual({ ok: false, error: { kind: 'request', cause: offline } })
  })
})
