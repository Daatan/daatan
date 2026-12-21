import { describe, it, expect } from 'vitest'
import { DEFAULT_FEED_VIEW, feedApiUrl, feedHref, hasFeedViewParams, isDefaultFeedView, parseFeedView } from '../feed-view'

const parse = (qs: string) => {
  const params = new URLSearchParams(qs)
  return parseFeedView((k) => params.get(k))
}

describe('feed view in the URL (daatan#2414)', () => {
  it('parses the default view from a bare URL and ignores unknown values', () => {
    expect(parse('')).toEqual(DEFAULT_FEED_VIEW)
    expect(parse('status=BOGUS&sortBy=trending&sortOrder=up')).toEqual(DEFAULT_FEED_VIEW)
    expect(isDefaultFeedView(parse('page=2&utm_source=x'))).toBe(true)
    // A removed filter (daatan#2610): old links fall back to the open feed.
    expect(parse('status=NEEDS_REVIEW')).toEqual(DEFAULT_FEED_VIEW)
  })

  it('defaults the order per sort: deadline ascending, the rest descending', () => {
    expect(parse('sortBy=deadline').sortOrder).toBe('asc')
    expect(parse('sortBy=cu').sortOrder).toBe('desc')
    expect(parse('sortBy=deadline&sortOrder=desc').sortOrder).toBe('desc')
  })

  it.each(['/', '/he', '/forecasts', '/ru/forecasts'])('keeps the path it is shown at: %s', (path) => {
    expect(feedHref(path, DEFAULT_FEED_VIEW, [])).toBe(path)
    expect(feedHref(path, { ...DEFAULT_FEED_VIEW, status: 'RESOLVED' }, [])).toBe(`${path}?status=RESOLVED`)
  })

  it('writes only non-default params and round-trips through parse', () => {
    const view = { status: 'PENDING', sortBy: 'deadline', sortOrder: 'desc', q: 'iran' } as const
    const href = feedHref('/forecasts', view, ['Politics', 'Economy'])
    expect(href).toBe('/forecasts?status=PENDING&tags=Politics%2CEconomy&sortBy=deadline&sortOrder=desc&q=iran')
    expect(parse(href.split('?')[1])).toEqual(view)
    expect(feedHref('/', { ...DEFAULT_FEED_VIEW, sortBy: 'deadline', sortOrder: 'asc' }, [])).toBe('/?sortBy=deadline')
  })

  it('builds the API request for each status', () => {
    const api = (status: Parameters<typeof feedApiUrl>[0]['status']) => feedApiUrl({ ...DEFAULT_FEED_VIEW, status }, [])
    expect(api('ACTIVE')).toBe('/api/forecasts?limit=50&status=ACTIVE&sortOrder=desc')
    expect(api('PENDING')).toContain('&status=PENDING&')
    expect(api('RESOLVED')).toContain('&resolvedOnly=true')
    expect(api('ALL')).toBe('/api/forecasts?limit=50&sortOrder=desc')
  })

  it('orders Closing Soon by nearest deadline and ignores the chosen sort there', () => {
    const url = feedApiUrl({ status: 'CLOSING_SOON', sortBy: 'cu', sortOrder: 'desc', q: '' }, [])
    expect(url).toBe('/api/forecasts?limit=50&status=ACTIVE&closingSoon=true&sortOrder=asc')
  })

  it('sends search and topics, and no sortBy for "newest" so search keeps relevance order', () => {
    const url = feedApiUrl({ ...DEFAULT_FEED_VIEW, q: 'oil price' }, ['Economy'])
    expect(url).toBe('/api/forecasts?limit=50&status=ACTIVE&tags=Economy&q=oil%20price&sortOrder=desc')
    expect(feedApiUrl({ ...DEFAULT_FEED_VIEW, sortBy: 'cu' }, [])).toContain('&sortBy=cu&sortOrder=desc')
  })

  it('treats any view param as a filtered page, and page alone as not', () => {
    expect(hasFeedViewParams({})).toBe(false)
    expect(hasFeedViewParams({ page: '2' } as never)).toBe(false)
    for (const p of ['status', 'tags', 'sortBy', 'sortOrder', 'q']) {
      expect(hasFeedViewParams({ [p]: 'x' })).toBe(true)
    }
  })
})
