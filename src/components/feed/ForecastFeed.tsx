'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Home, TrendingUp, Plus, Filter, ArrowDownUp, ArrowUpRight, Search, X } from 'lucide-react'
import { useSession } from 'next-auth/react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/Button'
import ForecastCard, { Prediction } from '@/components/forecasts/ForecastCard'
import { ForecastCardSkeleton } from '@/components/forecasts/ForecastCardSkeleton'
import EmptyState from '@/components/ui/EmptyState'
import { useCapabilities } from '@/components/CapabilitiesProvider'
import { createClientLogger } from '@/lib/client-logger'
import { TopicFilter } from '@/components/feed/TopicFilter'
import { useRememberedTopics } from '@/components/feed/useRememberedTopics'
import {
  FEED_FETCH_SIZE,
  defaultSortOrder,
  feedApiUrl,
  feedHref,
  isDefaultFeedView,
  parseFeedView,
  type FeedSort,
  type FeedStatus,
  type FeedView,
} from '@/lib/feed-view'
import { rememberFeedUrl } from '@/lib/last-feed-url'
import type { TopicCounts } from '@/lib/topics'

const log = createClientLogger('ForecastFeed')

/** A view's identity without its path or topics: equal keys select the same forecasts. */
const viewKey = (view: FeedView) => feedHref('', view, [])

interface ForecastFeedProps {
  /** The server-rendered default view (open, newest first, no search, no topics). */
  initialPredictions?: Prediction[]
  /** How many forecasts the default view has in all, of which `initialPredictions` is the first part. */
  initialTotal?: number
  /** Open forecasts per topic slug, for ordering the topic chips (daatan#2330). */
  topicCounts?: TopicCounts
  /** Server-rendered prev/next links for the SSR page (daatan#2027); they describe the default view only. */
  pagination?: React.ReactNode
}

/**
 * The forecast feed, one component for every URL that shows it: /, /he|ru|eo, /forecasts and
 * /he|ru|eo/forecasts (daatan#2414). The view lives in the URL of whichever path it is shown at.
 */
