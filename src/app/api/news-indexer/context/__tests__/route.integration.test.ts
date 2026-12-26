import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/env', () => ({
  env: { NEWS_INDEXER_SECRET: 'test-secret', ORACLE_URL: 'http://oracle.test', ORACLE_API_KEY: 'k' },
}))
vi.mock('@/lib/services/telegram', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(Object.keys(actual).map((key) => [key, typeof actual[key] === 'function' ? vi.fn() : actual[key]]))
})
vi.mock('@/lib/services/oracle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/oracle')>()),
  getOraculForecast: vi.fn(),
}))
vi.mock('@/lib/services/oracleClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/oracleClient')>()),
  getOracleConfig: () => ({ url: 'http://oracle.test', apiKey: 'k' }),
  oracleFetch: vi.fn(),
}))
vi.mock('@/lib/services/forecast-sources', () => ({ getArticleMetaByUrl: vi.fn(async () => new Map()) }))

import { POST } from '../route'
import { prisma } from '@/lib/prisma'
import { getOraculForecast } from '@/lib/services/oracle'
import { oracleFetch } from '@/lib/services/oracleClient'
import { notifyNewsArticleMatched } from '@/lib/services/telegram'
import { PUBLISH_LEASE_MS } from '@/lib/services/evidence-pool'

/**
 * A push whose article was stored but whose snapshot write failed is finished by the retry
 * (daatan#2710). The Oracul is stubbed; the pool, the claim gate and the estimate write run
 * against a real Postgres.
 */

const URL_A = 'https://example.com/a'

let seq = 0
async function makeForecast() {
  seq++
  const user = await prisma.user.create({ data: { email: `ni${seq}@example.com`, name: `N${seq}`, rs: 100 } })
  return prisma.prediction.create({
    data: {
      claimText: `Claim ${seq} happens by the end of next year`,
      slug: `ni-claim-${seq}`,
      authorId: user.id,
      status: 'ACTIVE',
      outcomeType: 'BINARY',
      confidence: 20,
      resolveByDatetime: new Date(Date.now() + 90 * 86_400_000),
      shareToken: `ni-${seq}-${Date.now()}`,
    },
  })
}

const push = (predictionId: string, url = URL_A) =>
  POST(
    new NextRequest('http://localhost/api/news-indexer/context', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-news-indexer-secret': 'test-secret' },
      body: JSON.stringify({
        predictionId,
        articles: [{ url, title: 'Headline', snippet: 'A snippet.', publishedAt: new Date().toISOString() }],
      }),
    }),
  )

const snapshots = (predictionId: string) => prisma.contextSnapshot.findMany({ where: { predictionId } })
const forecast = (id: string) => prisma.prediction.findUniqueOrThrow({ where: { id } })
const poolRow = (predictionId: string) => prisma.evidencePoolArticle.findFirstOrThrow({ where: { predictionId } })

const aggregate = () =>
  new Response(
    JSON.stringify({
      mean: 0.4, std: 0.1, ci_low: 0.2, ci_high: 0.6, articles_used: 1,
      settled: false, insufficient_data: false, reason: null,
    }),
    { status: 200 },
  )

/** The first attempt: the pool write lands, the snapshot transaction does not. */
async function failedFirstAttempt(predictionId: string) {
  const spy = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('Unable to start a transaction'))
  const res = await push(predictionId)
  spy.mockRestore()
  return res
}

