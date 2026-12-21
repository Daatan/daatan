import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/api-error', () => ({
  handleRouteError: (err: unknown, msg: string) =>
    new Response(JSON.stringify({ error: msg }), { status: 500 }),
}))

const { mockAuth } = vi.hoisted(() => ({ mockAuth: vi.fn() }))
vi.mock('@/auth', () => ({ auth: mockAuth }))

vi.mock('@/lib/services/forecast', () => ({
  getPredictionWithTags: vi.fn(),
  findSimilarForecasts: vi.fn(),
  DUPLICATE_WARNING_MIN_SCORE: 0.87,
}))

vi.mock('@/lib/services/translation', () => ({
  getCachedClaimTranslations: vi.fn(),
}))

vi.mock('@/lib/services/telegram', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/telegram')>()),
  notifyLlmBudgetExhausted: vi.fn(),
}))

import { GET } from '../route'
import { checkRateLimit, resetRateLimitStore } from '@/lib/rate-limit'
import { LLM_DAILY_BUDGET, LLM_BUDGET_WINDOW_MS, resetLlmBudgetAlerts } from '@/lib/llm-budget'
import { notifyLlmBudgetExhausted } from '@/lib/services/telegram'
import { getPredictionWithTags, findSimilarForecasts } from '@/lib/services/forecast'
import { getCachedClaimTranslations } from '@/lib/services/translation'

const makeRequest = (params: Record<string, string>) => {
  const url = new URL('http://localhost/api/forecasts/similar')
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))
  return new NextRequest(url.toString())
}

const fakeSimilar = [
  {
    id: 'fc-1',
    slug: 'bitcoin-100k',
    claimText: 'Bitcoin will reach $100k',
    status: 'ACTIVE' as const,
    resolveByDatetime: new Date('2027-01-01'),
    author: { name: 'Alice', username: 'alice' },
    score: 0.92,
  },
]

const source = {
  claimText: 'Will the source forecast resolve?',
  isPublic: true,
  status: 'ACTIVE' as const,
  authorId: 'author-1',
  tags: [] as { name: string }[],
}

describe('GET /api/forecasts/similar', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAuth.mockResolvedValue(null)
  })

  it('returns empty array when no id or q supplied', async () => {
    const res = await GET(makeRequest({}))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.similar).toEqual([])
  })

  it('returns empty array when q is too short', async () => {
    const res = await GET(makeRequest({ q: 'hi' }))
    expect(res.status).toBe(200)
    expect((await res.json()).similar).toEqual([])
  })

  it('returns empty array when forecast id not found', async () => {
    vi.mocked(getPredictionWithTags).mockResolvedValue(null)
    const res = await GET(makeRequest({ id: 'missing' }))
    expect(res.status).toBe(200)
    expect((await res.json()).similar).toEqual([])
  })

  it('fetches claimText and tags from forecast when id supplied', async () => {
    vi.mocked(getPredictionWithTags).mockResolvedValue({
      ...source,
      claimText: 'Bitcoin will reach $100k',
      tags: [{ name: 'crypto' }, { name: 'finance' }],
    })
    vi.mocked(findSimilarForecasts).mockResolvedValue(fakeSimilar)

    const res = await GET(makeRequest({ id: 'fc-1' }))
    expect(res.status).toBe(200)
    expect(vi.mocked(findSimilarForecasts)).toHaveBeenCalledWith({
      claimText: 'Bitcoin will reach $100k',
      tags: ['crypto', 'finance'],
      excludeId: 'fc-1',
      limit: 3,
      visibleTo: {},
    })
    expect((await res.json()).similar).toHaveLength(1)
  })

  it('uses q and tags query params directly', async () => {
    vi.mocked(findSimilarForecasts).mockResolvedValue(fakeSimilar)

    const res = await GET(makeRequest({ q: 'Will inflation drop below 3%?', tags: 'economics,usa' }))
    expect(res.status).toBe(200)
    expect(vi.mocked(findSimilarForecasts)).toHaveBeenCalledWith(
      expect.objectContaining({ claimText: 'Will inflation drop below 3%?', tags: ['economics', 'usa'] })
    )
  })

  it('uses the stricter duplicate bar for purpose=duplicate (daatan#2083)', async () => {
    vi.mocked(findSimilarForecasts).mockResolvedValue([])
    await GET(makeRequest({ q: 'Bitcoin will reach $150,000 by December 31, 2026.', purpose: 'duplicate' }))
    expect(vi.mocked(findSimilarForecasts)).toHaveBeenCalledWith(
      expect.objectContaining({ minScore: 0.87 })
    )
  })

  it('keeps the default (related-list) bar without purpose=duplicate', async () => {
    vi.mocked(findSimilarForecasts).mockResolvedValue([])
    await GET(makeRequest({ q: 'Bitcoin will reach $150,000 by December 31, 2026.', purpose: 'other' }))
    expect(vi.mocked(findSimilarForecasts).mock.calls[0][0]).not.toHaveProperty('minScore')
  })

  it('caps limit at 10', async () => {
    vi.mocked(findSimilarForecasts).mockResolvedValue([])
    await GET(makeRequest({ q: 'some long query here', limit: '50' }))
    expect(vi.mocked(findSimilarForecasts)).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 10 })
    )
  })

  it('returns 500 on unexpected error', async () => {
    vi.mocked(getPredictionWithTags).mockRejectedValue(new Error('DB down'))
    const res = await GET(makeRequest({ id: 'fc-1' }))
    expect(res.status).toBe(500)
  })

  describe('language overlay', () => {
    it('overlays cached translations and flags translated items', async () => {
      vi.mocked(findSimilarForecasts).mockResolvedValue([
        ...fakeSimilar,
        { ...fakeSimilar[0], id: 'fc-2', slug: 'no-translation', claimText: 'Untranslated claim' },
      ])
      vi.mocked(getCachedClaimTranslations).mockResolvedValue(
        new Map([['fc-1', 'Биткоин достигнет $100k']])
      )

      const res = await GET(makeRequest({ q: 'Bitcoin will reach $100k', language: 'ru' }))
      expect(res.status).toBe(200)
      expect(vi.mocked(getCachedClaimTranslations)).toHaveBeenCalledWith(['fc-1', 'fc-2'], 'ru')
      const { similar } = await res.json()
      expect(similar[0]).toMatchObject({ claimText: 'Биткоин достигнет $100k', translated: true })
      expect(similar[1]).toMatchObject({ claimText: 'Untranslated claim', translated: false })
    })

    it('skips the overlay for English', async () => {
      vi.mocked(findSimilarForecasts).mockResolvedValue(fakeSimilar)
      const res = await GET(makeRequest({ q: 'Bitcoin will reach $100k', language: 'en' }))
      expect(vi.mocked(getCachedClaimTranslations)).not.toHaveBeenCalled()
      const { similar } = await res.json()
      expect(similar[0].translated).toBeUndefined()
    })

    it('ignores unsupported language values', async () => {
      vi.mocked(findSimilarForecasts).mockResolvedValue(fakeSimilar)
      const res = await GET(makeRequest({ q: 'Bitcoin will reach $100k', language: 'xx' }))
      expect(res.status).toBe(200)
      expect(vi.mocked(getCachedClaimTranslations)).not.toHaveBeenCalled()
      expect((await res.json()).similar[0].claimText).toBe('Bitcoin will reach $100k')
    })
  })
})