export function ForecastFeed({ initialPredictions, initialTotal = 0, topicCounts = {}, pagination }: ForecastFeedProps) {
  const t = useTranslations('feed')
  const tf = useTranslations('forecastsFeed')
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const { data: session } = useSession()
  const { selfHosted } = useCapabilities()
  // "Needs Review" is the bot-forecast approval queue; bots (and the
  // PENDING_APPROVAL status) don't exist on self-host, so hide the filter there.
  const isAdminOrApprover = session?.user?.role === 'ADMIN' || session?.user?.role === 'APPROVER'

  const urlView = parseFeedView((key) => searchParams.get(key))
  const urlKey = viewKey(urlView)
  const urlTags = searchParams.get('tags')?.split(',').filter(Boolean) ?? null

  const currentUrl = feedHref(pathname, urlView, urlTags ?? [])
  useEffect(() => rememberFeedUrl(currentUrl), [currentUrl])

  const [view, setView] = useState<FeedView>(urlView)
  const [searchInput, setSearchInput] = useState(urlView.q)
  // A URL change from outside the feed (sidebar search, the logo or a nav link while filtered)
  // resets the view. Adjusted during render, React's "derive from a changed prop" pattern.
  const [syncedUrlKey, setSyncedUrlKey] = useState(urlKey)
  if (urlKey !== syncedUrlKey) {
    setSyncedUrlKey(urlKey)
    if (urlKey !== viewKey(view)) setView(urlView)
    if (urlView.q !== view.q) setSearchInput(urlView.q)
  }
  const [selectedTags, chooseTopics] = useRememberedTopics(urlTags)

  // The server renders the default view only; a filtered URL starts from skeletons, not from
  // cards (and page links) that don't match its pills.
  const [ssrCoversUrl] = useState(() => !!initialPredictions?.length && isDefaultFeedView(urlView) && !urlTags?.length)
  const [predictions, setPredictions] = useState<Prediction[]>(ssrCoversUrl && initialPredictions ? initialPredictions : [])
  const [isLoading, setIsLoading] = useState(!ssrCoversUrl)
  const [fetchError, setFetchError] = useState<string | null>(null)
  // The SSR page links stop describing the list once the client has fetched its own.
  const [showingSsrPage, setShowingSsrPage] = useState(ssrCoversUrl)
  const skipFirstFetch = useRef(ssrCoversUrl)
  const [total, setTotal] = useState(ssrCoversUrl ? initialTotal : 0)
  const [exhausted, setExhausted] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [loadMoreError, setLoadMoreError] = useState(false)
  // Bumped on every view change, so a "Show more" answer for the previous view is dropped.
  const viewSeq = useRef(0)

  useEffect(() => {
    if (skipFirstFetch.current) {
      skipFirstFetch.current = false
      return
    }
    let cancelled = false
    viewSeq.current += 1

    const fetchFeed = async () => {
      setIsLoading(true)
      setShowingSsrPage(false)
      setFetchError(null)
      setTotal(0)
      setExhausted(false)
      setIsLoadingMore(false)
      setLoadMoreError(false)
      try {
        const response = await fetch(feedApiUrl(view, selectedTags), { credentials: 'include', cache: 'no-store' })
        if (cancelled) return
        if (response.ok) {
          const data = await response.json()
          if (cancelled) return
          setPredictions(data.predictions || [])
          setTotal(data.pagination?.total ?? 0)
        } else {
          const errData = await response.json().catch(() => ({}))
          if (cancelled) return
          const baseMsg = errData?.error || `Failed to load forecasts (${response.status})`
          const detailMsg = errData?.details?.[0]?.message
          setFetchError(detailMsg ? `${baseMsg}: ${detailMsg}` : baseMsg)
          setPredictions([])
        }
      } catch (error) {
        if (cancelled) return
        log.error({ err: error }, 'Error fetching feed')
        setFetchError(error instanceof Error ? error.message : 'Failed to load forecasts')
        setPredictions([])
      }
      if (!cancelled) setIsLoading(false)
    }

    fetchFeed()
    return () => {
      cancelled = true
    }
  }, [view, selectedTags])

  const loadMore = async () => {
    const seq = viewSeq.current
    setIsLoadingMore(true)
    setLoadMoreError(false)
    try {
      // The page that holds the first forecast not shown yet. It may overlap what is shown (the
      // server renders 20, and a card can leave the list), so known ids are dropped.
      const page = Math.floor(predictions.length / FEED_FETCH_SIZE) + 1
      const response = await fetch(feedApiUrl(view, selectedTags, page), { credentials: 'include', cache: 'no-store' })
      if (!response.ok) throw new Error(`Failed to load more forecasts (${response.status})`)
      const data = await response.json()
      if (seq !== viewSeq.current) return
      const rows: Prediction[] = data.predictions || []
      const known = new Set(predictions.map((p) => p.id))
      const added = rows.filter((p) => !known.has(p.id))
      setPredictions((prev) => {
        const shown = new Set(prev.map((p) => p.id))
        return [...prev, ...added.filter((p) => !shown.has(p.id))]
      })
      setTotal(data.pagination?.total ?? 0)
      setExhausted(rows.length < FEED_FETCH_SIZE || added.length === 0)
    } catch (error) {
      if (seq !== viewSeq.current) return
      log.error({ err: error }, 'Error loading more forecasts')
      setLoadMoreError(true)
    }
    setIsLoadingMore(false)
  }

  const removeCard = (id: string) => {
    setPredictions((prev) => prev.filter((p) => p.id !== id))
    setTotal((prev) => Math.max(0, prev - 1))
  }

  const applyView = (next: FeedView) => {
    if (viewKey(next) === viewKey(view)) return
    setView(next)
    router.replace(feedHref(pathname, next, selectedTags), { scroll: false })
  }

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault()
    applyView({ ...view, q: searchInput.trim() })
  }

  const clearSearch = () => {
    setSearchInput('')
    applyView({ ...view, q: '' })
  }

  const handleTopics = (tags: string[]) => {
    chooseTopics(tags)
    router.replace(feedHref(pathname, view, tags), { scroll: false })
  }

  const statusPills: { status: FeedStatus; label: string; hint: string }[] = [
    { status: 'ACTIVE', label: t('filters.open'), hint: t('filterHints.open') },
    { status: 'CLOSING_SOON', label: t('filters.closingSoon'), hint: t('filterHints.closingSoon') },
    { status: 'PENDING', label: t('filters.awaitingResolution'), hint: t('filterHints.awaitingResolution') },
    { status: 'RESOLVED', label: t('filters.resolved'), hint: t('filterHints.resolved') },
    { status: 'ALL', label: t('filters.all'), hint: t('filterHints.all') },
  ]

  const pillClass = (status: FeedStatus) => {
    const selected = view.status === status
    if (selected) return 'bg-blue-600 text-white shadow-xs'
    return status === 'ACTIVE'
      ? 'bg-cobalt/10 text-cobalt-light border border-cobalt/30 hover:bg-blue-100'
      : 'bg-navy-700 text-text-secondary hover:bg-navy-600'
  }

  const sortOptions: { value: FeedSort; label: string }[] = [
    { value: 'newest', label: t('sort.newest') },
    { value: 'deadline', label: t('sort.byDeadline') },
    { value: 'cu', label: t('sort.mostStaked') },
    { value: 'updated', label: t('sort.updated') },
  ]

  const statusLabel: Record<FeedStatus, string> = {
    ACTIVE: tf('labelOpen'),
    CLOSING_SOON: tf('labelClosingSoon'),
    PENDING: tf('labelPending'),
    RESOLVED: tf('labelResolved'),
    ALL: tf('labelAll'),
  }

  const showsPageLinks = showingSsrPage && !!pagination
  const canLoadMore = !showsPageLinks && !exhausted && predictions.length < total

  const sortOrderLabel = view.sortOrder === 'asc' ? t('sortOrder.asc') : t('sortOrder.desc')

  return (
    <div className="p-4 sm:p-6 lg:p-8">
      {/* Sticky so "New Forecast" stays in place while scrolling. Negative margins break out of
          the page padding so the bar spans full width; px-* re-aligns its content with the cards
          below. top-16 clears the mobile header. */}
      <div className="sticky top-16 lg:top-0 z-30 -mx-4 sm:-mx-6 lg:-mx-8 px-4 sm:px-6 lg:px-8 py-3 sm:py-4 bg-navy-900/90 backdrop-blur-xs border-b border-navy-700 flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-cobalt/10 rounded-lg">
            <Home className="w-6 h-6 sm:w-8 sm:h-8 text-blue-600" />
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight">{t('title')}</h1>
        </div>
        <Button href="/create" size="lg" leftIcon={<Plus className="w-5 h-5" />}>
          {t('newForecast')}
        </Button>
      </div>

      <div className="mb-6 space-y-3">
        <form onSubmit={handleSearch} className="flex items-center gap-2">
          <div className="relative flex-1 max-w-sm">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={tf('searchPlaceholder')}
              aria-label={tf('searchPlaceholder')}
              className="w-full bg-navy-700 text-white text-sm pl-9 pr-8 py-2 rounded-lg border border-navy-600 outline-hidden focus:border-blue-500 placeholder-gray-500"
            />
            {searchInput && (
              <button type="button" onClick={clearSearch} aria-label={tf('clearSearch')} className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          <button type="submit" className="px-4 py-2 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700 transition-colors">
            {tf('search')}
          </button>
        </form>

        {/* Status filters, then sort. The row wraps, so sort never ends up off-screen. */}
        <div className="flex flex-wrap items-center gap-2">
          <Filter className="w-4 h-4 text-gray-400 shrink-0" />
          {statusPills.map(({ status, label, hint }) => (
            <button
              key={status}
              onClick={() => applyView({ ...view, status })}
              title={hint}
              aria-pressed={view.status === status}
              className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-all ${pillClass(status)}`}
            >
              {label}
            </button>
          ))}

          {/* A link, not a filter: drafts awaiting approval are private, so the public feed can never
              list them (daatan#2610). The admin queue shows them all, with a count. */}
          {isAdminOrApprover && !selfHosted && (
            <Link
              href="/admin/approvals"
              title={t('filterHints.needsReview')}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-sm font-medium transition-all bg-purple-900/20 text-purple-300 hover:bg-purple-900/40 border border-purple-700/50"
            >
              {t('filters.needsReview')}
              <ArrowUpRight className="w-3.5 h-3.5" aria-hidden />
            </Link>
          )}

          {/* Sort — hidden for Closing Soon (has its own implicit ordering) */}
          {view.status !== 'CLOSING_SOON' && (
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-px h-5 bg-navy-600 mx-1 shrink-0" />
              <button
                onClick={() => applyView({ ...view, sortOrder: view.sortOrder === 'asc' ? 'desc' : 'asc' })}
                className="p-1.5 rounded-lg bg-navy-700 hover:bg-navy-600 text-gray-400 hover:text-white transition-all group relative"
                title={sortOrderLabel}
                aria-label={sortOrderLabel}
              >
                <ArrowDownUp className={`w-4 h-4 transition-transform duration-300 ${view.sortOrder === 'asc' ? 'rotate-180' : ''}`} />
                <span className="absolute -top-8 left-1/2 -translate-x-1/2 px-2 py-1 bg-gray-800 text-white text-[10px] rounded-sm opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap pointer-events-none">
                  {sortOrderLabel}
                </span>
              </button>
              {sortOptions.map(({ value, label }) => (
                <button
                  key={value}
                  onClick={() => applyView({ ...view, sortBy: value, sortOrder: defaultSortOrder(value) })}
                  title={t(`sortHints.${value}`)}
                  aria-pressed={view.sortBy === value}
                  className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-all ${view.sortBy === value
                    ? 'bg-gray-800 text-white shadow-xs'
                    : 'bg-navy-700 text-gray-400 hover:bg-navy-600'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        <TopicFilter selected={selectedTags} counts={topicCounts} onChange={handleTopics} />
      </div>

      {fetchError && (
        <div className="mb-6 bg-red-900/20 border border-red-800/40 text-red-400 px-4 py-3 rounded-lg text-sm">
          <strong>{tf('errorLoading')}</strong> {fetchError}
        </div>
      )}
      {isLoading ? (
        <div className="space-y-4">
          {[...Array(5)].map((_, i) => <ForecastCardSkeleton key={i} />)}
        </div>
      ) : predictions.length === 0 ? (
        view.q ? (
          <EmptyState
            variant="card"
            icon={<Search className="w-10 h-10 text-blue-500" />}
            iconBgClass="bg-cobalt/10"
            title={tf('noResults', { query: view.q })}
            description={tf('noResultsHint')}
            action={{ label: tf('clearSearch'), href: feedHref(pathname, { ...view, q: '' }, selectedTags) }}
          />
        ) : (
          <EmptyState
            variant="card"
            icon={<TrendingUp className="w-10 h-10 text-blue-500" />}
            iconBgClass="bg-cobalt/10"
            title={t(`empty_${view.status}`)}
            description={t(`emptyDesc_${view.status}`)}
            action={{ label: t('createFirst'), href: '/create', icon: <Plus className="w-4 h-4" /> }}
          />
        )
      ) : (
        <div className="space-y-4">
          <div className="flex items-center justify-between px-2">
            <h2 className="text-sm font-semibold text-text-secondary flex items-center gap-2">
              {statusLabel[view.status]}
              {view.q && (
                <span className="flex items-center gap-1 px-2 py-0.5 bg-blue-600/20 border border-blue-500/30 text-blue-400 rounded-full text-xs font-medium">
                  <Search className="w-3 h-3" />
                  {view.q}
                  <button onClick={clearSearch} aria-label={tf('clearSearch')} className="hover:text-white ml-0.5">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}
            </h2>
            <span className="text-sm text-gray-500">{tf('resultsCount', { count: Math.max(total, predictions.length) })}</span>
          </div>
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
            {predictions.map((prediction) => (
              <ForecastCard
                key={prediction.id}
                prediction={prediction}
                showModerationControls={true}
                onMutated={removeCard}
              />
            ))}
          </div>
          {showsPageLinks && pagination}
          {canLoadMore && (
            <div className="flex flex-col items-center gap-2 pt-2">
              {loadMoreError && <p role="alert" className="text-sm text-red-400">{tf('showMoreError')}</p>}
              <Button variant="outline" onClick={loadMore} loading={isLoadingMore} disabled={isLoadingMore}>
                {tf('showMore', { count: total - predictions.length })}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
