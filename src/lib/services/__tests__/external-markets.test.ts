import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({
  prisma: {
    externalMarket: {
      upsert: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    externalMarketPriceSnapshot: {
      create: vi.fn(),
      createMany: vi.fn(),
      count: vi.fn(),
      findFirst: vi.fn(),
    },
    prediction: {
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  },
}))

vi.mock('@/lib/services/embedding', () => ({
  embedText: vi.fn(),
  embedAndStoreExternalMarket: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/services/context', () => ({ getLatestEvidenceEstimate: vi.fn() }))
vi.mock('@/lib/services/telegram', () => ({ notifyMarketDivergence: vi.fn(), notifyMarketClosedWhileOpen: vi.fn() }))

import {
  normalizeGammaMarket,
  normalizeKalshiMarket,
  parseKalshiCandlesticks,
  polymarketProvider,
  kalshiProvider,
  getProviderForUrl,
  resolveMarketByUrl,
  getLatestMarketPrice,
  syncLinkedMarkets,
  suggestMarkets,
  suggestMarketsForClaim,
  suggestMarketMatch,
  thresholdDirection,
  isOppositeDirection,
  buildMarketSearchQuery,
  deadlineWeight,
  parseHistoryPayload,
  samplePoints,
} from '../external-markets'
import { prisma } from '@/lib/prisma'
import { embedText, embedAndStoreExternalMarket } from '@/lib/services/embedding'
import { getLatestEvidenceEstimate } from '@/lib/services/context'
import { notifyMarketClosedWhileOpen, notifyMarketDivergence } from '@/lib/services/telegram'

/** Build a minimal fetch Response stand-in. */
function jsonResponse(data: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => data } as unknown as Response
}

/** A representative raw Gamma market row (outcomes/prices are JSON strings). */
function gammaRow(overrides: Record<string, unknown> = {}) {
  return {
    conditionId: '0xabc',
    slug: 'will-x-happen',
    question: 'Will X happen?',
    outcomes: '["Yes", "No"]',
    outcomePrices: '["0.68", "0.32"]',
    endDate: '2026-12-31T00:00:00Z',
    closed: false,
    ...overrides,
  }
}

/**
 * URL-aware fetch mock. `suggest()` hits `/public-search` (events→markets shape),
 * `fetchMarket()` hits `/markets?slug=` (a flat array), and history backfill hits
 * the CLOB `/prices-history` endpoint. Route each to the right shape; `searchRows`
 * populates the single search event's `markets[]`, and `eventSlug` is that event's
 * own slug (absent from the real payload's market rows — see normalizeGammaMarket).
 */
function gammaFetchMock(
  searchRows: Record<string, unknown>[],
  marketRows = [gammaRow()],
  history: { t: number; p: number }[] = [],
  eventSlug?: string,
) {
  return vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/public-search')) {
      return jsonResponse({ events: [{ slug: eventSlug, markets: searchRows }] })
    }
    if (String(input).includes('/prices-history')) {
      return jsonResponse({ history })
    }
    return jsonResponse(marketRows)
  })
}

describe('polymarketProvider.parseId', () => {
  it('extracts the slug from an event URL', () => {
    expect(polymarketProvider.parseId('https://polymarket.com/event/will-x-happen')).toBe('will-x-happen')
  })

  it('extracts the last segment from a nested market URL', () => {
    expect(polymarketProvider.parseId('https://polymarket.com/market/foo/will-x-happen/')).toBe('will-x-happen')
  })

  it('strips query strings', () => {
    expect(polymarketProvider.parseId('https://polymarket.com/event/will-x-happen?tid=1')).toBe('will-x-happen')
  })

  it('accepts a raw slug as-is', () => {
    expect(polymarketProvider.parseId('will-x-happen')).toBe('will-x-happen')
  })

  it('rejects non-polymarket URLs', () => {
    expect(polymarketProvider.parseId('https://example.com/event/foo')).toBeNull()
  })

  it('rejects lookalike hosts that merely contain polymarket.com', () => {
    expect(polymarketProvider.parseId('https://polymarket.com.evil.net/event/foo')).toBeNull()
    expect(polymarketProvider.parseId('https://evilpolymarket.com/event/foo')).toBeNull()
    expect(polymarketProvider.matchesUrl('https://polymarket.com.evil.net/event/foo')).toBe(false)
  })

  it('accepts polymarket subdomains', () => {
    expect(polymarketProvider.parseId('https://www.polymarket.com/event/foo')).toBe('foo')
  })
})

describe('getProviderForUrl', () => {
  it('routes polymarket.com to the Polymarket provider', () => {
    expect(getProviderForUrl('https://polymarket.com/event/x')?.id).toBe('POLYMARKET')
  })

  it('routes kalshi.com to the Kalshi provider', () => {
    expect(getProviderForUrl('https://kalshi.com/markets/x')?.id).toBe('KALSHI')
  })

  it('returns null for an unsupported host', () => {
    expect(getProviderForUrl('https://example.com/x')).toBeNull()
  })
})

describe('normalizeGammaMarket', () => {
  it('decodes JSON-string outcomes/prices and derives YES probability + url', () => {
    const m = normalizeGammaMarket(gammaRow())
    expect(m).not.toBeNull()
    expect(m!.provider).toBe('POLYMARKET')
    expect(m!.externalId).toBe('0xabc')
    expect(m!.url).toBe('https://polymarket.com/event/will-x-happen')
    expect(m!.outcomes).toEqual(['Yes', 'No'])
    expect(m!.yesProbability).toBe(68)
    expect(m!.resolvedOutcome).toBeNull()
  })

  it('uses the YES-labelled outcome regardless of order', () => {
    const m = normalizeGammaMarket(
      gammaRow({ outcomes: '["No", "Yes"]', outcomePrices: '["0.25", "0.75"]' }),
    )
    expect(m!.yesProbability).toBe(75)
  })

  it('marks a closed market resolved with the winning outcome', () => {
    const m = normalizeGammaMarket(gammaRow({ closed: true, outcomePrices: '["1.0", "0.0"]' }))
    expect(m!.closed).toBe(true)
    expect(m!.resolvedOutcome).toBe('Yes')
  })

  it('clamps and rounds out-of-range prices', () => {
    const m = normalizeGammaMarket(gammaRow({ outcomePrices: '["1.4", "-0.4"]' }))
    expect(m!.yesProbability).toBe(100)
  })

  it('returns null when required fields are missing', () => {
    expect(normalizeGammaMarket({ slug: 'x', question: 'y' })).toBeNull()
  })

  it('returns null when prices and outcomes mismatch', () => {
    expect(normalizeGammaMarket(gammaRow({ outcomePrices: '["0.5"]' }))).toBeNull()
  })
})

/**
 * `/event/{slug}` addresses an event, not a market. A grouped event (one question,
 * many deadlines) gives each market its own slug, so a URL built from the market
 * slug alone 404s — the bug these cover.
 */
describe('normalizeGammaMarket event-slug URLs', () => {
  it("builds /event/{event}/{market} from the row's nested parent event", () => {
    const m = normalizeGammaMarket(gammaRow({ events: [{ slug: 'the-event' }] }))
    expect(m!.url).toBe('https://polymarket.com/event/the-event/will-x-happen')
  })

  it('prefers an explicitly passed event slug over the nested one', () => {
    const m = normalizeGammaMarket(gammaRow({ events: [{ slug: 'nested' }] }), 'explicit')
    expect(m!.url).toBe('https://polymarket.com/event/explicit/will-x-happen')
  })

  it('falls back to the bare market slug when no event is known', () => {
    expect(normalizeGammaMarket(gammaRow())!.url).toBe('https://polymarket.com/event/will-x-happen')
    expect(normalizeGammaMarket(gammaRow({ events: [] }))!.url).toBe(
      'https://polymarket.com/event/will-x-happen',
    )
  })

  it('ignores a malformed nested event rather than emitting "undefined" in the path', () => {
    const m = normalizeGammaMarket(gammaRow({ events: [{ title: 'no slug here' }] }))
    expect(m!.url).toBe('https://polymarket.com/event/will-x-happen')
  })
})

