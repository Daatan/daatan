/**
 * daatan#2387 — the forecast pages, their generateMetadata and GET /api/forecasts/[id] read
 * the forecast through one loader (`loadForecastView`). ForecastDetailClient replaces the
 * server-rendered forecast with the API response on mount and after every action, so a
 * field only one side loaded vanished or appeared after the first refetch ("ELO NaN",
 * market line wiped). These tests pin that all five callers run the same query, that the
 * page hands the client the same fields the API returns, and that they agree on who may
 * see a forecast.
 */
import { describe, it, expect, expectTypeOf, vi, beforeEach } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import { NextRequest } from 'next/server'

const m = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findUniqueUser: vi.fn(),
  findManyTranslations: vi.fn(),
  auth: vi.fn(),
  getCanonicalSlugForAlias: vi.fn(),
  getUserCommitment: vi.fn(),
  getCachedPredictionTranslation: vi.fn(),
  listComments: vi.fn(),
  getPageUpdates: vi.fn(),
  getProbabilityHistory: vi.fn(),
  getPanelSeries: vi.fn(),
  getForecastVoters: vi.fn(),
  countUsableEvidence: vi.fn(),
  getRealCreator: vi.fn(),
  getLocale: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
  permanentRedirect: (url: string) => { throw new Error(`REDIRECT ${url}`) },
}))
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key, getLocale: m.getLocale }))
vi.mock('@/lib/edition', () => ({ isSelfHosted: () => false }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findFirst: m.findFirst },
    user: { findUnique: m.findUniqueUser },
    predictionTranslation: { findMany: m.findManyTranslations },
  },
}))
vi.mock('@/auth', () => ({ auth: m.auth }))
vi.mock('@/lib/services/forecast', () => ({
  getCanonicalSlugForAlias: m.getCanonicalSlugForAlias,
  getUserCommitment: m.getUserCommitment,
  getPredictionOwnershipInfo: vi.fn(),
  updateForecast: vi.fn(),
  deleteForecast: vi.fn(),
  ForecastTranslationUnavailableError: class extends Error {},
}))
vi.mock('@/lib/services/retro-simulation', () => ({ getRetroSimulation: vi.fn() }))
vi.mock('@/lib/services/translation', () => ({
  getCachedPredictionTranslation: m.getCachedPredictionTranslation,
}))
vi.mock('@/lib/services/comment', () => ({ listComments: m.listComments }))
vi.mock('@/lib/services/context', () => ({
  getPageUpdates: m.getPageUpdates,
  getProbabilityHistory: m.getProbabilityHistory,
}))
vi.mock('@/lib/services/ai-panel-read', () => ({ getPanelSeries: m.getPanelSeries }))
vi.mock('@/lib/services/forecast-sources', () => ({ getForecastVoters: m.getForecastVoters }))
vi.mock('@/lib/services/evidence-pool', () => ({ countUsableEvidence: m.countUsableEvidence }))
vi.mock('@/lib/services/daatan-author', () => ({ getRealCreator: m.getRealCreator }))
vi.mock('@/lib/author-json-ld', () => ({ authorJsonLd: () => ({}) }))
vi.mock('@/components/JsonLd', () => ({ JsonLd: () => null }))
vi.mock('@/components/forecasts/RelatedForecasts', () => ({ default: () => null }))
vi.mock('../ForecastDetailClient', () => ({ default: function ForecastDetailClient() { return null } }))

import ForecastDetailClient from '../ForecastDetailClient'
import CanonicalPage, { generateMetadata as canonicalMetadata } from '../page'
import LocalePage, { generateMetadata as localeMetadata } from '../../../[locale]/forecasts/[id]/page'
import { GET } from '@/app/api/forecasts/[id]/route'
import { FORECAST_VIEW_INCLUDE, type ForecastView } from '@/lib/services/forecast-view'
import type { Prediction } from '../_forecast/types'

const ID = 'cmforecast000000000000001'
const SLUG = 'will-the-bridge-open-by-june'
const CLAIM = 'Will the bridge open by June?'
const OWNER = 'author-1'

const date = (day: number) => new Date(Date.UTC(2026, 10, day, 10))

