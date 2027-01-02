import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useSession } from 'next-auth/react'
import { NextIntlClientProvider } from 'next-intl'
import ForecastDetailClient from '../ForecastDetailClient'
import { rememberFeedUrl } from '@/lib/last-feed-url'
import enMessages from '../../../../../messages/en.json'

const push = vi.fn()
vi.mock('next-auth/react', () => ({ useSession: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push }),
  useParams: () => ({ id: 'pred-1' }),
}))
vi.mock('@/components/forecasts/Speedometer', () => ({ default: () => null }))
vi.mock('@/components/comments/CommentThread', () => ({ default: () => null }))
vi.mock('@/components/forecasts/ContextTimeline', () => ({ default: () => null }))
vi.mock('@/components/forecasts/ConfidenceSlider', () => ({ default: () => null }))
vi.mock('../_forecast/SimilarForecasts', () => ({ SimilarForecasts: () => null }))
vi.mock('../ModeratorResolutionSection', () => ({
  ModeratorResolutionSection: ({ predictionStatus, onResolved }: { predictionStatus: string; onResolved?: () => void }) => (
    <button data-testid="resolve" onClick={() => onResolved?.()}>status:{predictionStatus}</button>
  ),
}))

const makePrediction = (overrides: Record<string, unknown> = {}) => ({
  id: 'pred-1',
  claimText: 'Test claim',
  detailsText: '',
  outcomeType: 'BINARY',
  status: 'ACTIVE',
  resolveByDatetime: '2030-01-01T00:00:00.000Z',
  author: { id: 'u1', name: 'User', username: 'user', image: null, rs: 100, role: 'USER' },
  options: [],
  commitments: [],
  totalCuCommitted: 0,
  isPublic: true,
  shareToken: 'token',
  settled: false,
  ...overrides,
})

const wrap = (ui: React.ReactElement) => (
  <NextIntlClientProvider locale="en" messages={enMessages}>{ui}</NextIntlClientProvider>
)

const globalFetch = global.fetch
afterEach(() => { global.fetch = globalFetch })

// daatan#2530: the forecast lives in client state, so router.refresh() alone left the
// page showing the pre-resolution forecast under "Page will refresh shortly."
describe('ForecastDetailClient — after a resolver resolves the forecast', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: 'u1', role: 'RESOLVER' } }, status: 'authenticated',
    } as never)
  })

  it('refetches the forecast and shows the resolved status', async () => {
    let serverStatus = 'ACTIVE'
    global.fetch = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url) === '/api/forecasts/pred-1') {
        return { ok: true, status: 200, json: async () => makePrediction({ status: serverStatus }) }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }) as never

    render(wrap(<ForecastDetailClient initialData={makePrediction() as never} />))
    expect(screen.getByTestId('resolve')).toHaveTextContent('status:ACTIVE')

    serverStatus = 'RESOLVED_WRONG'
    fireEvent.click(screen.getByTestId('resolve'))

    await waitFor(() => expect(screen.getByTestId('resolve')).toHaveTextContent('status:RESOLVED_WRONG'))
  })

  it('goes back to the feed as it was filtered, or to the plain feed after a direct link (daatan#2778)', () => {
    render(wrap(<ForecastDetailClient initialData={makePrediction() as never} />))
    const back = screen.getByRole('button', { name: enMessages.forecast.backToFeed })

    sessionStorage.clear()
    fireEvent.click(back)
    expect(push).toHaveBeenLastCalledWith('/')

    rememberFeedUrl('/?status=PENDING')
    fireEvent.click(screen.getByTestId('resolve'))
    fireEvent.click(back)
    expect(push).toHaveBeenLastCalledWith('/?status=PENDING')
  })

  it('keeps the page when the refetch fails', async () => {
    global.fetch = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })) as never

    render(wrap(<ForecastDetailClient initialData={makePrediction() as never} />))
    fireEvent.click(screen.getByTestId('resolve'))

    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('resolve')).toHaveTextContent('status:ACTIVE')
  })
})
