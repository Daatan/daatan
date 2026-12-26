import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'

const { mockGetVisibleTagLinks } = vi.hoisted(() => ({ mockGetVisibleTagLinks: vi.fn() }))

vi.mock('@/lib/services/crawl-links', () => ({ getVisibleTagLinks: mockGetVisibleTagLinks }))
vi.mock('next/server', () => ({ connection: async () => undefined }))
vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl')
  const messages = { en: (await import('@/../messages/en.json')).default, he: (await import('@/../messages/he.json')).default }
  return {
    getLocale: async () => 'en',
    getTranslations: async ({ locale, namespace }: { locale: 'en' | 'he'; namespace: string }) =>
      createTranslator({ locale, messages: messages[locale], namespace: namespace as never }),
  }
})
vi.mock('@/components/JsonLd', () => ({ JsonLd: () => null }))

import { generateMetadata } from '../page'
import { generateMetadata as localeMetadata } from '../../[locale]/tags/page'
import TagsIndex from '../TagsIndex'

describe('/tags index', () => {
  beforeEach(() => vi.clearAllMocks())

  it('server-renders a link to every tag with visible forecasts', async () => {
    mockGetVisibleTagLinks.mockResolvedValue([
      { name: 'Israel', slug: 'israel', count: 12 },
      { name: 'AI', slug: 'ai', count: 3 },
    ])
    render(await TagsIndex({}))
    expect(screen.getByRole('link', { name: /Israel/ })).toHaveAttribute('href', '/tags/israel')
    expect(screen.getByRole('link', { name: /AI/ })).toHaveAttribute('href', '/tags/ai')
  })

  it('falls back to a forecasts link when there are no tags or the lookup fails', async () => {
    mockGetVisibleTagLinks.mockRejectedValue(new Error('db down'))
    render(await TagsIndex({}))
    expect(screen.getByRole('link', { name: 'Browse all forecasts' })).toHaveAttribute('href', '/forecasts')
  })

  it('is self-canonical, with he/ru alternates', async () => {
    expect((await generateMetadata()).alternates).toEqual({
      canonical: 'https://daatan.com/tags',
      languages: {
        'x-default': 'https://daatan.com/tags',
        en: 'https://daatan.com/tags',
        he: 'https://daatan.com/he/tags',
        ru: 'https://daatan.com/ru/tags',
      },
    })
  })

  it('on a locale URL links the locale tag pages and translates standard topics (daatan#2213)', async () => {
    mockGetVisibleTagLinks.mockResolvedValue([
      { name: 'Politics', slug: 'politics', count: 12 },
      { name: 'Knesset', slug: 'knesset', count: 3 },
    ])
    render(await TagsIndex({ locale: 'he' }))
    expect(screen.getByRole('link', { name: /פוליטיקה/ })).toHaveAttribute('href', '/he/tags/politics')
    expect(screen.getByRole('link', { name: /Knesset/ })).toHaveAttribute('href', '/he/tags/knesset')
    const metadata = await localeMetadata({ params: Promise.resolve({ locale: 'he' }) })
    expect(metadata.alternates?.canonical).toBe('https://daatan.com/he/tags')
  })
})