/** A forecast with every relation and selected field the loader reads populated, and no nulls. */
const fullRow = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  slug: SLUG,
  claimText: CLAIM,
  detailsText: 'Details',
  resolutionRules: 'Rules',
  outcomeType: 'BINARY',
  outcomePayload: { threshold: 3 },
  evidenceLinks: ['https://evidence.example/1'],
  status: 'ACTIVE',
  isPublic: true,
  shareToken: 'share-token',
  authorId: OWNER,
  originalLanguage: null,
  confidence: 62,
  aiCiLow: 50,
  aiCiHigh: 71,
  settled: false,
  externalMarketInverted: false,
  createdAt: date(1),
  updatedAt: date(5),
  publishedAt: date(2),
  contextUpdatedAt: date(3),
  lockedAt: date(4),
  resolvedAt: date(6),
  claimDeadline: date(20),
  claimStart: date(10),
  resolveByDatetime: date(25),
  author: { id: OWNER, name: 'Alice', username: 'alice', image: 'https://img.example/a.png', rs: 120, eloRating: 1512, role: 'USER', isBot: false },
  newsAnchor: { id: 'na-1', title: 'Bridge works resume', url: 'https://news.example/bridge', source: 'News' },
  tags: [{ id: 't1', name: 'Infrastructure', slug: 'infrastructure' }],
  options: [{ id: 'o1', text: 'Yes', displayOrder: 0, isCorrect: null }],
  commitments: [{
    id: 'c1',
    createdAt: date(4),
    cuCommitted: 40,
    binaryChoice: true,
    rsChange: 1.5,
    user: { id: 'u2', name: 'Bob', username: 'bob', image: null },
    option: { id: 'o1', text: 'Yes' },
  }],
  externalMarket: {
    provider: 'POLYMARKET',
    slug: 'bridge-open',
    url: 'https://polymarket.example/bridge-open',
    question: 'Will the bridge open?',
    outcomes: ['Yes', 'No'],
    resolved: false,
    endDate: date(30),
    snapshots: [{ createdAt: date(3), probability: 0.55 }],
  },
  _count: { commitments: 1 },
  ...overrides,
})

/** The props of the first ForecastDetailClient element in a server component's tree. */
function clientProps(node: ReactNode): Record<string, unknown> | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = clientProps(child)
      if (found) return found
    }
    return null
  }
  const el = node as ReactElement<{ children?: ReactNode }>
  if (el.type === ForecastDetailClient) return el.props as Record<string, unknown>
  return clientProps(el.props?.children)
}

const pageParams = { params: Promise.resolve({ id: SLUG }) }
const localeParams = { params: Promise.resolve({ locale: 'he', id: SLUG }) }
const apiGet = () => GET(new NextRequest(`http://localhost/api/forecasts/${SLUG}`), pageParams)

/** Whether a page route rendered the forecast (true) or 404'd (false). */
async function pageShows(render: () => Promise<unknown>): Promise<boolean> {
  try {
    return clientProps((await render()) as ReactNode) !== null
  } catch (err) {
    if (err instanceof Error && err.message === 'NEXT_NOT_FOUND') return false
    throw err
  }
}

const callers = {
  'page /forecasts/[id]': () => pageShows(() => CanonicalPage(pageParams)),
  'page /[locale]/forecasts/[id]': () => pageShows(() => LocalePage(localeParams)),
  'metadata /forecasts/[id]': async () => JSON.stringify(await canonicalMetadata(pageParams)).includes(CLAIM),
  'metadata /[locale]/forecasts/[id]': async () => JSON.stringify(await localeMetadata(localeParams)).includes(CLAIM),
  'GET /api/forecasts/[id]': async () => {
    const res = await apiGet()
    expect([200, 404]).toContain(res.status)
    return res.status === 200
  },
} as const

const sessions = {
  anonymous: null,
  'another user': { user: { id: 'other-1', role: 'USER' } },
  owner: { user: { id: OWNER, role: 'USER' } },
  admin: { user: { id: 'admin-1', role: 'ADMIN' } },
  approver: { user: { id: 'approver-1', role: 'APPROVER' } },
} as const
type Who = keyof typeof sessions
const everyone = Object.keys(sessions) as Who[]

// Prediction has no soft delete: a deleted forecast is a row that no longer exists.
const cases: [string, ReturnType<typeof fullRow> | null, Who[]][] = [
  ['a public forecast', fullRow(), everyone],
  ['a draft', fullRow({ status: 'DRAFT' }), ['owner', 'admin', 'approver']],
  ['a pending-approval forecast', fullRow({ status: 'PENDING_APPROVAL' }), ['owner', 'admin', 'approver']],
  ['a private forecast', fullRow({ isPublic: false }), ['owner', 'admin', 'approver']],
  ['a deleted forecast', null, []],
]

beforeEach(() => {
  vi.clearAllMocks()
  m.auth.mockResolvedValue(null)
  m.findUniqueUser.mockResolvedValue({ showAiPanel: false })
  m.findManyTranslations.mockResolvedValue([])
  m.getCanonicalSlugForAlias.mockResolvedValue(null)
  m.getUserCommitment.mockResolvedValue(null)
  m.getCachedPredictionTranslation.mockResolvedValue({})
  m.listComments.mockResolvedValue({ comments: [] })
  m.getPageUpdates.mockResolvedValue({ latest: null, earlier: [] })
  m.getProbabilityHistory.mockResolvedValue([])
  m.getPanelSeries.mockResolvedValue([])
  m.getForecastVoters.mockResolvedValue([])
  m.countUsableEvidence.mockResolvedValue(0)
  m.getRealCreator.mockResolvedValue(null)
  m.getLocale.mockResolvedValue('en')
})