describe('polymarketProvider.fetchMarket', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns the normalized first row', async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow()]))
    const m = await polymarketProvider.fetchMarket('will-x-happen')
    expect(m!.externalId).toBe('0xabc')
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/markets?slug=will-x-happen'),
      expect.any(Object),
    )
  })

  it('returns null on an empty result', async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([]))
    expect(await polymarketProvider.fetchMarket('nope')).toBeNull()
  })

  // Gamma leaves closed markets out of /markets?slug= unless closed=true (daatan#2366).
  it('finds a closed market with a second, closed=true lookup', async () => {
    const closedRow = gammaRow({ closed: true, outcomePrices: '["0", "1"]' })
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/markets?slug=')) return jsonResponse(url.includes('closed=true') ? [closedRow] : [])
      return jsonResponse(null, false, 404)
    })

    const m = await polymarketProvider.fetchMarket('will-x-happen')

    expect(m).toMatchObject({ externalId: '0xabc', closed: true, resolvedOutcome: 'No', yesProbability: 0 })
    const urls = vi.mocked(global.fetch).mock.calls.map(c => String(c[0]))
    expect(urls[0]).toMatch(/\/markets\?slug=will-x-happen$/)
    expect(urls[1]).toMatch(/\/markets\?slug=will-x-happen&closed=true$/)
    expect(urls.some(u => u.includes('/events?'))).toBe(false)
  })

  it('returns null on a non-OK response', async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse(null, false, 500))
    expect(await polymarketProvider.fetchMarket('boom')).toBeNull()
  })

  it('returns null when fetch throws', async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error('network'))
    expect(await polymarketProvider.fetchMarket('boom')).toBeNull()
  })

  /** Polymarket links a grouped event as `/event/{event}` with no market segment,
   *  so parseId hands us an event slug that `/markets?slug=` can never match. */
  describe('event-slug fallback', () => {
    /** `/markets?slug=` misses; `/events?slug=` returns one event with `markets`. */
    function eventFallbackMock(markets: Record<string, unknown>[]) {
      return vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/markets?slug=')) return jsonResponse([])
        if (url.includes('/events?slug=')) return jsonResponse([{ slug: 'the-event', markets }])
        return jsonResponse(null, false, 404)
      })
    }

    it('resolves an event slug to its most-traded open market', async () => {
      global.fetch = eventFallbackMock([
        gammaRow({ conditionId: '0xquiet', slug: 'by-july-31', volumeNum: 10 }),
        gammaRow({ conditionId: '0xbusy', slug: 'by-december-31', volumeNum: 9000 }),
      ])
      const m = await polymarketProvider.fetchMarket('the-event')
      expect(m!.externalId).toBe('0xbusy')
      expect(m!.url).toBe('https://polymarket.com/event/the-event/by-december-31')
    })

    it('skips closed markets when picking', async () => {
      global.fetch = eventFallbackMock([
        gammaRow({ conditionId: '0xdone', slug: 'by-june-30', volumeNum: 9000, closed: true }),
        gammaRow({ conditionId: '0xlive', slug: 'by-december-31', volumeNum: 10 }),
      ])
      expect((await polymarketProvider.fetchMarket('the-event'))!.externalId).toBe('0xlive')
    })

    it('returns null when the event has no open market', async () => {
      global.fetch = eventFallbackMock([gammaRow({ closed: true })])
      expect(await polymarketProvider.fetchMarket('the-event')).toBeNull()
    })
  })
})

describe('resolveMarketByUrl', () => {
  beforeEach(() => vi.clearAllMocks())

  it('parses, fetches and upserts the market keyed by provider+externalId', async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow()]))
    vi.mocked(prisma.externalMarket.upsert).mockResolvedValue({ id: 'm1' } as never)

    const result = await resolveMarketByUrl('https://polymarket.com/event/will-x-happen')

    expect(result).toEqual({ id: 'm1' })
    expect(prisma.externalMarket.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { provider_externalId: { provider: 'POLYMARKET', externalId: '0xabc' } },
      }),
    )
  })

  it('refuses a closed market unless allowClosed, without caching it', async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow({ closed: true, outcomePrices: '["1", "0"]' })]))

    expect(await resolveMarketByUrl('https://polymarket.com/event/will-x-happen')).toBeNull()
    expect(prisma.externalMarket.upsert).not.toHaveBeenCalled()
  })

  it('links a closed market when allowClosed (admin manual link), stored as resolved', async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow({ closed: true, outcomePrices: '["1", "0"]' })]))
    vi.mocked(prisma.externalMarket.upsert).mockResolvedValue({ id: 'm1' } as never)

    const result = await resolveMarketByUrl('https://polymarket.com/event/will-x-happen', { allowClosed: true })

    expect(result).toEqual({ id: 'm1' })
    expect(prisma.externalMarket.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ resolved: true, resolvedOutcome: 'Yes' }),
      }),
    )
  })

  it('returns null for an unsupported URL without calling the API', async () => {
    global.fetch = vi.fn()
    expect(await resolveMarketByUrl('https://example.com/x')).toBeNull()
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('returns null for a Kalshi URL when the market/event lookups both fail', async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse(null, false, 404))
    expect(await resolveMarketByUrl('https://kalshi.com/markets/abc')).toBeNull()
  })

  it('seeds an initial price snapshot when the market has none yet', async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow()])) // yesProbability 68
    vi.mocked(prisma.externalMarket.upsert).mockResolvedValue({ id: 'm1' } as never)
    vi.mocked(prisma.externalMarketPriceSnapshot.count).mockResolvedValue(0)

    await resolveMarketByUrl('https://polymarket.com/event/will-x-happen')

    expect(prisma.externalMarketPriceSnapshot.create).toHaveBeenCalledWith({
      data: { marketId: 'm1', probability: 68 },
    })
  })

  it('does not seed a snapshot when the market already has history', async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow()]))
    vi.mocked(prisma.externalMarket.upsert).mockResolvedValue({ id: 'm1' } as never)
    vi.mocked(prisma.externalMarketPriceSnapshot.count).mockResolvedValue(5)

    await resolveMarketByUrl('https://polymarket.com/event/will-x-happen')

    expect(prisma.externalMarketPriceSnapshot.create).not.toHaveBeenCalled()
  })

  it('embeds the market after upsert (daatan#1640)', async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow()]))
    vi.mocked(prisma.externalMarket.upsert).mockResolvedValue({ id: 'm1' } as never)

    await resolveMarketByUrl('https://polymarket.com/event/will-x-happen')

    expect(embedAndStoreExternalMarket).toHaveBeenCalledWith('m1', 'Will X happen?')
  })

  it('does not embed Kalshi markets (Kalshi Data ToU, retro#937)', async () => {
    global.fetch = kalshiFetchMock({
      market: kalshiRow(),
      event: { event_ticker: 'KXFED-27APR', series_ticker: 'KXFED' },
    })
    vi.mocked(prisma.externalMarket.upsert).mockResolvedValue({ id: 'k1' } as never)

    await resolveMarketByUrl('https://kalshi.com/markets/KXFED-27APR-T4.25')

    expect(prisma.externalMarket.upsert).toHaveBeenCalled()
    expect(embedAndStoreExternalMarket).not.toHaveBeenCalled()
  })

  it('does not let a failed embed fail the market resolution', async () => {
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow()]))
    vi.mocked(prisma.externalMarket.upsert).mockResolvedValue({ id: 'm1' } as never)
    vi.mocked(embedAndStoreExternalMarket).mockRejectedValueOnce(new Error('embed down'))

    const result = await resolveMarketByUrl('https://polymarket.com/event/will-x-happen')

    expect(result).toEqual({ id: 'm1' })
  })

  it('backfills provider history before seeding when the market has a history id', async () => {
    const past = Math.floor(Date.now() / 1000) - 86_400 // one day ago
    global.fetch = gammaFetchMock(
      [],
      [gammaRow({ clobTokenIds: '["yes-token", "no-token"]' })],
      [{ t: past, p: 0.4 }, { t: past + 3600, p: 0.55 }],
    )
    vi.mocked(prisma.externalMarket.upsert).mockResolvedValue({ id: 'm1' } as never)
    vi.mocked(prisma.externalMarketPriceSnapshot.count).mockResolvedValue(0)

    await resolveMarketByUrl('https://polymarket.com/event/will-x-happen')

    expect(prisma.externalMarketPriceSnapshot.createMany).toHaveBeenCalledWith({
      data: [
        { marketId: 'm1', probability: 40, createdAt: new Date(past * 1000) },
        { marketId: 'm1', probability: 55, createdAt: new Date((past + 3600) * 1000) },
      ],
    })
    // The live seed still lands after the historical points.
    expect(prisma.externalMarketPriceSnapshot.create).toHaveBeenCalledWith({
      data: { marketId: 'm1', probability: 68 },
    })
  })

  it('falls back to the plain seed when the history fetch fails', async () => {
    global.fetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('/prices-history')
        ? jsonResponse({}, false, 500)
        : jsonResponse([gammaRow({ clobTokenIds: '["yes-token", "no-token"]' })]),
    )
    vi.mocked(prisma.externalMarket.upsert).mockResolvedValue({ id: 'm1' } as never)
    vi.mocked(prisma.externalMarketPriceSnapshot.count).mockResolvedValue(0)

    await resolveMarketByUrl('https://polymarket.com/event/will-x-happen')

    expect(prisma.externalMarketPriceSnapshot.createMany).not.toHaveBeenCalled()
    expect(prisma.externalMarketPriceSnapshot.create).toHaveBeenCalledWith({
      data: { marketId: 'm1', probability: 68 },
    })
  })
})