describe('GET /api/forecasts/similar — visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(findSimilarForecasts).mockResolvedValue([])
  })

  const sessions = {
    anonymous: null,
    'another user': { user: { id: 'other-1', role: 'USER' } },
    owner: { user: { id: 'author-1', role: 'USER' } },
    admin: { user: { id: 'admin-1', role: 'ADMIN' } },
    approver: { user: { id: 'approver-1', role: 'APPROVER' } },
  }

  it.each(Object.entries(sessions))('passes the %s visitor to the search', async (_label, session) => {
    mockAuth.mockResolvedValue(session)
    await GET(makeRequest({ q: 'Will inflation drop below 3%?' }))
    expect(vi.mocked(findSimilarForecasts).mock.calls[0][0].visibleTo).toEqual(
      session ? { userId: session.user.id, role: session.user.role } : {},
    )
  })

  describe.each([
    ['a draft', { status: 'DRAFT' as const }],
    ['a pending-approval forecast', { status: 'PENDING_APPROVAL' as const }],
    ['an unlisted forecast', { isPublic: false }],
  ])('with the id of %s', (_label, overrides) => {
    beforeEach(() => {
      vi.mocked(getPredictionWithTags).mockResolvedValue({ ...source, ...overrides })
    })

    it.each(['anonymous', 'another user'] as const)('returns nothing for %s, as for an unknown id', async (who) => {
      mockAuth.mockResolvedValue(sessions[who])
      const res = await GET(makeRequest({ id: 'fc-1' }))
      expect(await res.json()).toEqual({ similar: [] })
      expect(vi.mocked(findSimilarForecasts)).not.toHaveBeenCalled()
    })

    it.each(['owner', 'admin', 'approver'] as const)('searches for the %s', async (who) => {
      mockAuth.mockResolvedValue(sessions[who])
      await GET(makeRequest({ id: 'fc-1' }))
      expect(vi.mocked(findSimilarForecasts)).toHaveBeenCalledTimes(1)
    })
  })
})

describe('GET /api/forecasts/similar — limits', () => {
  const fromIp = (ip: string, params: Record<string, string>) => {
    const url = new URL('http://localhost/api/forecasts/similar')
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))
    return new NextRequest(url.toString(), { headers: { 'x-real-ip': ip } })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    resetRateLimitStore()
    resetLlmBudgetAlerts()
    mockAuth.mockResolvedValue(null)
    vi.mocked(findSimilarForecasts).mockResolvedValue([])
  })

  it('refuses one address after 120 lookups an hour, and not another', async () => {
    for (let i = 0; i < 120; i++) {
      expect((await GET(fromIp('203.0.113.7', { q: 'Will the Fed cut rates?' }))).status).toBe(200)
    }
    expect((await GET(fromIp('203.0.113.7', { q: 'Will the Fed cut rates?' }))).status).toBe(429)
    expect((await GET(fromIp('203.0.113.8', { q: 'Will the Fed cut rates?' }))).status).toBe(200)
  })

  it('answers 429 without embedding once the site-wide daily budget is used up', async () => {
    const { site } = LLM_DAILY_BUDGET.similar
    for (let i = 0; i < site; i++) checkRateLimit('llm-budget:similar', site, LLM_BUDGET_WINDOW_MS)

    const res = await GET(fromIp('203.0.113.9', { q: 'Will the Fed cut rates?' }))

    expect(res.status).toBe(429)
    expect(vi.mocked(findSimilarForecasts)).not.toHaveBeenCalled()
    expect(vi.mocked(notifyLlmBudgetExhausted)).toHaveBeenCalledWith('similar', site, expect.any(Number))
  })

  it('takes no budget for a query too short to embed', async () => {
    const { site } = LLM_DAILY_BUDGET.similar
    for (let i = 0; i < site; i++) checkRateLimit('llm-budget:similar', site, LLM_BUDGET_WINDOW_MS)

    const res = await GET(fromIp('203.0.113.10', { q: 'abc' }))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ similar: [] })
  })
})
