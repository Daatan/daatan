import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { vi, describe, it, expect, beforeEach } from 'vitest'
import { useSession } from 'next-auth/react'
import messages from '../../../../messages/en.json'

// daatan#2414: one feed on every feed URL — the same status pills, sort and search on / and
// /forecasts, with the view kept in the URL of whichever path shows it.

let pathname = '/'
let params: Record<string, string> = {}
const replace = vi.fn()
vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push: vi.fn(), replace, prefetch: vi.fn() }),
  useSearchParams: () => ({ get: (k: string) => params[k] ?? null }),
}))
vi.mock('@/components/forecasts/ForecastCard', () => ({ default: () => <div data-testid="prediction-card" /> }))

import { ForecastFeed } from '../ForecastFeed'
import { lastFeedUrl } from '@/lib/last-feed-url'
import type { Prediction } from '@/components/forecasts/ForecastCard'

const mockFetch = vi.fn()
global.fetch = mockFetch
const feedCalls = () => mockFetch.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/forecasts'))

const ssr = [{ id: 'p1' }] as unknown as Prediction[]
const feed = (props: Partial<Parameters<typeof ForecastFeed>[0]> = {}) => (
  <NextIntlClientProvider locale="en" messages={messages}>
    <ForecastFeed initialPredictions={ssr} pagination={<nav data-testid="pagination" />} {...props} />
  </NextIntlClientProvider>
)

beforeEach(() => {
  vi.clearAllMocks()
  mockFetch.mockReset()
  mockFetch.mockResolvedValue({ ok: true, json: async () => ({ predictions: [{ id: 'f1' }] }) })
  localStorage.clear()
  pathname = '/'
  params = {}
  vi.mocked(useSession).mockReturnValue({ data: null, status: 'unauthenticated' } as never)
})

const pill = (name: string) => screen.getByRole('button', { name })