describe('getLatestMarketPrice', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns the most recent snapshot probability', async () => {
    vi.mocked(prisma.externalMarketPriceSnapshot.findFirst).mockResolvedValue({ probability: 62 } as never)

    expect(await getLatestMarketPrice('m1')).toBe(62)
    expect(prisma.externalMarketPriceSnapshot.findFirst).toHaveBeenCalledWith({
      where: { marketId: 'm1' },
      orderBy: { createdAt: 'desc' },
      select: { probability: true },
    })
  })

  it('returns null when no snapshot exists yet', async () => {
    vi.mocked(prisma.externalMarketPriceSnapshot.findFirst).mockResolvedValue(null)
    expect(await getLatestMarketPrice('m1')).toBeNull()
  })
})

describe('price-history parsing', () => {
  it('parses CLOB points into snapshot-ready rows, clamped and sorted ascending', () => {
    const out = parseHistoryPayload({
      history: [
        { t: 200, p: 1.2 },
        { t: 100, p: 0.335 },
        { t: 150, p: -0.1 },
        { t: 'junk', p: 0.5 },
        { p: 0.5 },
      ],
    })
    expect(out).toEqual([
      { createdAt: new Date(100_000), probability: 34 },
      { createdAt: new Date(150_000), probability: 0 },
      { createdAt: new Date(200_000), probability: 100 },
    ])
  })

  it('returns empty for a malformed payload', () => {
    expect(parseHistoryPayload(null)).toEqual([])
    expect(parseHistoryPayload({ history: 'nope' })).toEqual([])
  })

  it('drops consecutive candles at the same price — a flat run is one measurement', () => {
    const out = parseHistoryPayload({
      history: [
        { t: 100, p: 0.2 },
        { t: 200, p: 0.2 },
        { t: 300, p: 0.2 },
        { t: 400, p: 0.5 },
        { t: 500, p: 0.5 },
      ],
    })
    expect(out).toEqual([
      { createdAt: new Date(100_000), probability: 20 },
      { createdAt: new Date(400_000), probability: 50 },
    ])
  })

  it('samplePoints keeps everything under the cap and always keeps the last point', () => {
    const points = Array.from({ length: 10 }, (_, i) => i)
    expect(samplePoints(points, 20)).toHaveLength(10)
    const sampled = samplePoints(points, 4)
    expect(sampled).toHaveLength(4)
    expect(sampled[0]).toBe(0)
    expect(sampled[sampled.length - 1]).toBe(9)
  })
})

describe('normalizeGammaMarket historyId', () => {
  it('picks the CLOB token aligned with the YES outcome', () => {
    const m = normalizeGammaMarket(
      gammaRow({
        outcomes: '["No", "Yes"]',
        outcomePrices: '["0.32", "0.68"]',
        clobTokenIds: '["no-token", "yes-token"]',
      }),
    )
    expect(m?.historyId).toBe('yes-token')
  })

  it('is null when the row carries no token ids', () => {
    expect(normalizeGammaMarket(gammaRow())?.historyId).toBeNull()
  })
})

