import { describe, it, expect, vi, beforeEach } from 'vitest'

const m = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findManyTranslations: vi.fn(),
  auth: vi.fn(),
  getCachedPredictionTranslation: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
  permanentRedirect: (url: string) => { throw new Error(`REDIRECT ${url}`) },
}))
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findFirst: m.findFirst },
    predictionTranslation: { findMany: m.findManyTranslations },
  },
}))
vi.mock('@/auth', () => ({ auth: m.auth }))
vi.mock('@/lib/services/comment', () => ({ listComments: vi.fn() }))
vi.mock('@/lib/services/context', () => ({ getContextTimeline: vi.fn(), getProbabilityHistory: vi.fn() }))
vi.mock('@/lib/services/ai-panel-read', () => ({ getPanelSeries: vi.fn() }))
vi.mock('@/lib/services/forecast-sources', () => ({ getForecastVoters: vi.fn(), getContributingSources: vi.fn() }))
vi.mock('@/lib/services/evidence-pool', () => ({ countUsableEvidence: vi.fn() }))
vi.mock('@/lib/services/daatan-author', () => ({ getRealCreator: vi.fn() }))
vi.mock('@/lib/services/forecast', () => ({ getCanonicalSlugForAlias: vi.fn() }))
vi.mock('@/lib/services/translation', () => ({ getCachedPredictionTranslation: m.getCachedPredictionTranslation }))
vi.mock('@/lib/author-json-ld', () => ({ authorJsonLd: () => ({}) }))
vi.mock('@/components/JsonLd', () => ({ JsonLd: () => null }))
vi.mock('@/components/forecasts/RelatedForecasts', () => ({ default: () => null }))
vi.mock('../ForecastDetailClient', () => ({ default: () => null }))

import { generateMetadata as canonicalMetadata } from '../page'
import { generateMetadata as localeMetadata } from '../../../[locale]/forecasts/[id]/page'
import { homeMetadata, localeHomeMetadata, siteDefaultTitle } from '@/lib/home-metadata'

const CLAIM = 'Will the bridge open by June?'
const SLUG = 'will-the-bridge-open-by-june'
const ID = 'cmforecast000000000000001'

const row = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  claimText: CLAIM,
  detailsText: 'Details',
  slug: SLUG,
  isPublic: true,
  status: 'ACTIVE',
  authorId: 'author-1',
  resolveByDatetime: new Date('2027-06-01T00:00:00.000Z'),
  resolutionOutcome: null,
  resolvedAt: null,
  tags: [],
  _count: { commitments: 0 },
  ...overrides,
})

const sessions = {
  anonymous: null,
  'another user': { user: { id: 'other-1', role: 'USER' } },
  owner: { user: { id: 'author-1', role: 'USER' } },
  admin: { user: { id: 'admin-1', role: 'ADMIN' } },
  approver: { user: { id: 'approver-1', role: 'APPROVER' } },
}

const routes = [
  ['/forecasts/[id]', () => canonicalMetadata({ params: Promise.resolve({ id: SLUG }) })],
  ['/[locale]/forecasts/[id]', () => localeMetadata({ params: Promise.resolve({ locale: 'he', id: SLUG }) })],
] as const

const hidden = [
  ['a draft', { status: 'DRAFT' }],
  ['a pending-approval forecast', { status: 'PENDING_APPROVAL' }],
  ['an unlisted forecast', { isPublic: false }],
] as const

describe('forecast page metadata — visibility rule', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.findManyTranslations.mockResolvedValue([])
    m.getCachedPredictionTranslation.mockResolvedValue({})
  })

  it('an unknown forecast gets the homepage metadata, noindexed', async () => {
    m.auth.mockResolvedValue(null)
    m.findFirst.mockResolvedValue(null)
    const noindex = { index: false, follow: false }

    expect(await routes[0][1]()).toEqual({ ...homeMetadata(), title: { absolute: siteDefaultTitle() }, robots: noindex })
    expect(await routes[1][1]()).toEqual({ ...localeHomeMetadata('he'), robots: noindex })
  })

  describe.each(routes)('%s', (_route, metadata) => {
    describe.each(hidden)('%s', (_label, overrides) => {
      it.each(['anonymous', 'another user'] as const)('looks the same as an unknown forecast to %s', async (who) => {
        m.auth.mockResolvedValue(sessions[who])
        m.findFirst.mockResolvedValue(null)
        const unknown = await metadata()
        m.findFirst.mockResolvedValue(row(overrides))
        const result = await metadata()

        expect(result).toEqual(unknown)
        const text = JSON.stringify(result)
        for (const leak of [CLAIM, SLUG, ID, 'Details']) expect(text).not.toContain(leak)
      })

      it.each(['owner', 'admin', 'approver'] as const)('carries the claim for the %s, still noindexed', async (who) => {
        m.auth.mockResolvedValue(sessions[who])
        m.findFirst.mockResolvedValue(row(overrides))
        const result = await metadata()

        expect(result.title).toBe(CLAIM)
        expect(result.robots).toEqual({ index: false, follow: false })
      })
    })

    it('a public forecast keeps its own metadata and reads no session', async () => {
      m.auth.mockResolvedValue(null)
      m.findFirst.mockResolvedValue(row())
      m.findManyTranslations.mockResolvedValue([{ language: 'he' }])
      const result = await metadata()

      expect(JSON.stringify(result)).toContain(CLAIM)
      expect(result.robots).toBeUndefined()
      expect(m.auth).not.toHaveBeenCalled()
    })
  })
})
