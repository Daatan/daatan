import { describe, it, expect, vi, beforeEach } from 'vitest'

const m = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findManyTranslations: vi.fn(),
  auth: vi.fn(),
  getCachedPredictionTranslation: vi.fn(),
  getLocale: vi.fn(),
  selfHosted: false,
}))

vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
  permanentRedirect: (url: string) => { throw new Error(`REDIRECT ${url}`) },
}))
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key, getLocale: m.getLocale }))
vi.mock('@/lib/edition', () => ({ isSelfHosted: () => m.selfHosted }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findFirst: m.findFirst },
    predictionTranslation: { findMany: m.findManyTranslations },
  },
}))
vi.mock('@/auth', () => ({ auth: m.auth }))
vi.mock('@/lib/services/comment', () => ({ listComments: vi.fn() }))
vi.mock('@/lib/services/context', () => ({ getPageUpdates: vi.fn(), getProbabilityHistory: vi.fn() }))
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
import { homeV5Metadata } from '@/components/home-v5/meta'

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
    m.getLocale.mockResolvedValue('en')
    m.selfHosted = false
  })

  const noindex = { index: false, follow: false }

  it('an unknown forecast gets the landing-page metadata a first-time visitor sees at the root, noindexed', async () => {
    m.auth.mockResolvedValue(null)
    m.findFirst.mockResolvedValue(null)

    expect(await routes[0][1]()).toEqual({ ...(await homeV5Metadata('en')), robots: noindex })
    expect(await routes[1][1]()).toEqual({ ...(await homeV5Metadata('he')), robots: noindex })
  })

  it('the English route uses the negotiated locale, as the root does', async () => {
    m.auth.mockResolvedValue(null)
    m.findFirst.mockResolvedValue(null)
    m.getLocale.mockResolvedValue('ru')

    expect(await routes[0][1]()).toEqual({ ...(await homeV5Metadata('ru')), robots: noindex })
  })

  it('a self-hosted install keeps the feed homepage metadata, since its root is the feed', async () => {
    m.selfHosted = true
    m.auth.mockResolvedValue(null)
    m.findFirst.mockResolvedValue(null)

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

describe('forecast page <title> asks an open forecast as a question', () => {
  const STATEMENT = 'The bridge will open by June 30, 2027.'
  const QUESTION = 'Will the bridge open by June 30, 2027?'
  const HE_STATEMENT = 'הגשר ייפתח עד 30 ביוני 2027.'

  beforeEach(() => {
    vi.clearAllMocks()
    m.auth.mockResolvedValue(null)
    m.getCachedPredictionTranslation.mockResolvedValue({})
    m.findManyTranslations.mockResolvedValue([{ language: 'he' }])
    m.getLocale.mockResolvedValue('en')
    m.selfHosted = false
  })

  it('canonical: the <title> is the question, OG and Twitter keep the claim', async () => {
    m.findFirst.mockResolvedValue(row({ claimText: STATEMENT }))
    const result = await routes[0][1]()
    expect(result.title).toEqual({ absolute: `${QUESTION} | DAATAN` })
    expect(result.openGraph?.title).toBe(STATEMENT)
    expect(result.twitter?.title).toBe(STATEMENT)
  })

  it('canonical: a resolved forecast keeps the claim', async () => {
    m.findFirst.mockResolvedValue(
      row({ claimText: STATEMENT, status: 'RESOLVED_CORRECT', resolutionOutcome: 'correct', resolvedAt: new Date('2027-07-01') }),
    )
    expect((await routes[0][1]()).title).toEqual({ absolute: `${STATEMENT} | DAATAN` })
  })

  it('he: a translated claim is asked with האם, OG keeps the translation', async () => {
    m.findFirst.mockResolvedValue(row({ claimText: STATEMENT }))
    m.getCachedPredictionTranslation.mockResolvedValue({ claimText: HE_STATEMENT })
    const result = await routes[1][1]()
    expect(result.title).toBe('האם הגשר ייפתח עד 30 ביוני 2027?')
    expect(result.openGraph?.title).toBe(HE_STATEMENT)
  })

  it('he: an untranslated page keeps the English claim', async () => {
    m.findFirst.mockResolvedValue(row({ claimText: STATEMENT }))
    expect((await routes[1][1]()).title).toBe(STATEMENT)
  })

  it('he: a resolved forecast keeps the translated claim', async () => {
    m.findFirst.mockResolvedValue(
      row({ claimText: STATEMENT, status: 'RESOLVED_WRONG', resolutionOutcome: 'wrong', resolvedAt: new Date('2027-07-01') }),
    )
    m.getCachedPredictionTranslation.mockResolvedValue({ claimText: HE_STATEMENT })
    expect((await routes[1][1]()).title).toBe(HE_STATEMENT)
  })

  it('a noindexed forecast shown to its owner keeps the claim', async () => {
    m.auth.mockResolvedValue(sessions.owner)
    m.findFirst.mockResolvedValue(row({ claimText: STATEMENT, status: 'DRAFT' }))
    for (const [, metadata] of routes) expect((await metadata()).title).toBe(STATEMENT)
  })
})