describe('syncLinkedMarkets', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(prisma.$transaction).mockResolvedValue([] as never)
  })

  it('snapshots each linked market and reports counts', async () => {
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
      { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET' },
    ] as never)
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow()]))

    const result = await syncLinkedMarkets()

    expect(result).toEqual({ synced: 1, failed: 0 })
    expect(prisma.$transaction).toHaveBeenCalledOnce()
  })

  it('rewrites the stored URL so rows saved with the old market-slug path self-heal', async () => {
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
      { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET' },
    ] as never)
    global.fetch = vi
      .fn()
      .mockResolvedValue(jsonResponse([gammaRow({ events: [{ slug: 'the-event' }] })]))

    await syncLinkedMarkets()

    expect(prisma.externalMarket.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'm1' },
        data: expect.objectContaining({
          url: 'https://polymarket.com/event/the-event/will-x-happen',
        }),
      }),
    )
  })

  it('counts a market as failed when its fetch returns nothing', async () => {
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
      { id: 'm1', slug: 'gone', externalId: '0xabc', provider: 'POLYMARKET' },
    ] as never)
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([]))

    const result = await syncLinkedMarkets()

    expect(result).toEqual({ synced: 0, failed: 1 })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it('heals a pre-backfill market: fills history older than its only snapshot', async () => {
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
      { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET' },
    ] as never)
    const firstSnapshotAt = new Date('2026-07-01T00:00:00Z')
    const older = Math.floor(firstSnapshotAt.getTime() / 1000) - 86_400
    const newer = Math.floor(firstSnapshotAt.getTime() / 1000) + 86_400
    global.fetch = gammaFetchMock(
      [],
      [gammaRow({ clobTokenIds: '["yes-token", "no-token"]' })],
      [{ t: older, p: 0.25 }, { t: newer, p: 0.3 }],
    )
    vi.mocked(prisma.externalMarketPriceSnapshot.count).mockResolvedValue(1)
    vi.mocked(prisma.externalMarketPriceSnapshot.findFirst).mockResolvedValue({
      createdAt: firstSnapshotAt,
    } as never)

    const result = await syncLinkedMarkets()

    expect(result).toEqual({ synced: 1, failed: 0 })
    // Only the point OLDER than the existing snapshot is inserted.
    expect(prisma.externalMarketPriceSnapshot.createMany).toHaveBeenCalledWith({
      data: [{ marketId: 'm1', probability: 25, createdAt: new Date(older * 1000) }],
    })
  })

  it('does not attempt a heal when the series already has history', async () => {
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
      { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET' },
    ] as never)
    global.fetch = gammaFetchMock([], [gammaRow({ clobTokenIds: '["yes-token", "no-token"]' })])
    vi.mocked(prisma.externalMarketPriceSnapshot.count).mockResolvedValue(7)

    await syncLinkedMarkets()

    expect(prisma.externalMarketPriceSnapshot.createMany).not.toHaveBeenCalled()
  })

  it('skips writing a new snapshot when the price has not changed since the last sync', async () => {
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
      { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET' },
    ] as never)
    // gammaRow()'s default outcomePrices ["0.68", "0.32"] → market YES probability 68.
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow()]))
    vi.mocked(prisma.externalMarketPriceSnapshot.findFirst).mockResolvedValue({ probability: 68 } as never)

    const result = await syncLinkedMarkets()

    expect(result).toEqual({ synced: 1, failed: 0 })
    expect(prisma.externalMarketPriceSnapshot.create).not.toHaveBeenCalled()
    expect(prisma.externalMarket.update).toHaveBeenCalledOnce()
  })

  it('writes a new snapshot when the price has changed since the last sync', async () => {
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
      { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET' },
    ] as never)
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow()]))
    vi.mocked(prisma.externalMarketPriceSnapshot.findFirst).mockResolvedValue({ probability: 50 } as never)

    const result = await syncLinkedMarkets()

    expect(result).toEqual({ synced: 1, failed: 0 })
    expect(prisma.externalMarketPriceSnapshot.create).toHaveBeenCalledWith({
      data: { marketId: 'm1', probability: 68 },
    })
  })

  it('writes a snapshot on a market\'s first-ever sync (no prior snapshot to compare)', async () => {
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
      { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET' },
    ] as never)
    global.fetch = vi.fn().mockResolvedValue(jsonResponse([gammaRow()]))
    vi.mocked(prisma.externalMarketPriceSnapshot.findFirst).mockResolvedValue(null)

    await syncLinkedMarkets()

    expect(prisma.externalMarketPriceSnapshot.create).toHaveBeenCalledWith({
      data: { marketId: 'm1', probability: 68 },
    })
  })

  describe('market closed while its forecast is still open (daatan#2369)', () => {
    const resolveBy = new Date('2026-12-31T23:59:59Z')
    const linked = (status: string, overrides: Record<string, unknown> = {}) => ({
      id: 'p1',
      claimText: 'Will X happen?',
      slug: 'will-x-happen',
      externalMarketInverted: false,
      marketDivergenceAlertAt: null,
      status,
      resolveByDatetime: resolveBy,
      ...overrides,
    })
    const closedRow = () => gammaRow({ closed: true, outcomePrices: '["0", "1"]' })

    it('claims the flip once and alerts for each open forecast', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        {
          id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', resolved: false,
          predictions: [linked('ACTIVE'), linked('PENDING', { id: 'p2', externalMarketInverted: true }), linked('RESOLVED_WRONG', { id: 'p3' })],
        },
      ] as never)
      global.fetch = gammaFetchMock([], [closedRow()])

      const result = await syncLinkedMarkets()

      expect(result).toEqual({ synced: 1, failed: 0 })
      expect(prisma.externalMarket.updateMany).toHaveBeenCalledWith({
        where: { id: 'm1', resolved: false },
        data: { resolved: true },
      })
      expect(notifyMarketClosedWhileOpen).toHaveBeenCalledTimes(2)
      expect(notifyMarketClosedWhileOpen).toHaveBeenCalledWith(
        { id: 'p1', claimText: 'Will X happen?', slug: 'will-x-happen', status: 'ACTIVE', resolveByDatetime: resolveBy },
        expect.objectContaining({ provider: 'POLYMARKET', resolvedOutcome: 'No', inverted: false }),
      )
      expect(notifyMarketClosedWhileOpen).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'p2', status: 'PENDING' }),
        expect.objectContaining({ resolvedOutcome: 'No', inverted: true }),
      )
    })

    it('does not alert when another run already claimed the flip', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', resolved: false, predictions: [linked('ACTIVE')] },
      ] as never)
      global.fetch = gammaFetchMock([], [closedRow()])
      vi.mocked(prisma.externalMarket.updateMany).mockResolvedValueOnce({ count: 0 } as never)

      await syncLinkedMarkets()

      expect(notifyMarketClosedWhileOpen).not.toHaveBeenCalled()
    })

    it('stays quiet for a market already recorded as resolved', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', resolved: true, predictions: [linked('ACTIVE')] },
      ] as never)
      global.fetch = gammaFetchMock([], [closedRow()])

      await syncLinkedMarkets()

      expect(prisma.externalMarket.updateMany).not.toHaveBeenCalled()
      expect(notifyMarketClosedWhileOpen).not.toHaveBeenCalled()
    })

    it('neither claims nor alerts when every linked forecast is already resolved', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', resolved: false, predictions: [linked('RESOLVED_CORRECT')] },
      ] as never)
      global.fetch = gammaFetchMock([], [closedRow()])

      await syncLinkedMarkets()

      expect(prisma.externalMarket.updateMany).not.toHaveBeenCalled()
      expect(notifyMarketClosedWhileOpen).not.toHaveBeenCalled()
    })

    it('does not alert while the market is still open', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', resolved: false, predictions: [linked('ACTIVE')] },
      ] as never)
      global.fetch = gammaFetchMock([])
      vi.mocked(getLatestEvidenceEstimate).mockResolvedValue(null as never)

      await syncLinkedMarkets()

      expect(prisma.externalMarket.updateMany).not.toHaveBeenCalled()
      expect(notifyMarketClosedWhileOpen).not.toHaveBeenCalled()
    })
  })

  describe('market vs Oracul divergence', () => {
    // gammaRow()'s default outcomePrices ["0.68", "0.32"] → market YES probability 68.
    const prediction = (overrides: Record<string, unknown> = {}) => ({
      id: 'p1',
      claimText: 'Will X happen?',
      slug: 'will-x-happen',
      externalMarketInverted: false,
      marketDivergenceAlertAt: null,
      ...overrides,
    })

    beforeEach(() => {
      global.fetch = gammaFetchMock([])
    })

    it('records a closed market as resolved and skips the divergence check', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', predictions: [prediction()] },
      ] as never)
      global.fetch = gammaFetchMock([], [gammaRow({ closed: true, outcomePrices: '["0", "1"]' })])
      vi.mocked(getLatestEvidenceEstimate).mockResolvedValue({ externalProbability: 90, createdAt: new Date() } as never)

      const result = await syncLinkedMarkets()

      expect(result).toEqual({ synced: 1, failed: 0 })
      expect(prisma.externalMarket.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'm1' },
          data: expect.objectContaining({ resolved: true, resolvedOutcome: 'No' }),
        }),
      )
      // market 0 vs ours 90 would be a 90pt gap on an open market.
      expect(getLatestEvidenceEstimate).not.toHaveBeenCalled()
      expect(prisma.prediction.updateMany).not.toHaveBeenCalled()
      expect(notifyMarketDivergence).not.toHaveBeenCalled()
    })

    it('notifies and stamps the alert when the gap first crosses the threshold', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', predictions: [prediction()] },
      ] as never)
      vi.mocked(getLatestEvidenceEstimate).mockResolvedValue({ externalProbability: 40, createdAt: new Date() } as never)
      vi.mocked(prisma.prediction.updateMany).mockResolvedValue({ count: 1 } as never)

      await syncLinkedMarkets()

      // market 68 vs oracle 40 → 28pt gap, above the 20pt threshold.
      expect(prisma.prediction.updateMany).toHaveBeenCalledWith({
        where: { id: 'p1', marketDivergenceAlertAt: null },
        data: { marketDivergenceAlertAt: expect.any(Date) },
      })
      expect(notifyMarketDivergence).toHaveBeenCalledWith(
        { id: 'p1', claimText: 'Will X happen?', slug: 'will-x-happen' },
        68,
        40,
        28,
        'two-sided',
      )
    })

    it('does not notify when a concurrent run already claimed the crossing', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', predictions: [prediction()] },
      ] as never)
      vi.mocked(getLatestEvidenceEstimate).mockResolvedValue({ externalProbability: 40, createdAt: new Date() } as never)
      // Another runner already flipped null → set between our read and our claim attempt.
      vi.mocked(prisma.prediction.updateMany).mockResolvedValue({ count: 0 } as never)

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).not.toHaveBeenCalled()
    })

    it('does not re-notify while already alerted and still divergent', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        {
          id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET',
          predictions: [prediction({ marketDivergenceAlertAt: new Date('2026-07-01') })],
        },
      ] as never)
      vi.mocked(getLatestEvidenceEstimate).mockResolvedValue({ externalProbability: 40, createdAt: new Date() } as never)

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).not.toHaveBeenCalled()
      expect(prisma.prediction.update).not.toHaveBeenCalled()
    })

    it('re-arms (clears the alert) once the gap closes', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        {
          id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET',
          predictions: [prediction({ marketDivergenceAlertAt: new Date('2026-07-01') })],
        },
      ] as never)
      // market 68 vs oracle 60 → 8pt gap, back under the threshold.
      vi.mocked(getLatestEvidenceEstimate).mockResolvedValue({ externalProbability: 60, createdAt: new Date() } as never)

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).not.toHaveBeenCalled()
      expect(prisma.prediction.update).toHaveBeenCalledWith({
        where: { id: 'p1' },
        data: { marketDivergenceAlertAt: null },
      })
    })

    it('stays alerted in the hysteresis band (below the alert threshold but above the rearm bar)', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        {
          id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET',
          predictions: [prediction({ marketDivergenceAlertAt: new Date('2026-07-01') })],
        },
      ] as never)
      // market 68 vs oracle 50 → 18pt gap: under the 20pt alert bar but above
      // the 15pt rearm bar, so it must neither re-notify nor clear the alert.
      vi.mocked(getLatestEvidenceEstimate).mockResolvedValue({ externalProbability: 50, createdAt: new Date() } as never)

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).not.toHaveBeenCalled()
      expect(prisma.prediction.update).not.toHaveBeenCalled()
      expect(prisma.prediction.updateMany).not.toHaveBeenCalled()
    })

    it('inverts the market probability for a prediction linked in the opposite direction', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', predictions: [prediction({ externalMarketInverted: true })] },
      ] as never)
      // Inverted: 100 - 68 = 32 vs oracle 40 → 8pt gap, under the threshold.
      vi.mocked(getLatestEvidenceEstimate).mockResolvedValue({ externalProbability: 40, createdAt: new Date() } as never)

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).not.toHaveBeenCalled()
    })

    // daatan#2141 — gammaRow's market (YES 68) gets an explicit endDate below;
    // our claim deadline is set relative to it.
    const MARKET_END = '2026-12-31T00:00:00Z'
    // The bound also depends on whether that date has passed (daatan#2522), so pin the clock.
    beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-01T00:00:00Z'), toFake: ['Date'] }))
    afterEach(() => vi.useRealTimers())
    const withEnd = (predictions: unknown[]) => {
      global.fetch = gammaFetchMock([], [gammaRow({ endDate: MARKET_END })])
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', predictions },
      ] as never)
    }

    it('compares against the published confidence, not the evidence anchor', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', predictions: [prediction({ confidence: 40 })] },
      ] as never)
      // Anchor agrees with the market (8pt) but the published estimate is 28pt off.
      vi.mocked(getLatestEvidenceEstimate).mockResolvedValue({ externalProbability: 60, createdAt: new Date() } as never)
      vi.mocked(prisma.prediction.updateMany).mockResolvedValue({ count: 1 } as never)

      await syncLinkedMarkets()

      expect(getLatestEvidenceEstimate).not.toHaveBeenCalled()
      expect(notifyMarketDivergence).toHaveBeenCalledWith(expect.anything(), 68, 40, 28, 'two-sided')
    })

    it('ARRIVAL + later market: ours below the market is consistent — no alert', async () => {
      withEnd([prediction({ confidence: 40, claimDirection: 'ARRIVAL', claimDeadline: new Date('2026-12-09T00:00:00Z') })])

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).not.toHaveBeenCalled()
      expect(prisma.prediction.updateMany).not.toHaveBeenCalled()
    })

    it('ARRIVAL + later market: ours above the upper bound alerts', async () => {
      withEnd([prediction({ confidence: 95, claimDirection: 'ARRIVAL', claimDeadline: new Date('2026-12-09T00:00:00Z') })])
      vi.mocked(prisma.prediction.updateMany).mockResolvedValue({ count: 1 } as never)

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).toHaveBeenCalledWith(expect.anything(), 68, 95, 27, 'upper')
    })

    it('ARRIVAL + later market: re-arms a stale alert when the gap is on the benign side', async () => {
      // The Knesset-Speaker shape: market 68, ours 40, alert already stamped by the
      // old two-sided rule. Directional gap is −28 → clears.
      withEnd([prediction({
        confidence: 40,
        claimDirection: 'ARRIVAL',
        claimDeadline: new Date('2026-12-09T00:00:00Z'),
        marketDivergenceAlertAt: new Date('2026-11-09'),
      })])

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).not.toHaveBeenCalled()
      expect(prisma.prediction.update).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { marketDivergenceAlertAt: null } })
    })

    it('ARRIVAL + earlier market: only ours below the lower bound alerts', async () => {
      withEnd([prediction({ confidence: 40, claimDirection: 'ARRIVAL', claimDeadline: new Date('2027-03-01T00:00:00Z') })])
      vi.mocked(prisma.prediction.updateMany).mockResolvedValue({ count: 1 } as never)

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).toHaveBeenCalledWith(expect.anything(), 68, 40, 28, 'lower')
    })

    it('daatan#2522: an end date long past on an open market alerts on either side', async () => {
      // Election day as the end date, market still open six weeks later.
      vi.setSystemTime(new Date('2027-02-15T00:00:00Z'))
      withEnd([prediction({ confidence: 97, claimDirection: 'ARRIVAL', claimDeadline: new Date('2027-03-01T00:00:00Z') })])
      vi.mocked(prisma.prediction.updateMany).mockResolvedValue({ count: 1 } as never)

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).toHaveBeenCalledWith(expect.anything(), 68, 97, 29, 'two-sided')
    })

    it('SURVIVAL + later market: market is a lower bound — ours above it is fine', async () => {
      withEnd([prediction({ confidence: 95, claimDirection: 'SURVIVAL', claimDeadline: new Date('2026-12-09T00:00:00Z') })])

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).not.toHaveBeenCalled()
    })

    it('same deadline (within 3 days) keeps the two-sided rule', async () => {
      withEnd([prediction({ confidence: 40, claimDirection: 'ARRIVAL', claimDeadline: new Date('2026-12-29T00:00:00Z') })])
      vi.mocked(prisma.prediction.updateMany).mockResolvedValue({ count: 1 } as never)

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).toHaveBeenCalledWith(expect.anything(), 68, 40, 28, 'two-sided')
    })

    it('skips a prediction with no Oracul estimate yet', async () => {
      vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
        { id: 'm1', slug: 'will-x-happen', externalId: '0xabc', provider: 'POLYMARKET', predictions: [prediction()] },
      ] as never)
      vi.mocked(getLatestEvidenceEstimate).mockResolvedValue(null)

      await syncLinkedMarkets()

      expect(notifyMarketDivergence).not.toHaveBeenCalled()
      expect(prisma.prediction.update).not.toHaveBeenCalled()
    })
  })
})

