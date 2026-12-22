import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockFindFirst, mockTagFindMany, mockAuth } = vi.hoisted(() => ({
  mockFindFirst: vi.fn(),
  mockTagFindMany: vi.fn(),
  mockAuth: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND') },
  redirect: (url: string) => { throw new Error(`307 ${url}`) },
  permanentRedirect: (url: string) => { throw new Error(`308 ${url}`) },
}))

vi.mock('@/lib/prisma', () => ({
  prisma: { user: { findFirst: mockFindFirst }, tag: { findMany: mockTagFindMany } },
}))
vi.mock('@/auth', () => ({ auth: mockAuth }))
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

  it('describes a non-public user as an unknown one, without the name', async () => {
    mockFindFirst.mockResolvedValue({
      name: 'Bob',
      username: 'bob',
      isPublic: false,
      _count: { predictions: 5, commitments: 5 },
    })

    const metadata = await generateMetadata({ params, searchParams: Promise.resolve({}) })

    expect(metadata.robots).toEqual({ index: false })
    expect(metadata.title).toBe('User Not Found')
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

  // daatan#2379: Google indexed these under their own URL in place of the bare profile.
  it.each([
    ['a topic', { tag: 'israel' }],
    ['a non-default tab', { tab: 'resolved' }],
    ['a later page', { page: '3' }],
  ])('noindexes %s of an indexable profile, with no canonical or hreflang', async (_, query) => {
    mockFindFirst.mockResolvedValue({
      id: 'cuid1',
      name: 'Alice',
      username: 'alice',
      isPublic: true,
      _count: { predictions: 1, commitments: 0 },
    })

    const metadata = await generateMetadata({ params, searchParams: Promise.resolve(query) })

    expect(metadata.robots).toEqual({ index: false, follow: true })
    expect(metadata.alternates).toBeNull()
  })

  it.each([
    ['the default tab', { tab: 'created' }],
    ['an unknown tab', { tab: 'nonsense' }],
    ['page 1', { page: '1' }],
    ['an empty topic', { tag: '' }],
  ])('keeps %s indexable: it renders the bare profile', async (_, query) => {
    mockFindFirst.mockResolvedValue({
      id: 'cuid1',
      name: 'Alice',
      username: 'alice',
      isPublic: true,
      _count: { predictions: 1, commitments: 0 },
    })

    const metadata = await generateMetadata({ params, searchParams: Promise.resolve(query) })

    expect(metadata.robots).toBeUndefined()
    expect(metadata.alternates?.canonical).toMatch(/\/profile\/alice$/)
  })

  it('noindexes an unknown user', async () => {
    mockFindFirst.mockResolvedValue(null)

    const metadata = await generateMetadata({ params, searchParams: Promise.resolve({}) })

    expect(metadata.robots).toEqual({ index: false })
  })
})

describe('profile/[id] page redirects (#2379)', () => {
  const open = (id: string, searchParams = {}) =>
    PublicProfilePage({ params: Promise.resolve({ id }), searchParams: Promise.resolve(searchParams) })

  beforeEach(() => {
    vi.clearAllMocks()
    mockAuth.mockResolvedValue(null)
    mockTagFindMany.mockResolvedValue([])
    mockFindFirst.mockResolvedValue({ id: 'cuid1', name: 'Alice', username: 'alice', isPublic: true, image: null, website: null })
  })

  it('moves the id URL to the username URL', async () => {
    await expect(open('cuid1')).rejects.toThrow(/^308 \/profile\/alice$/)
  })

  it('keeps the tab, topic and page', async () => {
    await expect(open('cuid1', { tab: 'resolved', tag: 'israel', page: '2' }))
      .rejects.toThrow(/^308 \/profile\/alice\?tab=resolved&tag=israel&page=2$/)
  })

  it('renders the username URL', async () => {
    await expect(open('alice')).resolves.toBeTruthy()
  })

  it('renders the id URL of a user without a username', async () => {
    mockFindFirst.mockResolvedValue({ id: 'cuid1', name: 'Alice', username: null, isPublic: true, image: null, website: null })
    await expect(open('cuid1')).resolves.toBeTruthy()
  })

  it.each(['cuid1', 'alice'])('sends the owner from /profile/%s to their own profile', async (id) => {
    mockAuth.mockResolvedValue({ user: { id: 'cuid1' } })
    await expect(open(id)).rejects.toThrow(/^307 \/profile$/)
  })
})

describe('profile/[id] page of a non-public user', () => {
  const open = (id: string) =>
    PublicProfilePage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) })

  beforeEach(() => {
    vi.clearAllMocks()
    mockTagFindMany.mockResolvedValue([])
    mockFindFirst.mockResolvedValue({ id: 'cuid1', name: 'Bob', username: 'bob', isPublic: false, image: null, website: null })
  })

  // By id too: the 308 to the username URL must not come first.
  it.each([
    ['a signed-out visitor', 'bob', null],
    ['a signed-out visitor', 'cuid1', null],
    ['another user', 'bob', { user: { id: 'cuid2', role: 'USER' } }],
  ])('is a 404 for %s at /profile/%s', async (_who, id, session) => {
    mockAuth.mockResolvedValue(session)
    await expect(open(id)).rejects.toThrow(/^NOT_FOUND$/)
    expect(mockTagFindMany).not.toHaveBeenCalled()
  })

  it('still sends the owner to their own profile', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'cuid1' } })
    await expect(open('bob')).rejects.toThrow(/^307 \/profile$/)
  })
})

describe('profile/[id] page header counts', () => {
  it('counts only what the profile lists (forecasts an anonymous visitor may view)', async () => {
    vi.clearAllMocks()
    mockFindFirst.mockResolvedValue({ id: 'u1', name: 'Alice', username: 'alice', isPublic: true, image: null, website: null, _count: { predictions: 0, commitments: 0 } })
    mockTagFindMany.mockResolvedValue([])

    await PublicProfilePage({ params: Promise.resolve({ id: 'alice' }), searchParams: Promise.resolve({}) })

    const published = { isPublic: true, status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] } }
    const query = mockFindFirst.mock.calls.map(([q]) => q).find(q => q.select._count)
    expect(query.select._count).toEqual({
      select: { predictions: { where: published }, commitments: { where: { prediction: published } } },
    })
  })
})

describe('profile/[id] page tag list', () => {
  it('counts only forecasts the profile lists (an anonymous visitor may view them)', async () => {
    mockFindFirst.mockResolvedValue({ id: 'u1', name: 'Alice', username: 'alice', isPublic: true, image: null, website: null })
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
