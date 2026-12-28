/** The cron routes that had no test of their own (daatan#2540). */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/env', () => ({ env: { BOT_RUNNER_SECRET: 'test-secret', NEXT_PUBLIC_APP_VERSION: '1.2.3' } }))
vi.mock('@/lib/prisma', () => ({
  prisma: { user: { count: vi.fn() }, prediction: { count: vi.fn() }, commitment: { count: vi.fn() } },
}))
vi.mock('@/lib/services/notification', () => ({ cleanupOldNotifications: vi.fn() }))
vi.mock('@/lib/services/external-markets', () => ({ syncLinkedMarkets: vi.fn() }))
vi.mock('@/lib/services/oracleSearch', () => ({ getOraculSearchHealth: vi.fn(), SEARCH_LOW_CREDITS_THRESHOLD: 100 }))
vi.mock('@/lib/services/oracle', () => ({ checkOracleHealth: vi.fn() }))
vi.mock('@/lib/services/evidence-second-opinion', () => ({ checkEvidenceSecondOpinion: vi.fn(), isAbstainStorm: vi.fn() }))
vi.mock('@/lib/services/telegram', () => ({
  notifySearchHealthDigest: vi.fn(),
  notifyEvidenceSecondOpinionDigest: vi.fn(),
  notifyDailySummary: vi.fn(),
  notifyOraculForecastUnavailable: vi.fn(),
}))

import { env } from '@/env'
import { prisma } from '@/lib/prisma'
import { cleanupOldNotifications } from '@/lib/services/notification'
import { syncLinkedMarkets } from '@/lib/services/external-markets'
import { getOraculSearchHealth } from '@/lib/services/oracleSearch'
import { checkOracleHealth } from '@/lib/services/oracle'
import { checkEvidenceSecondOpinion, isAbstainStorm } from '@/lib/services/evidence-second-opinion'
import {
  notifyDailySummary,
  notifyEvidenceSecondOpinionDigest,
  notifyOraculForecastUnavailable,
  notifySearchHealthDigest,
} from '@/lib/services/telegram'
import { GET as cleanup } from '../cleanup/route'
import { GET as marketSync } from '../external-market-sync/route'
import { GET as searchHealth } from '../search-health/route'
import { GET as secondOpinion } from '../evidence-second-opinion/route'
import { GET as heartbeat } from '../heartbeat/route'
import { GET as oracleHealth } from '../oracle-health/route'

type SearchHealth = NonNullable<Awaited<ReturnType<typeof getOraculSearchHealth>>>
type MarketSync = Awaited<ReturnType<typeof syncLinkedMarkets>>
type SecondOpinion = Awaited<ReturnType<typeof checkEvidenceSecondOpinion>>

function req(path: string, secret: string | null = 'test-secret') {
  return new NextRequest(`http://localhost/api/cron/${path}`, { headers: secret ? { 'x-cron-secret': secret } : {} })
}

const health = (over: object) => ({ overall: 'healthy', usable_count: 2, providers: {}, ...over }) as unknown as SearchHealth

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(env).BOT_RUNNER_SECRET = 'test-secret'
})

describe.each([
  ['cleanup', cleanup, cleanupOldNotifications],
  ['external-market-sync', marketSync, syncLinkedMarkets],
  ['search-health', searchHealth, getOraculSearchHealth],
  ['evidence-second-opinion', secondOpinion, checkEvidenceSecondOpinion],
  ['heartbeat', heartbeat, getOraculSearchHealth],
  ['oracle-health', oracleHealth, checkOracleHealth],
])('GET /api/cron/%s access', (path, GET, work) => {
  it.each([['no secret', null], ['a wrong secret', 'wrong']])('401s with %s and does no work', async (_name, secret) => {
    expect((await GET(req(path, secret))).status).toBe(401)
    expect(work).not.toHaveBeenCalled()
  })

  it('401s when the server has no secret configured', async () => {
    vi.mocked(env).BOT_RUNNER_SECRET = undefined
    expect((await GET(req(path))).status).toBe(401)
    expect(work).not.toHaveBeenCalled()
  })
})

describe('GET /api/cron/cleanup', () => {
  it('deletes notifications older than 90 days', async () => {
    vi.mocked(cleanupOldNotifications).mockResolvedValue(7)
    const res = await cleanup(req('cleanup'))
    expect(cleanupOldNotifications).toHaveBeenCalledWith(90)
    expect(await res.json()).toEqual({ ok: true, deleted: 7 })
  })

  it('500s when the delete fails', async () => {
    vi.mocked(cleanupOldNotifications).mockRejectedValue(new Error('db down'))
    expect((await cleanup(req('cleanup'))).status).toBe(500)
  })
})

describe('GET /api/cron/external-market-sync', () => {
  it('returns the sync result', async () => {
    vi.mocked(syncLinkedMarkets).mockResolvedValue({ synced: 3 } as unknown as MarketSync)
    expect(await (await marketSync(req('external-market-sync'))).json()).toEqual({ ok: true, synced: 3 })
  })
})