describe('suggestMarkets', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns normalized candidates from public-search events with provider + url', async () => {
    global.fetch = gammaFetchMock([gammaRow()])
    const out = await suggestMarkets('will x happen')
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      provider: 'POLYMARKET',
      externalId: '0xabc',
      yesProbability: 68,
      url: 'https://polymarket.com/event/will-x-happen',
    })
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/public-search?q='),
      expect.any(Object),
    )
  })

  it("builds suggestion URLs from the enclosing event's slug, not the market slug", async () => {
    // public-search market rows carry no `events[]` of their own, so the parent
    // slug can only come from the enclosing event. Without it, every suggestion
    // for a grouped event links to a 404.
    global.fetch = gammaFetchMock([gammaRow()], [gammaRow()], [], 'the-event')
    const out = await suggestMarkets('will x happen')
    expect(out[0].url).toBe('https://polymarket.com/event/the-event/will-x-happen')
  })

  it('skips closed markets and dedupes by externalId', async () => {
    global.fetch = gammaFetchMock([
      gammaRow({ conditionId: '0xopen', slug: 'a' }),
      gammaRow({ conditionId: '0xopen', slug: 'a' }), // dup
      gammaRow({ conditionId: '0xclosed', slug: 'b', closed: true }),
    ])
    const out = await suggestMarkets('will x happen')
    expect(out).toHaveLength(1)
    expect(out[0].externalId).toBe('0xopen')
  })

  it('retries with the first two words when the full query finds nothing', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/public-search')) {
        // Empty unless the query is exactly the two-word fallback "iran peace".
        const hit = url.endsWith('q=' + encodeURIComponent('iran peace'))
        return jsonResponse({ events: hit ? [{ markets: [gammaRow()] }] : [] })
      }
      return jsonResponse([gammaRow()])
    })
    global.fetch = fetchSpy
    const out = await suggestMarkets('iran peace deal memorandum')
    expect(out).toHaveLength(1)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('returns [] for an empty query without calling the API', async () => {
    global.fetch = vi.fn()
    expect(await suggestMarkets('  ')).toEqual([])
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('keeps at most two markets per event, most-traded first', async () => {
    // All three sit in a single search event; the cap + volume ranking keep the
    // two highest-volume ones and drop the rest so one event can't flood recall.
    global.fetch = gammaFetchMock([
      gammaRow({ conditionId: '0xa', slug: 'a', volume: '10' }),
      gammaRow({ conditionId: '0xb', slug: 'b', volume: '100' }),
      gammaRow({ conditionId: '0xc', slug: 'c', volume: '50' }),
    ])
    const out = await suggestMarkets('will x happen')
    expect(out.map(m => m.externalId)).toEqual(['0xb', '0xc'])
  })
})