describe('page, metadata and API agree on who sees a forecast', () => {
  describe.each(cases)('%s', (_label, forecast, visibleTo) => {
    it.each(everyone)('%s', async (who) => {
      m.auth.mockResolvedValue(sessions[who])
      const results: Record<string, boolean> = {}
      for (const [caller, shows] of Object.entries(callers)) {
        m.findFirst.mockResolvedValue(forecast)
        results[caller] = await shows()
      }
      const expected = visibleTo.includes(who)
      expect(results).toEqual(Object.fromEntries(Object.keys(callers).map((c) => [c, expected])))
    })
  })

  // The one deliberate difference, kept as is: a VOID/UNRESOLVABLE forecast nobody staked
  // on is a 404 page (Google's soft-404 verdict), while its metadata and API stay readable.
  it.each(['VOID', 'UNRESOLVABLE'])('a %s forecast with no commitments: only the pages 404', async (status) => {
    const forecast = fullRow({ status, commitments: [], _count: { commitments: 0 } })
    for (const who of everyone) {
      m.auth.mockResolvedValue(sessions[who])
      const results: Record<string, boolean> = {}
      for (const [caller, shows] of Object.entries(callers)) {
        m.findFirst.mockResolvedValue(forecast)
        results[caller] = await shows()
      }
      expect(results).toEqual({
        'page /forecasts/[id]': false,
        'page /[locale]/forecasts/[id]': false,
        'metadata /forecasts/[id]': true,
        'metadata /[locale]/forecasts/[id]': true,
        'GET /api/forecasts/[id]': true,
      })
    }
  })
})

describe('page and API serve the same forecast fields', () => {
  it('the fixture carries every relation and selected field the loader reads', () => {
    const row = fullRow()
    expect(Object.keys(row)).toEqual(expect.arrayContaining(Object.keys(FORECAST_VIEW_INCLUDE)))
    expect(Object.keys(row.author).sort()).toEqual(Object.keys(FORECAST_VIEW_INCLUDE.author.select).sort())
    expect(Object.keys(row.commitments[0]).sort()).toEqual(Object.keys(FORECAST_VIEW_INCLUDE.commitments.select).sort())
    expect(Object.keys(row.externalMarket).sort()).toEqual(Object.keys(FORECAST_VIEW_INCLUDE.externalMarket.select).sort())
  })

  it('all five callers run the same query', async () => {
    m.findFirst.mockResolvedValue(fullRow())
    for (const shows of Object.values(callers)) expect(await shows()).toBe(true)

    const query = { where: { OR: [{ id: SLUG }, { slug: SLUG }] }, include: FORECAST_VIEW_INCLUDE }
    expect(m.findFirst).toHaveBeenCalledTimes(Object.keys(callers).length)
    for (const [arg] of m.findFirst.mock.calls) expect(arg).toEqual(query)
  })

  it.each([
    ['/forecasts/[id]', () => CanonicalPage(pageParams)],
    ['/[locale]/forecasts/[id]', () => LocalePage(localeParams)],
  ])('%s hands the client what the API returns, apart from the per-viewer extras', async (_route, render) => {
    m.findFirst.mockResolvedValue(fullRow())
    const initialData = clientProps(await render())!.initialData
    const { totalCuCommitted, userCommitment, ...apiForecast } = await (await apiGet()).json()

    expect(JSON.parse(JSON.stringify(initialData))).toEqual(apiForecast)
    expect(totalCuCommitted).toBe(40)
    expect(userCommitment).toBeNull()
  })

  it("the client view-model declares only fields the API sends", () => {
    type ApiExtras = 'totalCuCommitted' | 'userCommitment'
    type Commitment = Prediction['commitments'][number]
    type ViewCommitment = ForecastView['commitments'][number]
    type Market = NonNullable<Prediction['externalMarket']>
    type ViewMarket = NonNullable<ForecastView['externalMarket']>

    expectTypeOf<Exclude<keyof Prediction, keyof ForecastView | ApiExtras>>().toBeNever()
    expectTypeOf<Exclude<keyof Prediction['author'], keyof ForecastView['author']>>().toBeNever()
    expectTypeOf<Exclude<keyof Commitment, keyof ViewCommitment>>().toBeNever()
    expectTypeOf<Exclude<keyof NonNullable<Commitment['user']>, keyof NonNullable<ViewCommitment['user']>>>().toBeNever()
    expectTypeOf<Exclude<keyof Market, keyof ViewMarket>>().toBeNever()
    expectTypeOf<Exclude<keyof Market['snapshots'][number], keyof ViewMarket['snapshots'][number]>>().toBeNever()
    expectTypeOf<Exclude<keyof Prediction['options'][number], keyof ForecastView['options'][number]>>().toBeNever()
    expectTypeOf<Exclude<keyof NonNullable<Prediction['newsAnchor']>, keyof NonNullable<ForecastView['newsAnchor']>>>().toBeNever()
  })
})