describe('ForecastFeed view (daatan#2414)', () => {
  it.each(['/', '/he', '/forecasts', '/he/forecasts'])('shows sort and search on %s and keeps that path in the URL', async (path) => {
    pathname = path
    render(feed())
    expect(pill(messages.feed.sort.byDeadline)).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: messages.forecastsFeed.searchPlaceholder })).toBeInTheDocument()

    fireEvent.click(pill(messages.feed.filters.resolved))
    expect(replace).toHaveBeenLastCalledWith(`${path}?status=RESOLVED`, { scroll: false })
    await waitFor(() => expect(feedCalls()).toEqual(['/api/forecasts?limit=50&resolvedOnly=true&sortOrder=desc']))

    fireEvent.click(pill(messages.feed.filters.open))
    expect(replace).toHaveBeenLastCalledWith(path, { scroll: false })
  })

  it('remembers the URL it is shown at, filters included, for the back button (daatan#2778)', () => {
    params = { status: 'PENDING', tags: 'Politics', q: 'iran' }
    const { unmount } = render(feed())
    expect(lastFeedUrl()).toBe('/?status=PENDING&tags=Politics&q=iran')
    unmount()
    pathname = '/he/forecasts'
    params = {}
    render(feed())
    expect(lastFeedUrl()).toBe('/he/forecasts')
  })

  it('sorting fetches in that order and writes it to the URL', async () => {
    pathname = '/forecasts'
    render(feed())
    fireEvent.click(pill(messages.feed.sort.byDeadline))
    expect(replace).toHaveBeenLastCalledWith('/forecasts?sortBy=deadline', { scroll: false })
    await waitFor(() => expect(feedCalls().at(-1)).toBe('/api/forecasts?limit=50&status=ACTIVE&sortBy=deadline&sortOrder=asc'))

    fireEvent.click(screen.getByRole('button', { name: messages.feed.sortOrder.asc }))
    expect(replace).toHaveBeenLastCalledWith('/forecasts?sortBy=deadline&sortOrder=desc', { scroll: false })
  })

  it('hides sort for Closing Soon', () => {
    render(feed())
    fireEvent.click(pill(messages.feed.filters.closingSoon))
    expect(screen.queryByRole('button', { name: messages.feed.sort.byDeadline })).not.toBeInTheDocument()
  })

  it('shows the SSR page with its page links and no fetch for the default view', async () => {
    pathname = '/forecasts'
    render(feed())
    expect(screen.getByTestId('pagination')).toBeInTheDocument()
    await new Promise((r) => setTimeout(r, 0))
    expect(feedCalls()).toHaveLength(0)
  })

  it('a filtered URL starts from skeletons, not the SSR page, and fetches its own view', async () => {
    pathname = '/forecasts'
    params = { status: 'RESOLVED', sortBy: 'cu' }
    render(feed())
    expect(screen.getAllByTestId('forecast-skeleton').length).toBeGreaterThan(0)
    expect(screen.queryByTestId('pagination')).not.toBeInTheDocument()
    expect(pill(messages.feed.filters.resolved)).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(feedCalls()).toEqual(['/api/forecasts?limit=50&resolvedOnly=true&sortBy=cu&sortOrder=desc']))
    expect(screen.queryByTestId('pagination')).not.toBeInTheDocument()
  })

  it('a URL change from outside the feed resets the view', async () => {
    pathname = '/forecasts'
    params = { status: 'RESOLVED', q: 'iran' }
    const { rerender } = render(feed())
    await waitFor(() => expect(feedCalls()).toHaveLength(1))

    params = {}
    rerender(feed())
    expect(pill(messages.feed.filters.open)).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('textbox', { name: messages.forecastsFeed.searchPlaceholder })).toHaveValue('')
    await waitFor(() => expect(feedCalls().at(-1)).toBe('/api/forecasts?limit=50&status=ACTIVE&sortOrder=desc'))
  })

  it('searching keeps the current filter and path', async () => {
    pathname = '/'
    params = { status: 'PENDING' }
    render(feed())
    fireEvent.change(screen.getByRole('textbox', { name: messages.forecastsFeed.searchPlaceholder }), { target: { value: ' gaza ' } })
    fireEvent.click(screen.getByRole('button', { name: messages.forecastsFeed.search }))
    expect(replace).toHaveBeenLastCalledWith('/?status=PENDING&q=gaza', { scroll: false })
    await waitFor(() => expect(feedCalls().at(-1)).toBe('/api/forecasts?limit=50&status=PENDING&q=gaza&sortOrder=desc'))
  })

  it('offers Needs Review to admins only', () => {
    const { unmount } = render(feed())
    expect(screen.queryByRole('link', { name: messages.feed.filters.needsReview })).not.toBeInTheDocument()
    unmount()

    vi.mocked(useSession).mockReturnValue({ data: { user: { id: 'a', role: 'ADMIN' } }, status: 'authenticated' } as never)
    render(feed())
    // A link to the admin queue, not a filter: pending drafts are private (daatan#2610).
    expect(screen.getByRole('link', { name: messages.feed.filters.needsReview })).toHaveAttribute('href', '/admin/approvals')
    expect(screen.queryByRole('button', { name: messages.feed.filters.needsReview })).not.toBeInTheDocument()
  })

  describe('Show more', () => {
    const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ id: `f${from + i}` }))
    const reply = (predictions: { id: string }[], total: number) => ({ ok: true, json: async () => ({ predictions, pagination: { total } }) })
    const more = (left: number) => screen.findByRole('button', { name: `Show more (${left} left)` })
    const cards = () => screen.getAllByTestId('prediction-card')

    it('adds the next page until everything is shown', async () => {
      params = { status: 'CLOSING_SOON' }
      mockFetch.mockResolvedValueOnce(reply(rows(0, 50), 77)).mockResolvedValueOnce(reply(rows(50, 77), 77))
      render(feed())
      fireEvent.click(await more(27))
      await waitFor(() => expect(cards()).toHaveLength(77))
      expect(feedCalls().at(-1)).toBe('/api/forecasts?limit=50&page=2&status=ACTIVE&closingSoon=true&sortOrder=asc')
      expect(screen.queryByRole('button', { name: /Show more/ })).not.toBeInTheDocument()
      expect(screen.getByText('77 results')).toBeInTheDocument()
    })

    it('continues the server-rendered home list without repeating its cards', async () => {
      mockFetch.mockResolvedValueOnce(reply(rows(0, 50), 60))
      render(feed({ initialPredictions: rows(0, 20) as unknown as Prediction[], initialTotal: 60, pagination: undefined }))
      fireEvent.click(await more(40))
      await waitFor(() => expect(cards()).toHaveLength(50))
      expect(feedCalls()).toEqual(['/api/forecasts?limit=50&status=ACTIVE&sortOrder=desc'])
      expect(await more(10)).toBeInTheDocument()
    })

    it('leaves the server-rendered page links alone', () => {
      render(feed({ initialTotal: 60 }))
      expect(screen.getByTestId('pagination')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Show more/ })).not.toBeInTheDocument()
    })

    it('keeps the list and offers a retry when loading more fails', async () => {
      params = { status: 'ALL' }
      mockFetch.mockResolvedValueOnce(reply(rows(0, 50), 60)).mockResolvedValueOnce({ ok: false, status: 500 })
      render(feed())
      fireEvent.click(await more(10))
      expect(await screen.findByRole('alert')).toHaveTextContent(messages.forecastsFeed.showMoreError)
      expect(cards()).toHaveLength(50)
      expect(await more(10)).toBeEnabled()
    })

    it('drops an answer that arrives after the filter changed', async () => {
      params = { status: 'ALL' }
      let answer: (v: unknown) => void = () => {}
      mockFetch.mockResolvedValueOnce(reply(rows(0, 50), 60)).mockReturnValueOnce(new Promise((r) => { answer = r }))
      render(feed())
      fireEvent.click(await more(10))
      mockFetch.mockResolvedValueOnce(reply(rows(100, 103), 3))
      fireEvent.click(pill(messages.feed.filters.resolved))
      await waitFor(() => expect(cards()).toHaveLength(3))
      answer(reply(rows(50, 60), 60))
      await new Promise((r) => setTimeout(r, 0))
      expect(cards()).toHaveLength(3)
    })
  })
})