describe('buildMarketSearchQuery', () => {
  it('reduces a verbose claim to salient keywords and drops boilerplate', () => {
    const q = buildMarketSearchQuery(
      'A memorandum of understanding (MoU) or a peace deal between Iran and the USA will be officially signed',
    )
    // Parenthetical "(MoU)" and stopwords/boilerplate ("officially", "signed") gone.
    expect(q).not.toContain('mou')
    expect(q).not.toContain('officially')
    expect(q).not.toContain('signed')
    // "usa" normalized to "us" (the literal token "usa" zeroes out Polymarket search).
    expect(q).not.toMatch(/\busa\b/)
    expect(q.split(' ')).toContain('iran')
    expect(q.split(' ')).toContain('peace')
  })

  it('promotes capitalized proper nouns to the front even without entities', () => {
    // Polymarket weights leading tokens, so "Iran"/"USA" must lead, not the
    // boilerplate "memorandum"/"understanding" that opens the sentence.
    const q = buildMarketSearchQuery(
      'A memorandum of understanding (MoU) or a peace deal between Iran and the USA will be officially signed',
    )
    expect(q.split(' ').slice(0, 2)).toEqual(['iran', 'us'])
  })

  it('caps the query length', () => {
    const q = buildMarketSearchQuery(
      'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo',
    )
    expect(q.split(' ').length).toBeLessThanOrEqual(6)
  })

  it('puts extracted entities first and dedupes', () => {
    const q = buildMarketSearchQuery('peace deal happens', ['Iran', 'Iran'])
    expect(q.startsWith('iran')).toBe(true)
    expect(q.split(' ').filter(w => w === 'iran')).toHaveLength(1)
  })
})

describe('suggestMarketsForClaim', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Reset after any earlier describe block (e.g. syncLinkedMarkets) left
    // findMany permanently pointed at unrelated fixture data — clearAllMocks
    // resets calls, not implementations set via mockResolvedValue.
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([])
  })

  it('re-ranks candidates by similarity to the claim', async () => {
    global.fetch = gammaFetchMock([
      gammaRow({ conditionId: '0xfar', slug: 'far', question: 'Unrelated question?' }),
      gammaRow({ conditionId: '0xnear', slug: 'near', question: 'Iran peace deal signed?' }),
    ])
    vi.mocked(embedText).mockImplementation(async (t: string) =>
      t.includes('Iran') ? [1, 0, 0] : [0, 1, 0],
    )
    const out = await suggestMarketsForClaim('Will Iran sign a peace deal?', ['Iran'])
    expect(out[0].externalId).toBe('0xnear')
  })

  it('returns [] when embeddings are unavailable (no unscored fallback)', async () => {
    global.fetch = gammaFetchMock([
      gammaRow({ conditionId: '0x1', slug: 's1' }),
      gammaRow({ conditionId: '0x2', slug: 's2' }),
    ])
    vi.mocked(embedText).mockResolvedValue(null)
    const out = await suggestMarketsForClaim('Will Iran sign a peace deal?', ['Iran'])
    expect(out).toEqual([])
  })

  it('drops candidates below the similarity floor, returning [] when none clear it', async () => {
    global.fetch = gammaFetchMock([
      gammaRow({ conditionId: '0xfar', slug: 'far', question: 'Totally unrelated question?' }),
    ])
    // Claim and candidate embed orthogonally → cosine 0, under PANEL_MATCH_FLOOR.
    vi.mocked(embedText).mockImplementation(async (t: string) =>
      t.includes('Iran') ? [1, 0, 0] : [0, 1, 0],
    )
    const out = await suggestMarketsForClaim('Will Iran sign a peace deal?', ['Iran'])
    expect(out).toEqual([])
  })

  it('attaches a 0–100 match score to each returned candidate', async () => {
    global.fetch = gammaFetchMock([
      gammaRow({ conditionId: '0xnear', slug: 'near', question: 'Iran peace deal signed?' }),
    ])
    vi.mocked(embedText).mockResolvedValue([1, 0, 0]) // claim == candidate → cosine 1
    const out = await suggestMarketsForClaim('Will Iran sign a peace deal?', ['Iran'])
    expect(out).toHaveLength(1)
    expect(out[0].score).toBe(100)
  })

  it('down-ranks an equally-similar market whose resolution date is far from the deadline', async () => {
    // Both candidates are textually identical (cosine 1); only the resolution
    // date differs — the one a year off the deadline must lose.
    global.fetch = gammaFetchMock([
      gammaRow({ conditionId: '0xfar', slug: 'far', endDate: '2027-12-31T00:00:00Z' }),
      gammaRow({ conditionId: '0xnear', slug: 'near', endDate: '2026-06-30T00:00:00Z' }),
    ])
    vi.mocked(embedText).mockResolvedValue([1, 0, 0])
    const out = await suggestMarketsForClaim(
      'Will X happen by mid 2026?',
      [],
      5,
      new Date('2026-06-30T00:00:00Z'),
    )
    expect(out[0].externalId).toBe('0xnear')
  })

  /**
   * daatan#1640: a candidate already cached with a non-null embedding must reuse
   * it instead of paying another embedText() call — that redundant re-embed on
   * every suggest, proportional to candidate count, is what the issue filed.
   */
  it('reuses a cached candidate embedding instead of re-embedding it', async () => {
    global.fetch = gammaFetchMock([gammaRow()]) // externalId '0xabc', provider POLYMARKET
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
      { id: 'cached-1', provider: 'POLYMARKET', externalId: '0xabc' },
    ] as never)
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ id: 'cached-1', vec: '[1,0,0]' }] as never)
    vi.mocked(embedText).mockResolvedValue([1, 0, 0]) // claim vector only

    const out = await suggestMarketsForClaim('Will X happen?', [])

    expect(out).toHaveLength(1)
    // embedText called once — for the claim — never for the cached candidate.
    expect(embedText).toHaveBeenCalledTimes(1)
  })

  it('falls back to embedText for a candidate with no cached row', async () => {
    global.fetch = gammaFetchMock([gammaRow()])
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([])
    vi.mocked(embedText).mockResolvedValue([1, 0, 0])

    const out = await suggestMarketsForClaim('Will X happen?', [])

    expect(out).toHaveLength(1)
    expect(embedText).toHaveBeenCalledTimes(2) // claim + the one live-embedded candidate
  })
})

describe('suggestMarketMatch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(prisma.externalMarket.upsert).mockResolvedValue({ id: 'm1' } as never)
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([])
  })

  it('returns the best candidate when similarity clears the threshold', async () => {
    global.fetch = gammaFetchMock([gammaRow()])
    vi.mocked(embedText).mockResolvedValue([1, 0, 0]) // claim == candidate → cosine 1

    const match = await suggestMarketMatch('Will X definitely happen this year?')

    expect(match).not.toBeNull()
    expect(match!.externalMarketId).toBe('m1')
    expect(match!.score).toBe(100)
    expect(match!.providerLabel).toBe('Polymarket')
  })

  it('returns null when no candidate is similar enough', async () => {
    global.fetch = gammaFetchMock([gammaRow()])
    vi.mocked(embedText).mockImplementation(async (t: string) =>
      t.includes('definitely') ? [1, 0, 0] : [0, 1, 0], // orthogonal → cosine 0
    )

    expect(await suggestMarketMatch('Will X definitely happen this year?')).toBeNull()
  })

  it('returns null when embeddings are unavailable', async () => {
    global.fetch = gammaFetchMock([gammaRow()])
    vi.mocked(embedText).mockResolvedValue(null)

    expect(await suggestMarketMatch('Will X definitely happen this year?')).toBeNull()
  })

  it('returns null for a too-short claim without calling out', async () => {
    global.fetch = vi.fn()
    expect(await suggestMarketMatch('short')).toBeNull()
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('rejects a same-question match whose market resolves far from the deadline', async () => {
    // cosine 1, but the only candidate resolves ~2 years off → adjusted score
    // decays below MATCH_THRESHOLD, so it must not auto-link (the Knicks mislink).
    global.fetch = gammaFetchMock([gammaRow({ endDate: '2027-12-31T00:00:00Z' })])
    vi.mocked(embedText).mockResolvedValue([1, 0, 0])
    const match = await suggestMarketMatch(
      'Will X definitely happen this year?',
      new Date('2026-01-01T00:00:00Z'),
    )
    expect(match).toBeNull()
  })

  it('keeps a same-question match when the market resolves near the deadline', async () => {
    global.fetch = gammaFetchMock([gammaRow({ endDate: '2026-12-31T00:00:00Z' })])
    vi.mocked(embedText).mockResolvedValue([1, 0, 0])
    const match = await suggestMarketMatch(
      'Will X definitely happen this year?',
      new Date('2026-12-15T00:00:00Z'), // 16 days < grace → no penalty
    )
    expect(match).not.toBeNull()
    expect(match!.score).toBe(100)
  })

  it('skips a near-identical market on the opposite side of the threshold (daatan#2072)', async () => {
    global.fetch = gammaFetchMock([
      gammaRow({ question: 'Will Bitcoin dip to $55,000 by December 31, 2026?' }),
    ])
    vi.mocked(embedText).mockResolvedValue([1, 0, 0]) // cosine 1 — only the guard can reject it

    expect(await suggestMarketMatch('Bitcoin will reach $150,000 by December 31, 2026')).toBeNull()
  })

  it('keeps a same-direction market with a different threshold', async () => {
    global.fetch = gammaFetchMock([
      gammaRow({ question: 'Will Bitcoin reach $200,000 by December 31, 2026?' }),
    ])
    vi.mocked(embedText).mockResolvedValue([1, 0, 0])

    expect(await suggestMarketMatch('Bitcoin will reach $150,000 by December 31, 2026')).not.toBeNull()
  })

  it('reuses a cached candidate embedding instead of re-embedding it (daatan#1640)', async () => {
    global.fetch = gammaFetchMock([gammaRow()])
    vi.mocked(prisma.externalMarket.findMany).mockResolvedValue([
      { id: 'cached-1', provider: 'POLYMARKET', externalId: '0xabc' },
    ] as never)
    vi.mocked(prisma.$queryRaw).mockResolvedValue([{ id: 'cached-1', vec: '[1,0,0]' }] as never)
    vi.mocked(embedText).mockResolvedValue([1, 0, 0]) // claim vector only

    const match = await suggestMarketMatch('Will X definitely happen this year?')

    expect(match).not.toBeNull()
    expect(embedText).toHaveBeenCalledTimes(1) // claim only — candidate reused the cache
  })
})

