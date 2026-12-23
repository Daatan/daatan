/**
 * @jest-environment node
 *
 * getForecastVoters merges the Oracul-snapshot stream and the news-indexer stream,
 * deduping by canonical URL (Oracul stance wins on overlap, origins union).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/env', () => ({ env: { NEWS_INDEXER_URL: 'http://ni', NEWS_INDEXER_API_KEY: 'k' } }))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))
vi.mock('@/lib/services/context', () => ({ getLatestOracleSnapshot: vi.fn() }))
vi.mock('@/lib/services/evidence-pool', () => ({ getExcludedArticleUrls: vi.fn() }))
vi.mock('@/lib/services/sourceLeaderboard', () => ({
  getSourceLeaderboard: vi.fn(),
  authorKey: (n: string) => n.trim().toLowerCase(),
  canonicalOutlet: (n: string) => n,
}))

import { getForecastVoters } from '../forecast-sources'
import { getLatestOracleSnapshot } from '@/lib/services/context'
import { getExcludedArticleUrls } from '@/lib/services/evidence-pool'
import { getSourceLeaderboard } from '@/lib/services/sourceLeaderboard'
import { buildSourcesPanel, toPanelSources } from '@/lib/panel-sources'

const mockSnapshot = vi.mocked(getLatestOracleSnapshot)
const mockLeaderboard = vi.mocked(getSourceLeaderboard)

/** Author-shadow board with the given scored (author, outletName) pairs — the row set the
 *  linkability check matches against (same criterion as /authors/[author]/[outlet]). */
function mockScoredAuthors(pairs: Array<{ author: string; outletName: string }>) {
  mockLeaderboard.mockResolvedValue({
    view: 'authors',
    sortBy: 'skillConservative',
    minPredictions: 0,
    hiddenAuthors: 0,
    hiddenOutlets: 0,
    available: true,
    authorRows: pairs.map((p, i) => ({
      id: `row-${i}`, author: p.author, outletName: p.outletName,
      skillConservative: 0.1, brierScore: 0.2, predictions: 3, articles: 5,
    })),
    outletRows: [],
  })
}

function mockIndexerRows(rows: unknown[]) {
  global.fetch = vi.fn(async () => ({ ok: true, json: async () => rows })) as unknown as typeof fetch
}

/** Routes by URL so the indexer-rows fetch and the by-url identity-lookup fetch (both hit
 *  during getContributingSources) can return different, purpose-shaped payloads. */
function mockFetchRouted(indexerRows: unknown[], metaRows: unknown[]) {
  global.fetch = vi.fn(async (input: unknown) => {
    const url = String(input)
    return { ok: true, json: async () => (url.includes('/articles/by-url') ? metaRows : indexerRows) }
  }) as unknown as typeof fetch
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getExcludedArticleUrls).mockResolvedValue([])
  mockScoredAuthors([]) // sparse board by default — nothing linkable
})

