// The forecast feed's view (status filter, sort, search) as URL query params — one shape for
// every URL that renders the feed: /, /he|ru|eo, /forecasts and /he|ru|eo/forecasts (daatan#2414).
// Pure helpers: also used by the Edge proxy (first-visit.ts) and the server pages.

export type FeedStatus = 'ACTIVE' | 'PENDING' | 'RESOLVED' | 'CLOSING_SOON' | 'ALL'
export type FeedSort = 'newest' | 'deadline' | 'cu' | 'updated'
export type FeedSortOrder = 'asc' | 'desc'

export interface FeedView {
  status: FeedStatus
  sortBy: FeedSort
  sortOrder: FeedSortOrder
  q: string
}

const STATUSES: readonly string[] = ['ACTIVE', 'PENDING', 'RESOLVED', 'CLOSING_SOON', 'ALL']
const SORTS: readonly string[] = ['newest', 'deadline', 'cu', 'updated']

const isStatus = (v: string | null): v is FeedStatus => v != null && STATUSES.includes(v)
const isSort = (v: string | null): v is FeedSort => v != null && SORTS.includes(v)

/** Params that select a non-default view. Any of them makes the URL a client-rendered, noindex variant. */
export const FEED_VIEW_PARAMS = ['status', 'tags', 'sortBy', 'sortOrder', 'q'] as const

/** A feed page's search params, as the server receives them. */
export type FeedSearchParams = Partial<Record<(typeof FEED_VIEW_PARAMS)[number], string | string[]>>

export const DEFAULT_FEED_VIEW: FeedView = { status: 'ACTIVE', sortBy: 'newest', sortOrder: 'desc', q: '' }

export function defaultSortOrder(sort: FeedSort): FeedSortOrder {
  return sort === 'deadline' ? 'asc' : 'desc'
}

export function parseFeedView(get: (key: string) => string | null): FeedView {
  const status = get('status')
  const sortBy = get('sortBy')
  const sortOrder = get('sortOrder')
  const sort = isSort(sortBy) ? sortBy : 'newest'
  return {
    status: isStatus(status) ? status : 'ACTIVE',
    sortBy: sort,
    sortOrder: sortOrder === 'asc' || sortOrder === 'desc' ? sortOrder : defaultSortOrder(sort),
    q: get('q')?.trim() ?? '',
  }
}

export function isDefaultFeedView(view: FeedView): boolean {
  return view.status === 'ACTIVE' && view.sortBy === 'newest' && view.sortOrder === 'desc' && !view.q
}

/** The feed URL for a view, on the path it is shown at; params at their defaults are left out. */
export function feedHref(pathname: string, view: FeedView, tags: string[]): string {
  const params = new URLSearchParams()
  if (view.status !== 'ACTIVE') params.set('status', view.status)
  if (tags.length > 0) params.set('tags', tags.join(','))
  if (view.sortBy !== 'newest') params.set('sortBy', view.sortBy)
  if (view.sortOrder !== defaultSortOrder(view.sortBy)) params.set('sortOrder', view.sortOrder)
  if (view.q) params.set('q', view.q)
  const qs = params.toString()
  return qs ? `${pathname}?${qs}` : pathname
}

/** The /api/forecasts request for a view. */
/** Forecasts per API request; "Show more" adds the next page of this size. */
export const FEED_FETCH_SIZE = 50

export function feedApiUrl(view: FeedView, tags: string[], page = 1): string {
  let url = `/api/forecasts?limit=${FEED_FETCH_SIZE}`
  if (page > 1) url += `&page=${page}`
  if (view.status === 'ACTIVE') url += '&status=ACTIVE'
  else if (view.status === 'PENDING') url += '&status=PENDING'
  else if (view.status === 'RESOLVED') url += '&resolvedOnly=true'
  else if (view.status === 'CLOSING_SOON') url += '&status=ACTIVE&closingSoon=true'

  if (tags.length > 0) url += `&tags=${encodeURIComponent(tags.join(','))}`
  if (view.q) url += `&q=${encodeURIComponent(view.q)}`

  if (view.status === 'CLOSING_SOON') {
    // Its own fixed order: nearest deadline first. Without an explicit order the API sorts desc,
    // which listed the furthest deadline first (both old feeds did).
    url += '&sortOrder=asc'
  } else {
    // No sortBy for "newest", so a search keeps its relevance order (daatan#1878).
    if (view.sortBy !== 'newest') url += `&sortBy=${view.sortBy}`
    url += `&sortOrder=${view.sortOrder}`
  }
  return url
}

/** True when server-side search params name any non-default feed view. */
export function hasFeedViewParams(params: FeedSearchParams): boolean {
  return FEED_VIEW_PARAMS.some((p) => {
    const v = params[p]
    return Array.isArray(v) ? v.length > 0 : !!v
  })
}