describe('deadlineWeight', () => {
  it('is 1 within the grace window or when a date is unknown', () => {
    const d = new Date('2026-06-01T00:00:00Z')
    expect(deadlineWeight(d, d)).toBe(1)
    expect(deadlineWeight(new Date('2026-06-20T00:00:00Z'), d)).toBe(1) // 19d < grace
    expect(deadlineWeight(null, d)).toBe(1)
    expect(deadlineWeight(d, null)).toBe(1)
  })

  it('decays as the deadline gap grows', () => {
    const d = new Date('2026-01-01T00:00:00Z')
    const wYear = deadlineWeight(new Date('2027-01-01T00:00:00Z'), d)
    expect(wYear).toBeGreaterThan(0)
    expect(wYear).toBeLessThan(0.6)
    // A two-year gap is penalized harder than a one-year gap.
    expect(deadlineWeight(new Date('2028-01-01T00:00:00Z'), d)).toBeLessThan(wYear)
  })
})

/** A representative raw Kalshi market row (binary, live quote). */
function kalshiRow(overrides: Record<string, unknown> = {}) {
  return {
    ticker: 'KXFED-27APR-T4.25',
    event_ticker: 'KXFED-27APR',
    title: 'Will the Fed rate be above 4.25%?',
    market_type: 'binary',
    status: 'active',
    result: '',
    close_time: '2027-04-28T17:55:00Z',
    yes_bid_dollars: '0.3000',
    yes_ask_dollars: '0.4000',
    last_price_dollars: '0.3600',
    volume_fp: '100.00',
    ...overrides,
  }
}

/** URL-aware fetch mock for the Kalshi trade-api/v2 shape: a single `market`,
 *  an `event` (+ its nested `markets`), and a `candlesticks` array. */
function kalshiFetchMock(opts: {
  market?: Record<string, unknown> | null
  event?: Record<string, unknown> | null
  eventMarkets?: Record<string, unknown>[]
  candlesticks?: unknown[]
} = {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/candlesticks')) {
      return opts.candlesticks ? jsonResponse({ candlesticks: opts.candlesticks }) : jsonResponse(null, false, 404)
    }
    if (url.includes('/events/')) {
      return opts.event ? jsonResponse({ event: opts.event, markets: opts.eventMarkets ?? [] }) : jsonResponse(null, false, 404)
    }
    if (url.includes('/markets/')) {
      return opts.market ? jsonResponse({ market: opts.market }) : jsonResponse(null, false, 404)
    }
    return jsonResponse(null, false, 404)
  })
}

describe('kalshiProvider.matchesUrl / parseId', () => {
  it('matches any kalshi.com URL', () => {
    expect(kalshiProvider.matchesUrl('https://kalshi.com/markets/KXFED')).toBe(true)
    expect(kalshiProvider.matchesUrl('https://example.com/x')).toBe(false)
  })

  it('accepts a raw ticker as-is, uppercased', () => {
    expect(kalshiProvider.parseId('kxfed-27apr-t4.25')).toBe('KXFED-27APR-T4.25')
  })

  it('extracts and uppercases the last path segment of a flat market URL', () => {
    expect(kalshiProvider.parseId('https://kalshi.com/markets/KXFED')).toBe('KXFED')
  })

  it("extracts the trailing segment of Kalshi's web app event-page URL", () => {
    // .../markets/{series}/{human-slug}/{event-ticker} — the last segment is an
    // EVENT ticker, not a market ticker; fetchMarket resolves that ambiguity.
    expect(kalshiProvider.parseId('https://kalshi.com/markets/kxfed/fed-funds-rate/kxfed-26jul')).toBe(
      'KXFED-26JUL',
    )
  })

  it('strips query strings', () => {
    expect(kalshiProvider.parseId('https://kalshi.com/markets/KXFED?ref=1')).toBe('KXFED')
  })

  it('rejects non-Kalshi URLs', () => {
    expect(kalshiProvider.parseId('https://example.com/markets/KXFED')).toBeNull()
  })

  it('rejects lookalike hosts that merely contain kalshi.com', () => {
    expect(kalshiProvider.parseId('https://kalshi.com.evil.net/markets/KXFED')).toBeNull()
    expect(kalshiProvider.matchesUrl('https://notkalshi.com/markets/KXFED')).toBe(false)
  })
})

describe('normalizeKalshiMarket', () => {
  it('derives YES probability from the bid/ask midpoint', () => {
    const m = normalizeKalshiMarket(kalshiRow())
    expect(m).not.toBeNull()
    expect(m!.provider).toBe('KALSHI')
    expect(m!.externalId).toBe('KXFED-27APR-T4.25')
    expect(m!.outcomes).toEqual(['Yes', 'No'])
    expect(m!.yesProbability).toBe(35) // (0.30 + 0.40) / 2
    expect(m!.url).toBe('https://kalshi.com/markets/KXFED-27APR-T4.25')
  })

  it('falls back to the last trade price when there is no live quote yet', () => {
    const m = normalizeKalshiMarket(
      kalshiRow({ yes_bid_dollars: '0.0000', yes_ask_dollars: '0.0000', last_price_dollars: '0.3600' }),
    )
    expect(m!.yesProbability).toBe(36)
  })

  it('clamps and rounds out-of-range prices', () => {
    const m = normalizeKalshiMarket(kalshiRow({ yes_bid_dollars: '1.2000', yes_ask_dollars: '1.6000' }))
    expect(m!.yesProbability).toBe(100)
  })

  it('marks a closed market resolved via the result field', () => {
    const yes = normalizeKalshiMarket(kalshiRow({ status: 'finalized', result: 'yes' }))
    expect(yes!.closed).toBe(true)
    expect(yes!.resolvedOutcome).toBe('Yes')

    const no = normalizeKalshiMarket(kalshiRow({ status: 'finalized', result: 'no' }))
    expect(no!.resolvedOutcome).toBe('No')
  })

  it('leaves an active market open with no resolved outcome', () => {
    const m = normalizeKalshiMarket(kalshiRow())
    expect(m!.closed).toBe(false)
    expect(m!.resolvedOutcome).toBeNull()
  })

  it('rejects a non-binary market', () => {
    expect(normalizeKalshiMarket(kalshiRow({ market_type: 'scalar' }))).toBeNull()
  })

  it('rejects a multivariate combo market even when flagged binary', () => {
    // Real payloads bundle several sub-questions under one ticker/title when
    // mve_selected_legs is present — not a single claim's Yes/No pair.
    expect(
      normalizeKalshiMarket(kalshiRow({ mve_selected_legs: [{ event_ticker: 'X', market_ticker: 'Y' }] })),
    ).toBeNull()
  })

  it('returns null when required fields are missing', () => {
    expect(normalizeKalshiMarket({ market_type: 'binary' })).toBeNull()
  })

  it('derives historyId from seriesTicker:ticker, null without a series', () => {
    expect(normalizeKalshiMarket(kalshiRow(), 'KXFED')!.historyId).toBe('KXFED:KXFED-27APR-T4.25')
    expect(normalizeKalshiMarket(kalshiRow())!.historyId).toBeNull()
  })
})

