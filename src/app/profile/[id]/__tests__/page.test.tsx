import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockFindFirst, mockTagFindMany } = vi.hoisted(() => ({
  mockFindFirst: vi.fn(),
  mockTagFindMany: vi.fn(),
}))

vi.mock('@/lib/prisma', () => ({
  prisma: { user: { findFirst: mockFindFirst }, tag: { findMany: mockTagFindMany } },
}))
vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/services/profile', () => ({
  loadProfileScores: vi.fn(),
  loadProfileTab: vi.fn(),
}))
vi.mock('@/components/profile/UserProfileView', () => ({ UserProfileView: () => null }))
vi.mock('@/components/JsonLd', () => ({ JsonLd: () => null }))

import PublicProfilePage, { generateMetadata } from '../page'

describe('profile/[id] page generateMetadata', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const params = Promise.resolve({ id: 'alice' })

  it('counts only what the profile lists (forecasts an anonymous visitor may view) for the thin-content check', async () => {
    mockFindFirst.mockResolvedValue({
      name: 'Alice',
      username: 'alice',
      isPublic: true,
      _count: { predictions: 0, commitments: 0 },
    })

    await generateMetadata({ params, searchParams: Promise.resolve({}) })

    const query = mockFindFirst.mock.calls[0][0]
    const published = { isPublic: true, status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] } }
    expect(query.select._count.select.predictions).toEqual({ where: published })
    expect(query.select._count.select.commitments).toEqual({ where: { prediction: published } })
  })

  it('noindexes a public profile whose only content is private', async () => {
    // The DB row's raw predictions/commitments counts would be > 0, but the
    // filtered _count the query actually requests is 0.
    mockFindFirst.mockResolvedValue({
      name: 'Alice',
      username: 'alice',
      isPublic: true,
      _count: { predictions: 0, commitments: 0 },
    })

    const metadata = await generateMetadata({ params, searchParams: Promise.resolve({}) })

    expect(metadata.robots).toEqual({ index: false, follow: true })
  })

  it('indexes a public profile with at least one public prediction', async () => {
    mockFindFirst.mockResolvedValue({
      name: 'Alice',
      username: 'alice',
      isPublic: true,
      _count: { predictions: 1, commitments: 0 },
    })

    const metadata = await generateMetadata({ params, searchParams: Promise.resolve({}) })

    expect(metadata.robots).toBeUndefined()
  })

  it('noindexes a private user regardless of content', async () => {
    mockFindFirst.mockResolvedValue({
      name: 'Bob',
      username: 'bob',
      isPublic: false,
      _count: { predictions: 5, commitments: 5 },
    })

    const metadata = await generateMetadata({ params, searchParams: Promise.resolve({}) })

    expect(metadata.robots).toEqual({ index: false, follow: false })
  })

  it('canonicalizes a username profile to /profile/<username>', async () => {
    mockFindFirst.mockResolvedValue({
      id: 'cuid1',
      name: 'Alice',
      username: 'alice',
      isPublic: true,
      _count: { predictions: 1, commitments: 0 },
    })

    const metadata = await generateMetadata({ params, searchParams: Promise.resolve({}) })

    expect(metadata.alternates?.canonical).toMatch(/\/profile\/alice$/)
    expect(metadata.title).toBe('Alice (@alice) — Forecast Track Record')
  })

  it('canonicalizes a usernameless profile to its id, not /profile/null (#2052)', async () => {
    mockFindFirst.mockResolvedValue({
      id: 'cmt9ytmot030x01l3qomow7nh',
      name: 'Yoel',
      username: null,
      isPublic: true,
      _count: { predictions: 1, commitments: 0 },
    })

    const metadata = await generateMetadata({
      params: Promise.resolve({ id: 'cmt9ytmot030x01l3qomow7nh' }),
      searchParams: Promise.resolve({}),
    })

    expect(metadata.alternates?.canonical).toMatch(/\/profile\/cmt9ytmot030x01l3qomow7nh$/)
    expect((metadata.openGraph as { url?: string }).url).toBe(metadata.alternates?.canonical)
    expect(metadata.title).toBe('Yoel — Forecast Track Record')
  })

  it('noindexes an unknown user', async () => {
    mockFindFirst.mockResolvedValue(null)

    const metadata = await generateMetadata({ params, searchParams: Promise.resolve({}) })

    expect(metadata.robots).toEqual({ index: false })
  })
})

describe('profile/[id] page header counts', () => {
  it('counts only what the profile lists (forecasts an anonymous visitor may view)', async () => {
    vi.clearAllMocks()
    mockFindFirst.mockResolvedValue({ id: 'u1', name: 'Alice', username: 'alice', image: null, website: null, _count: { predictions: 0, commitments: 0 } })
    mockTagFindMany.mockResolvedValue([])

    await PublicProfilePage({ params: Promise.resolve({ id: 'alice' }), searchParams: Promise.resolve({}) })

    const published = { isPublic: true, status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] } }
    const query = mockFindFirst.mock.calls[0][0]
    expect(query.select._count).toEqual({
      select: { predictions: { where: published }, commitments: { where: { prediction: published } } },
    })
  })
})

describe('profile/[id] page tag list', () => {
  it('counts only forecasts the profile lists (an anonymous visitor may view them)', async () => {
    mockFindFirst.mockResolvedValue({ id: 'u1', name: 'Alice', username: 'alice', image: null, website: null })
    mockTagFindMany.mockResolvedValue([])

    await PublicProfilePage({ params: Promise.resolve({ id: 'alice' }), searchParams: Promise.resolve({}) })

    const committed = {
      isPublic: true,
      status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] },
      commitments: { some: { userId: 'u1' } },
    }
    const query = mockTagFindMany.mock.calls[0][0]
    expect(query.where).toEqual({ predictions: { some: committed } })
    expect(query.select._count).toEqual({ select: { predictions: { where: committed } } })
  })
})