describe('GET /api/cron/search-health', () => {
  it('reports exhausted and low providers in one message, and ignores the rest', async () => {
    vi.mocked(getOraculSearchHealth).mockResolvedValue(health({
      providers: {
        gone: { configured: true, exhausted: true, credits: 0 },
        low: { configured: true, exhausted: false, credits: 99 },
        atThreshold: { configured: true, exhausted: false, credits: 100 },
        unmetered: { configured: true, exhausted: false, credits: null },
        off: { configured: false, exhausted: true, credits: 0 },
      },
    }))
    const body = await (await searchHealth(req('search-health'))).json()
    expect(notifySearchHealthDigest).toHaveBeenCalledExactlyOnceWith({
      issues: [{ provider: 'gone', kind: 'exhausted' }, { provider: 'low', kind: 'low', credits: 99 }],
      overall: 'healthy',
      usableCount: 2,
    })
    expect(body.alerts).toEqual(['gone: exhausted', 'low: 99 credits remaining'])
  })

  it('says so when no provider is usable', async () => {
    vi.mocked(getOraculSearchHealth).mockResolvedValue(health({ usable_count: 0 }))
    expect((await (await searchHealth(req('search-health'))).json()).alerts).toEqual(['all providers failed'])
  })

  it('sends nothing when the Oracul gives no answer', async () => {
    vi.mocked(getOraculSearchHealth).mockResolvedValue(null)
    expect((await (await searchHealth(req('search-health'))).json()).skipped).toBe(true)
    expect(notifySearchHealthDigest).not.toHaveBeenCalled()
  })
})

describe('GET /api/cron/evidence-second-opinion', () => {
  const report = { issues: [], articlesChecked: 10, suppressed: 1, secondOpinionFailures: 6 } as unknown as SecondOpinion

  it('posts the digest, with the abstain-storm flag', async () => {
    vi.mocked(checkEvidenceSecondOpinion).mockResolvedValue(report)
    vi.mocked(isAbstainStorm).mockReturnValue(true)
    const body = await (await secondOpinion(req('evidence-second-opinion'))).json()
    expect(isAbstainStorm).toHaveBeenCalledWith(10, 6)
    expect(notifyEvidenceSecondOpinionDigest).toHaveBeenCalledExactlyOnceWith({
      issues: [], articlesChecked: 10, secondOpinionFailures: 6, abstainStorm: true,
    })
    expect(body).toMatchObject({ ok: true, dryRun: false, abstainStorm: true })
  })

  it('posts nothing on a dry run, and tells the check it is one', async () => {
    vi.mocked(checkEvidenceSecondOpinion).mockResolvedValue(report)
    await secondOpinion(req('evidence-second-opinion?dryRun=true'))
    expect(checkEvidenceSecondOpinion).toHaveBeenCalledWith(expect.any(Date), { dryRun: true })
    expect(notifyEvidenceSecondOpinionDigest).not.toHaveBeenCalled()
  })

  it('500s when the check fails', async () => {
    vi.mocked(checkEvidenceSecondOpinion).mockRejectedValue(new Error('db down'))
    expect((await secondOpinion(req('evidence-second-opinion'))).status).toBe(500)
  })
})

describe('GET /api/cron/heartbeat', () => {
  beforeEach(() => {
    vi.mocked(prisma.user.count).mockResolvedValue(1)
    vi.mocked(prisma.commitment.count).mockResolvedValue(3)
    vi.mocked(prisma.prediction.count).mockImplementation(((args: { where: object }) =>
      Promise.resolve('publishedAt' in args.where ? 2 : 4)) as never)
  })

  it('sends the counts of the last day and the search providers', async () => {
    vi.mocked(getOraculSearchHealth).mockResolvedValue(health({ usable_count: 1, providers: { a: {}, b: {} } }))
    await heartbeat(req('heartbeat'))
    expect(notifyDailySummary).toHaveBeenCalledExactlyOnceWith({
      version: '1.2.3', newUsers: 1, published: 2, commitments: 3, resolutions: 4, search: { usable: 1, total: 2 },
    })
  })

  it('still sends the summary when the Oracul gives no answer', async () => {
    vi.mocked(getOraculSearchHealth).mockResolvedValue(null)
    expect((await heartbeat(req('heartbeat'))).status).toBe(200)
    expect(notifyDailySummary).toHaveBeenCalledWith(expect.objectContaining({ search: null }))
  })
})

describe('GET /api/cron/oracle-health', () => {
  it.each([[true, 0], [false, 1]])('healthy=%s sends %i alerts', async (healthy, alerts) => {
    vi.mocked(checkOracleHealth).mockResolvedValue(healthy)
    expect(await (await oracleHealth(req('oracle-health'))).json()).toEqual({ ok: true, healthy })
    expect(notifyOraculForecastUnavailable).toHaveBeenCalledTimes(alerts)
  })
})
