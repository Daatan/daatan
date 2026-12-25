import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockGetTagBySlug, mockGetVisibleCount, mockListForecasts, mockEnrichPredictions, mockNotFound } = vi.hoisted(() => ({
  mockGetTagBySlug: vi.fn(),
  mockGetVisibleCount: vi.fn(),
  mockListForecasts: vi.fn(),
  mockEnrichPredictions: vi.fn(),
  mockNotFound: vi.fn(() => { throw new Error('NEXT_NOT_FOUND') }),
}))

vi.mock('@/lib/services/tag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/tag')>()),
  getTagBySlug: mockGetTagBySlug,
  getVisibleTagPredictionCount: mockGetVisibleCount,
}))
vi.mock('@/lib/services/forecast', () => ({
  listForecasts: mockListForecasts,
  enrichPredictions: mockEnrichPredictions,
}))
vi.mock('next/navigation', () => ({ notFound: mockNotFound }))
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl')
  const messages = { en: (await import('@/../messages/en.json')).default, he: (await import('@/../messages/he.json')).default }
  return {
    getLocale: async () => 'en',
    getTranslations: async ({ locale, namespace }: { locale: 'en' | 'he'; namespace: string }) =>
      createTranslator({ locale, messages: messages[locale], namespace: namespace as never }),
  }
})
vi.mock('../TagFeed', () => ({ default: () => null }))
vi.mock('@/components/JsonLd', () => ({ JsonLd: () => null }))

import TagPage, { generateMetadata } from '../page'
import { generateMetadata as localeMetadata } from '../../../[locale]/tags/[slug]/page'