describe('getForecastVoters', () => {
  it('returns indexer-only when no Oracul snapshot exists', async () => {
    mockSnapshot.mockResolvedValue(null)
    mockIndexerRows([{ url: 'https://bbc.com/x', stance: -0.3, author: 'Tom' }])
    const out = await getForecastVoters('fc-1')
    expect(out).toHaveLength(1)
    expect(out[0].origin).toBe('indexer')
  })

  it('drops an article excluded from the pool that only news-indexer still lists (#2660)', async () => {
    mockSnapshot.mockResolvedValue({
      oracleSnapshot: { sources: [{ url: 'https://reuters.com/a', stance: -0.5, certainty: 0.8 }] },
      createdAt: new Date(),
    } as never)
    const kept = { url: 'https://bbc.com/b', stance: -0.3 }
    mockIndexerRows([kept, { url: 'https://www.jpost.com/x?utm_source=rss', stance: 0.72 }])
    vi.mocked(getExcludedArticleUrls).mockResolvedValue(['https://jpost.com/x'])
    const out = await getForecastVoters('fc-1')
    expect(getExcludedArticleUrls).toHaveBeenCalledWith('fc-1')
    expect(out.map((s) => s.url)).toEqual(['https://reuters.com/a', 'https://bbc.com/b'])

    // The press lean is what it would be if news-indexer had never listed the article.
    mockIndexerRows([kept])
    vi.mocked(getExcludedArticleUrls).mockResolvedValue([])
    const without = await getForecastVoters('fc-1')
    expect(buildSourcesPanel(toPanelSources(out))).toEqual(buildSourcesPanel(toPanelSources(without)))
  })

  it('keeps an excluded article while the published snapshot still counts it', async () => {
    mockSnapshot.mockResolvedValue({
      oracleSnapshot: { sources: [{ url: 'https://jpost.com/x', stance: 0.72, certainty: 0.8 }] },
      createdAt: new Date(),
    } as never)
    mockIndexerRows([{ url: 'https://jpost.com/x', stance: 0.72, author: 'Jane Doe' }])
    vi.mocked(getExcludedArticleUrls).mockResolvedValue(['https://jpost.com/x'])
    const out = await getForecastVoters('fc-1')
    expect(out).toHaveLength(1)
    expect(out[0].author).toBe('Jane Doe')
  })

  it('merges disjoint sources from both streams', async () => {
    mockSnapshot.mockResolvedValue({
      oracleSnapshot: { sources: [{ url: 'https://reuters.com/a', stance: 0.5, certainty: 0.8 }] },
      createdAt: new Date(),
    } as never)
    mockIndexerRows([{ url: 'https://bbc.com/b', stance: -0.3, author: 'Tom' }])
    const out = await getForecastVoters('fc-1')
    expect(out).toHaveLength(2)
    expect(out.map(s => s.origin).sort()).toEqual(['indexer', 'oracle'])
  })

  it('dedups overlapping URLs by canonical key: Oracul stance wins, author filled from indexer, origin=both', async () => {
    mockSnapshot.mockResolvedValue({
      oracleSnapshot: { sources: [{ url: 'https://reuters.com/a', sourceName: 'Reuters', stance: 0.5, certainty: 0.8, author: null }] },
      createdAt: new Date(),
    } as never)
    // same article, www. + tracking param, indexer knows the author
    mockIndexerRows([{ url: 'https://www.reuters.com/a?utm_source=rss', stance: -0.9, author: 'Jane Doe', publishedAt: '2026-06-18' }])
    const out = await getForecastVoters('fc-1')
    expect(out).toHaveLength(1)
    expect(out[0].origin).toBe('both')
    expect(out[0].stance).toBe(0.5) // Oracul wins
    expect(out[0].author).toBe('Jane Doe') // filled from indexer (Oracul had null)
    expect(out[0].publishedAt).toBe('2026-06-18')
  })

  it('enriches indexer-origin rows with outletName from the by-url identity lookup', async () => {
    mockSnapshot.mockResolvedValue(null)
    mockFetchRouted(
      [{ url: 'https://bbc.com/x', stance: -0.3, author: 'Tom' }],
      [{ requestedUrl: 'https://bbc.com/x', outletName: 'bbc' }],
    )
    const out = await getForecastVoters('fc-1')
    expect(out[0].outletName).toBe('bbc')
  })

  it('nulls outletName when the by-url lookup has no match for the article', async () => {
    mockSnapshot.mockResolvedValue(null)
    mockFetchRouted([{ url: 'https://bbc.com/x', stance: -0.3 }], [])
    const out = await getForecastVoters('fc-1')
    expect(out[0].outletName).toBeNull()
  })

  it('carries the indexer-resolved outletName through a both-origin merge', async () => {
    mockSnapshot.mockResolvedValue({
      oracleSnapshot: { sources: [{ url: 'https://reuters.com/a', stance: 0.5, certainty: 0.8 }] },
      createdAt: new Date(),
    } as never)
    mockFetchRouted(
      [{ url: 'https://www.reuters.com/a?utm_source=rss', stance: -0.9 }],
      [{ requestedUrl: 'https://www.reuters.com/a?utm_source=rss', outletName: 'reuters' }],
    )
    const out = await getForecastVoters('fc-1')
    expect(out).toHaveLength(1)
    expect(out[0].origin).toBe('both')
    expect(out[0].outletName).toBe('reuters')
  })

  it('enriches personName and flags authorLinkable when the pair has a scored leaderboard row (#1213)', async () => {
    mockSnapshot.mockResolvedValue(null)
    mockScoredAuthors([{ author: 'Jane Doe', outletName: 'reuters' }])
    mockFetchRouted(
      [{ url: 'https://reuters.com/x', stance: 0.4 }],
      [{ requestedUrl: 'https://reuters.com/x', outletName: 'reuters', personName: 'Jane Doe' }],
    )
    const out = await getForecastVoters('fc-1')
    expect(out[0].personName).toBe('Jane Doe')
    expect(out[0].authorLinkable).toBe(true)
  })

  it('leaves authorLinkable unset when the pair has no scored row — the profile page would 404', async () => {
    mockSnapshot.mockResolvedValue(null)
    mockScoredAuthors([{ author: 'Jane Doe', outletName: 'bbc' }]) // scored at a DIFFERENT outlet
    mockFetchRouted(
      [{ url: 'https://reuters.com/x', stance: 0.4 }],
      [{ requestedUrl: 'https://reuters.com/x', outletName: 'reuters', personName: 'Jane Doe' }],
    )
    const out = await getForecastVoters('fc-1')
    expect(out[0].personName).toBe('Jane Doe')
    expect(out[0].authorLinkable).toBeFalsy()
  })

  it('skips the leaderboard fetch entirely when no row carries a resolved (person, outlet) pair', async () => {
    mockSnapshot.mockResolvedValue(null)
    mockFetchRouted(
      [{ url: 'https://bbc.com/x', stance: -0.3, author: 'Tom' }],
      [{ requestedUrl: 'https://bbc.com/x', outletName: 'bbc' }], // outlet resolved, person not
    )
    const out = await getForecastVoters('fc-1')
    expect(out[0].personName).toBeNull()
    expect(mockLeaderboard).not.toHaveBeenCalled()
  })

  it('carries personName + authorLinkable through a both-origin merge', async () => {
    mockSnapshot.mockResolvedValue({
      oracleSnapshot: { sources: [{ url: 'https://reuters.com/a', stance: 0.5, certainty: 0.8 }] },
      createdAt: new Date(),
    } as never)
    mockScoredAuthors([{ author: 'Jane Doe', outletName: 'reuters' }])
    mockFetchRouted(
      [{ url: 'https://www.reuters.com/a?utm_source=rss', stance: -0.9 }],
      [{ requestedUrl: 'https://www.reuters.com/a?utm_source=rss', outletName: 'reuters', personName: 'Jane Doe' }],
    )
    const out = await getForecastVoters('fc-1')
    expect(out).toHaveLength(1)
    expect(out[0].origin).toBe('both')
    expect(out[0].personName).toBe('Jane Doe')
    expect(out[0].authorLinkable).toBe(true)
  })
})