describe('kalshiProvider.fetchMarket', () => {
  beforeEach(() => vi.clearAllMocks())

  it('resolves a direct ticker hit, enriched with series_ticker from its event', async () => {
    global.fetch = kalshiFetchMock({
      market: kalshiRow(),
      event: { event_ticker: 'KXFED-27APR', series_ticker: 'KXFED' },
    })
    const m = await kalshiProvider.fetchMarket('KXFED-27APR-T4.25')
    expect(m!.externalId).toBe('KXFED-27APR-T4.25')
    expect(m!.historyId).toBe('KXFED:KXFED-27APR-T4.25')
  })

  it('falls back to resolving the id as an event, picking the most-traded open market', async () => {
    global.fetch = kalshiFetchMock({
      market: null,
      event: { event_ticker: 'KXFED-27APR', series_ticker: 'KXFED' },
      eventMarkets: [
        kalshiRow({ ticker: 'KXFED-27APR-T4.00', volume_fp: '10.00' }),
        kalshiRow({ ticker: 'KXFED-27APR-T4.25', volume_fp: '9000.00' }),
      ],
    })
    const m = await kalshiProvider.fetchMarket('KXFED-27APR')
    expect(m!.externalId).toBe('KXFED-27APR-T4.25')
  })

  it('skips closed markets when resolving an event', async () => {
    global.fetch = kalshiFetchMock({
      market: null,
      event: { event_ticker: 'KXFED-27APR', series_ticker: 'KXFED' },
      eventMarkets: [
        kalshiRow({ ticker: 'KXFED-27APR-T4.00', volume_fp: '9000.00', status: 'finalized', result: 'yes' }),
        kalshiRow({ ticker: 'KXFED-27APR-T4.25', volume_fp: '10.00' }),
      ],
    })
    const m = await kalshiProvider.fetchMarket('KXFED-27APR')
    expect(m!.externalId).toBe('KXFED-27APR-T4.25')
  })

  it('returns null when neither the market nor the event resolves', async () => {
    global.fetch = kalshiFetchMock({})
    expect(await kalshiProvider.fetchMarket('NOPE')).toBeNull()
  })
})

describe('kalshiProvider.suggest', () => {
  it('always returns [] — Kalshi has no public full-text search API', async () => {
    global.fetch = vi.fn()
    expect(await kalshiProvider.suggest('anything', 5)).toEqual([])
    expect(global.fetch).not.toHaveBeenCalled()
  })
})

describe('parseKalshiCandlesticks', () => {
  it('parses candles into ascending points via the bid/ask midpoint', () => {
    const out = parseKalshiCandlesticks({
      candlesticks: [
        { end_period_ts: 200, yes_bid: { close_dollars: '0.20' }, yes_ask: { close_dollars: '0.30' } },
        { end_period_ts: 100, yes_bid: { close_dollars: '0.10' }, yes_ask: { close_dollars: '0.20' } },
      ],
    })
    expect(out).toEqual([
      { createdAt: new Date(100_000), probability: 15 },
      { createdAt: new Date(200_000), probability: 25 },
    ])
  })

  it('falls back to price.close_dollars when there is no bid/ask on that candle', () => {
    const out = parseKalshiCandlesticks({
      candlesticks: [
        {
          end_period_ts: 100,
          yes_bid: { close_dollars: '0.00' },
          yes_ask: { close_dollars: '0.00' },
          price: { close_dollars: '0.42' },
        },
      ],
    })
    expect(out).toEqual([{ createdAt: new Date(100_000), probability: 42 }])
  })

  it('returns [] for a malformed payload', () => {
    expect(parseKalshiCandlesticks(null)).toEqual([])
    expect(parseKalshiCandlesticks({ candlesticks: 'nope' })).toEqual([])
  })
})

describe('kalshiProvider.fetchHistory', () => {
  beforeEach(() => vi.clearAllMocks())

  it('requests the series/market candlesticks path and parses the points', async () => {
    const fetchSpy = kalshiFetchMock({
      candlesticks: [{ end_period_ts: 100, yes_bid: { close_dollars: '0.20' }, yes_ask: { close_dollars: '0.30' } }],
    })
    global.fetch = fetchSpy
    const points = await kalshiProvider.fetchHistory('KXFED:KXFED-27APR-T4.25')
    expect(points).toEqual([{ createdAt: new Date(100_000), probability: 25 }])
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/series/KXFED/markets/KXFED-27APR-T4.25/candlesticks'),
      expect.any(Object),
    )
  })

  it('returns [] for a malformed historyId', async () => {
    global.fetch = vi.fn()
    expect(await kalshiProvider.fetchHistory('no-colon-here')).toEqual([])
    expect(global.fetch).not.toHaveBeenCalled()
  })
})

describe('resolveMarketByUrl (Kalshi)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('parses, fetches, backfills history and upserts the market keyed by provider+externalId', async () => {
    global.fetch = kalshiFetchMock({
      market: kalshiRow(),
      event: { event_ticker: 'KXFED-27APR', series_ticker: 'KXFED' },
      candlesticks: [{ end_period_ts: 100, yes_bid: { close_dollars: '0.20' }, yes_ask: { close_dollars: '0.30' } }],
    })
    vi.mocked(prisma.externalMarket.upsert).mockResolvedValue({ id: 'm1' } as never)
    vi.mocked(prisma.externalMarketPriceSnapshot.count).mockResolvedValue(0)

    const result = await resolveMarketByUrl('https://kalshi.com/markets/KXFED-27APR-T4.25')

    expect(result).toEqual({ id: 'm1' })
    expect(prisma.externalMarket.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { provider_externalId: { provider: 'KALSHI', externalId: 'KXFED-27APR-T4.25' } },
      }),
    )
    expect(prisma.externalMarketPriceSnapshot.createMany).toHaveBeenCalledWith({
      data: [{ marketId: 'm1', probability: 25, createdAt: new Date(100_000) }],
    })
    // yes_bid 0.30 / yes_ask 0.40 midpoint → 35, the live seed after the backfill.
    expect(prisma.externalMarketPriceSnapshot.create).toHaveBeenCalledWith({
      data: { marketId: 'm1', probability: 35 },
    })
  })
})

describe('thresholdDirection / isOppositeDirection (daatan#2072)', () => {
  it.each([
    ['Bitcoin will reach $150,000 by December 31, 2026', 'up'],
    ['Will Bitcoin dip to $55,000 by December 31, 2026?', 'down'],
    ['Will Brent crude exceed $130 per barrel in 2026?', 'up'],
    ['Will US unemployment fall below 4% this year?', 'down'],
    ['Will inflation be above 3% in Q4?', 'up'],
    ['Will the ECB cut rates under Lagarde?', null], // no number after "under"
    ['Will turnout be over the 2022 level?', 'up'],
    ['Will Bitcoin hit $100k or drop to $50k first?', null], // both sides
    ['Will Netanyahu remain prime minister through 2026?', null],
    ['ביטקוין יגיע ל-150,000 דולר', null], // non-English → never filtered
  ])('%s → %s', (text, dir) => {
    expect(thresholdDirection(text)).toBe(dir)
  })

  it('flags only when both sides have a direction and they differ', () => {
    expect(isOppositeDirection('Bitcoin will reach $150,000', 'Will Bitcoin dip to $55,000?')).toBe(true)
    expect(isOppositeDirection('Bitcoin will reach $150,000', 'Will Bitcoin reach $200,000?')).toBe(false)
    expect(isOppositeDirection('Bitcoin will reach $150,000', 'Bitcoin price on Dec 31?')).toBe(false)
  })
})
