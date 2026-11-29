import { describe, it, expect, vi, beforeEach } from 'vitest'

const m = vi.hoisted(() => ({ findFirst: vi.fn(), auth: vi.fn() }))

vi.mock('@/lib/prisma', () => ({ prisma: { prediction: { findFirst: m.findFirst } } }))
vi.mock('@/auth', () => ({ auth: m.auth }))
vi.mock('next/og', () => ({
  ImageResponse: class {
    constructor(readonly element: unknown) {}
  },
}))
vi.mock('@/app/opengraph-image', () => ({ default: () => 'site-card' }))

import Image from '../opengraph-image'
import LocaleImage from '../../../[locale]/forecasts/[id]/opengraph-image'

const row = (overrides: Record<string, unknown> = {}) => ({
  claimText: 'Will the bridge open by June?',
  status: 'ACTIVE',
  resolveByDatetime: new Date('2027-06-01T00:00:00.000Z'),
  confidence: 60,
  isPublic: true,
  authorId: 'author-1',
  _count: { commitments: 3 },
  ...overrides,
})

describe.each([
  ['/forecasts/[id]', Image],
  ['/[locale]/forecasts/[id]', LocaleImage],
])('%s/opengraph-image — visibility rule', (_route, render) => {
  const call = () => render({ params: Promise.resolve({ id: 'the-slug' }) })

  beforeEach(() => vi.clearAllMocks())

  it('renders the forecast card for a public forecast', async () => {
    m.findFirst.mockResolvedValue(row())
    expect(JSON.stringify((await call() as unknown as { element: unknown }).element)).toContain('Will the bridge open by June?')
  })

  it('renders the site card for an unknown forecast', async () => {
    m.findFirst.mockResolvedValue(null)
    expect(await call()).toBe('site-card')
  })

  it.each([
    ['a draft', { status: 'DRAFT' }],
    ['a pending-approval forecast', { status: 'PENDING_APPROVAL' }],
    ['an unlisted forecast', { isPublic: false }],
  ])('renders the site card for %s, whoever is signed in', async (_label, overrides) => {
    m.auth.mockResolvedValue({ user: { id: 'author-1', role: 'ADMIN' } })
    m.findFirst.mockResolvedValue(row(overrides))
    expect(await call()).toBe('site-card')
    expect(m.auth).not.toHaveBeenCalled()
  })
})