describe('POST /api/news-indexer/context on a real database', () => {
  beforeEach(() => {
    vi.mocked(notifyNewsArticleMatched).mockClear()
    vi.mocked(oracleFetch).mockReset().mockImplementation(async () => aggregate())
    vi.mocked(getOraculForecast).mockReset().mockResolvedValue({
      forecast: {
        question: 'q', mean: 0.4, std: 0.1, ci_low: 0.2, ci_high: 0.6, articles_used: 1, placeholder: false,
        sources: [
          {
            source_id: 'e', source_name: 'Example', url: URL_A, stance: 0.4, certainty: 0.8,
            credibility_weight: 1, relevance_score: 0.9, claims: ['A claim'],
          },
        ],
      },
      failureClass: null,
      outcomeCounts: null,
    } as never)
  })
  afterEach(() => vi.restoreAllMocks())

  it('finishes a failed publish on the retry, without extracting again', async () => {
    const { id } = await makeForecast()

    expect((await failedFirstAttempt(id)).status).toBe(500)
    expect(await snapshots(id)).toHaveLength(0)
    expect((await poolRow(id)).status).toBe('COMPLETE')
    expect((await poolRow(id)).statusReason).toBeNull()

    const body = await (await push(id)).json()

    expect(body).toMatchObject({ scored: true, probability: 70, stance: 0.4, claim: 'A claim' })
    expect(body.skipped).toBeUndefined()
    expect(await snapshots(id)).toHaveLength(1)
    expect((await forecast(id)).confidence).toBe(70)
    expect(getOraculForecast).toHaveBeenCalledTimes(1)
    expect(notifyNewsArticleMatched).toHaveBeenCalledTimes(1)
    expect((await poolRow(id)).statusReason).toBeNull()
  })

  it('does nothing for a duplicate of a published article', async () => {
    const { id } = await makeForecast()
    await push(id)
    vi.mocked(oracleFetch).mockClear()
    vi.mocked(notifyNewsArticleMatched).mockClear()
    const before = await poolRow(id)

    const body = await (await push(id)).json()

    expect(body).toMatchObject({ skipped: 'already_complete', scored: false })
    expect(await snapshots(id)).toHaveLength(1)
    expect(getOraculForecast).toHaveBeenCalledTimes(1)
    expect(oracleFetch).not.toHaveBeenCalled()
    expect(notifyNewsArticleMatched).not.toHaveBeenCalled()
    expect((await poolRow(id)).updatedAt).toEqual(before.updatedAt)
  })

  it('publishes once when two retries arrive together', async () => {
    const { id } = await makeForecast()
    await failedFirstAttempt(id)

    const bodies = await Promise.all([push(id), push(id)].map(async (r) => (await r).json()))

    expect(await snapshots(id)).toHaveLength(1)
    expect(bodies.filter((b) => b.scored)).toHaveLength(1)
    expect(['in_flight', 'already_complete']).toContain(bodies.find((b) => !b.scored)?.skipped)
    expect(getOraculForecast).toHaveBeenCalledTimes(1)
    expect(notifyNewsArticleMatched).toHaveBeenCalledTimes(1)
  })

  it('waits for a first attempt that is still publishing, and takes over one that died', async () => {
    const { id } = await makeForecast()
    await failedFirstAttempt(id)
    const row = await poolRow(id)
    const mark = (updatedAt: Date) =>
      prisma.evidencePoolArticle.update({ where: { id: row.id }, data: { statusReason: 'publishing', updatedAt } })

    await mark(new Date())
    expect(await (await push(id)).json()).toMatchObject({ skipped: 'in_flight' })
    expect(await snapshots(id)).toHaveLength(0)

    await mark(new Date(Date.now() - PUBLISH_LEASE_MS - 1000))
    expect(await (await push(id)).json()).toMatchObject({ scored: true })
    expect(await snapshots(id)).toHaveLength(1)
  })

  it('asks for another retry when the aggregate is unavailable, and writes nothing', async () => {
    const { id } = await makeForecast()
    await failedFirstAttempt(id)
    vi.mocked(oracleFetch).mockImplementation(async () => new Response('busy', { status: 503 }))

    expect(await (await push(id)).json()).toMatchObject({ skipped: 'in_flight' })
    expect(await snapshots(id)).toHaveLength(0)
    expect((await poolRow(id)).statusReason).toBeNull()
  })

  it('finishes when an older snapshot exists but does not include the article', async () => {
    const { id } = await makeForecast()
    await prisma.contextSnapshot.create({
      data: {
        predictionId: id, summary: '', sources: [], externalProbability: 20,
        oracleSnapshot: { sources: [{ url: 'https://example.com/old', stance: -0.5 }] },
      },
    })
    await failedFirstAttempt(id)

    expect(await (await push(id)).json()).toMatchObject({ scored: true })
    expect(await snapshots(id)).toHaveLength(2)
  })
})
