import { describe, it, expect, vi } from 'vitest'

// daatan#2414: the locale feeds (/he, /he/forecasts, ...) keep filtered views out of the index,
// like / and /forecasts do.

vi.mock('next/cache', () => ({ unstable_cache: <T,>(fn: T) => fn }))
vi.mock('@/lib/services/forecast', () => ({ listForecasts: vi.fn(), enrichPredictions: vi.fn() }))
vi.mock('@/lib/services/topic-counts', () => ({ getOpenTopicCounts: vi.fn(async () => ({})) }))
vi.mock('@/components/feed/ForecastFeed', () => ({ ForecastFeed: () => null }))
vi.mock('next-intl/server', () => ({
  getLocale: async () => 'he',
  getTranslations: async () => (key: string) => key,
}))

import { generateMetadata as localeHomeMeta } from '../page'
import { generateMetadata as localeForecastsMeta } from '../forecasts/page'

const args = (query: Record<string, string>) => ({
  params: Promise.resolve({ locale: 'he' }),
  searchParams: Promise.resolve(query),
})

describe.each([
  ['/he', localeHomeMeta],
  ['/he/forecasts', localeForecastsMeta],
])('%s metadata', (_path, generateMetadata) => {
  it('leaves the default view (and a bare ?page=) indexable', async () => {
    expect((await generateMetadata(args({}))).robots).toBeUndefined()
    if (_path.endsWith('forecasts')) expect((await generateMetadata(args({ page: '2' }))).robots).toBeUndefined()
  })

  it.each(['status', 'tags', 'sortBy', 'sortOrder', 'q'])('noindexes a ?%s= view', async (param) => {
    expect((await generateMetadata(args({ [param]: 'x' }))).robots).toEqual({ index: false, follow: false })
  })
})