describe('tags/[slug] page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetVisibleCount.mockResolvedValue(0)
    mockListForecasts.mockResolvedValue({ predictions: [], total: 0 })
    mockEnrichPredictions.mockReturnValue([])
  })

  const params = Promise.resolve({ slug: 'chess' })
  const searchParams = Promise.resolve({})

  it('generateMetadata returns noindex for an unknown slug', async () => {
    mockGetTagBySlug.mockResolvedValue(null)

    const metadata = await generateMetadata({ params, searchParams })

    expect(metadata.robots).toEqual({ index: false, follow: false })
    expect(mockGetVisibleCount).not.toHaveBeenCalled()
  })

  it('generateMetadata returns noindex for a tag that has never had any predictions', async () => {
    mockGetTagBySlug.mockResolvedValue({ id: 't1', name: 'Chess', slug: 'chess', count: 0 })

    const metadata = await generateMetadata({ params, searchParams })

    expect(metadata.robots).toEqual({ index: false, follow: false })
    expect(mockGetVisibleCount).not.toHaveBeenCalled()
  })

  it('generateMetadata returns noindex when the tag has predictions but none are currently visible', async () => {
    mockGetTagBySlug.mockResolvedValue({ id: 't1', name: 'Chess', slug: 'chess', count: 3 })
    mockGetVisibleCount.mockResolvedValue(0)

    const metadata = await generateMetadata({ params, searchParams })

    expect(metadata.robots).toEqual({ index: false, follow: false })
  })

  it.each([1, 2])('generateMetadata noindexes a thin tag with %i visible forecast(s) but keeps links followable (daatan#2379)', async (visible) => {
    mockGetTagBySlug.mockResolvedValue({ id: 't1', name: 'Chess', slug: 'chess', count: 5 })
    mockGetVisibleCount.mockResolvedValue(visible)

    const metadata = await generateMetadata({ params, searchParams })

    expect(metadata.robots).toEqual({ index: false, follow: true })
  })

  it('generateMetadata returns a real canonical when the tag has visible predictions', async () => {
    mockGetTagBySlug.mockResolvedValue({ id: 't1', name: 'Chess', slug: 'chess', count: 3 })
    mockGetVisibleCount.mockResolvedValue(3)

    const metadata = await generateMetadata({ params, searchParams })

    expect(metadata.robots).toBeUndefined()
    expect(metadata.alternates?.canonical).toBe('https://daatan.com/tags/chess')
    expect(metadata.alternates?.languages).toMatchObject({ he: 'https://daatan.com/he/tags/chess' })
    expect(metadata.description).toBe('Browse 3 community forecasts tagged "Chess" on Daatan.')
  })

  it('localizes a locale tag page and self-canonicals it, page included (daatan#2213)', async () => {
    mockGetTagBySlug.mockResolvedValue({ id: 't1', name: 'Politics', slug: 'politics', count: 30 })
    mockGetVisibleCount.mockResolvedValue(30)

    const metadata = await localeMetadata({
      params: Promise.resolve({ locale: 'he', slug: 'politics' }),
      searchParams: Promise.resolve({ page: '2' }),
    })

    expect(metadata.title).toBe('תחזיות: פוליטיקה — עמוד 2')
    expect(metadata.alternates).toEqual({
      canonical: 'https://daatan.com/he/tags/politics?page=2',
      languages: {
        'x-default': 'https://daatan.com/tags/politics?page=2',
        en: 'https://daatan.com/tags/politics?page=2',
        he: 'https://daatan.com/he/tags/politics?page=2',
        ru: 'https://daatan.com/ru/tags/politics?page=2',
      },
    })
  })

  it('generateMetadata self-canonicals ?page=N (daatan#2449)', async () => {
    mockGetTagBySlug.mockResolvedValue({ id: 't1', name: 'Chess', slug: 'chess', count: 30 })
    mockGetVisibleCount.mockResolvedValue(30)

    const metadata = await generateMetadata({ params, searchParams: Promise.resolve({ page: '2' }) })

    expect(metadata.alternates?.canonical).toBe('https://daatan.com/tags/chess?page=2')
    expect(metadata.openGraph).toMatchObject({ url: 'https://daatan.com/tags/chess?page=2' })
    expect(metadata.title).toBe('Chess forecasts — Page 2')
  })

  it.each(['1', '0', 'abc', '-3'])('generateMetadata keeps the bare canonical for ?page=%s', async (page) => {
    mockGetTagBySlug.mockResolvedValue({ id: 't1', name: 'Chess', slug: 'chess', count: 30 })
    mockGetVisibleCount.mockResolvedValue(30)

    const metadata = await generateMetadata({ params, searchParams: Promise.resolve({ page }) })

    expect(metadata.alternates?.canonical).toBe('https://daatan.com/tags/chess')
    expect(metadata.title).toBe('Chess forecasts')
  })

  it('calls notFound() for an unknown slug', async () => {
    mockGetTagBySlug.mockResolvedValue(null)

    await expect(TagPage({ params, searchParams })).rejects.toThrow('NEXT_NOT_FOUND')
    expect(mockNotFound).toHaveBeenCalled()
  })

  it('calls notFound() for a tag that has never had any predictions', async () => {
    mockGetTagBySlug.mockResolvedValue({ id: 't1', name: 'Chess', slug: 'chess', count: 0 })

    await expect(TagPage({ params, searchParams })).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('renders (does not 404) when the tag exists with predictions, even if none currently visible', async () => {
    mockGetTagBySlug.mockResolvedValue({ id: 't1', name: 'Chess', slug: 'chess', count: 3 })
    mockListForecasts.mockResolvedValue({ predictions: [], total: 0 })

    await expect(TagPage({ params, searchParams })).resolves.toBeTruthy()
    expect(mockNotFound).not.toHaveBeenCalled()
    expect(mockListForecasts.mock.calls[0][0].where).toEqual({ status: 'ACTIVE', isPublic: true, tags: { some: { id: 't1' } } })
  })

  it('404s a ?page=N past the last page (daatan#2449)', async () => {
    mockGetTagBySlug.mockResolvedValue({ id: 't1', name: 'Chess', slug: 'chess', count: 25 })
    mockListForecasts.mockResolvedValue({ predictions: [], total: 25 })

    await expect(TagPage({ params, searchParams: Promise.resolve({ page: '3' }) })).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('renders the last partial page', async () => {
    mockGetTagBySlug.mockResolvedValue({ id: 't1', name: 'Chess', slug: 'chess', count: 25 })
    mockListForecasts.mockResolvedValue({ predictions: [], total: 25 })

    await expect(TagPage({ params, searchParams: Promise.resolve({ page: '2' }) })).resolves.toBeTruthy()
    expect(mockListForecasts.mock.calls[0][0].page).toBe(2)
  })
})
