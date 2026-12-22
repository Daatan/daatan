import { render, screen, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useSession } from 'next-auth/react'
import { NextIntlClientProvider } from 'next-intl'
import ForecastDetailClient from '../ForecastDetailClient'
import type { Snapshot } from '@/components/forecasts/ContextTimeline'
import enMessages from '../../../../../messages/en.json'

vi.mock('next-auth/react', () => ({ useSession: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useParams: () => ({ id: 'pred-1' }),
}))
vi.mock('@/components/forecasts/Speedometer', () => ({ default: () => null }))
vi.mock('@/components/comments/CommentThread', () => ({ default: () => null }))
vi.mock('@/components/forecasts/ConfidenceSlider', () => ({ default: () => null }))
// Keep the module's real exports (types, helpers); only the component itself is stubbed out.
vi.mock('@/components/forecasts/ContextTimeline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/forecasts/ContextTimeline')>()),
  default: ({ pageProbability }: { pageProbability?: number | null }) => <div data-testid="card-page-probability">{pageProbability}</div>,
}))
vi.mock('../ModeratorResolutionSection', () => ({ ModeratorResolutionSection: () => null }))
vi.mock('../_forecast/SimilarForecasts', () => ({ SimilarForecasts: () => null }))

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
  confidence: 97,
  settled: false,
  ...overrides,
})

// A latest snapshot whose Oracul payload is (or isn't) a settlement pin. The
// second settling source has no sourceName, so its display name must fall back
// to the URL host (sans www).
const makeSnapshots = (settled: boolean, extra: Partial<Snapshot> = {}): Snapshot[] => [
  {
    id: 's1',
    summary: 'Latest context',
    sources: [],
    createdAt: '2026-08-01T00:00:00.000Z',
    externalProbability: 97,
    oracleSnapshot: {
      mean: 97,
      std: 3,
      ciLow: 91,
      ciHigh: 100,
      articlesUsed: 12,
      settled,
      sources: [
        { sourceId: 'a', sourceName: 'RFE/RL', url: 'https://rferl.org/x', stance: 0.9, certainty: 0.9, credibilityWeight: 1, claims: [], settled: true },
        { sourceId: 'b', sourceName: '', url: 'https://www.pravda.com.ua/y', stance: 0.8, certainty: 0.8, credibilityWeight: 1, claims: [], settled: true },
        { sourceId: 'c', sourceName: 'Reuters', url: 'https://reuters.com/z', stance: 0.1, certainty: 0.5, credibilityWeight: 1, claims: [], settled: false },
      ],
    },
    ...extra,
  },
]

const wrap = (ui: React.ReactElement) => (
  <NextIntlClientProvider locale="en" messages={enMessages}>{ui}</NextIntlClientProvider>
)

const globalFetch = global.fetch
afterEach(() => { global.fetch = globalFetch })

describe('ForecastDetailClient — Oracul settlement-pin indicator (#1250, narrowed by #1718)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: 'u1' } }, status: 'authenticated',
    } as never)
    const prediction = makePrediction()
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => prediction })
  })

  it('daatan#1718: hides the pin notice while the forecast is still ACTIVE and open to commitments, even though it is pinned', async () => {
    await act(async () => {
      render(wrap(
        <ForecastDetailClient
          // Default makePrediction(): status ACTIVE, resolveByDatetime far in the
          // future — still open to new commitments. Naming the settling sources
          // here is exactly the free-points exploit tell #1718 closes.
          initialData={makePrediction() as never}
          initialContextSnapshots={makeSnapshots(true)}
        />,
      ))
    })
    expect(screen.queryByTestId('settled-pin-notice')).not.toBeInTheDocument()
  })

  it('renders the pin notice and names the settling sources once commitments are locked (deadline passed) — #1250 behavior restored', async () => {
    // The component always re-fetches /api/forecasts/:id on mount and replaces
    // `initialData` with the response (SSR-seed-then-refresh pattern) — the mock
    // must reflect the same closed state as initialData, or the effect's
    // overwrite silently reverts the scenario back to the beforeEach default.
    const closed = makePrediction({ resolveByDatetime: '2020-01-01T00:00:00.000Z' })
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => closed })
    await act(async () => {
      render(wrap(
        <ForecastDetailClient
          initialData={closed as never}
          initialContextSnapshots={makeSnapshots(true)}
        />,
      ))
    })

    const notice = screen.getByTestId('settled-pin-notice')
    expect(notice).toHaveTextContent(enMessages.forecast.settledPinNotice)
    // Only the settled: true sources are named; the sans-name one falls back to its host.
    expect(notice).toHaveTextContent('RFE/RL')
    expect(notice).toHaveTextContent('pravda.com.ua')
    expect(notice).not.toHaveTextContent('Reuters')
    // Each settling source links to its /sources page by host (#2298).
    expect(screen.getByRole('link', { name: 'RFE/RL' })).toHaveAttribute('href', '/sources/rferl.org')
    expect(screen.getByRole('link', { name: 'pravda.com.ua' })).toHaveAttribute('href', '/sources/pravda.com.ua')
  })

  it('renders the pin notice once the forecast has moved off ACTIVE (e.g. resolved) even with a future resolveByDatetime — #1250 behavior restored', async () => {
    const resolved = makePrediction({ status: 'RESOLVED_CORRECT' })
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => resolved })
    await act(async () => {
      render(wrap(
        <ForecastDetailClient
          initialData={resolved as never}
          initialContextSnapshots={makeSnapshots(true)}
        />,
      ))
    })
    const notice = screen.getByTestId('settled-pin-notice')
    expect(notice).toHaveTextContent(enMessages.forecast.settledPinNotice)
  })

  it('renders the pin notice on a write that kept the pin, though that pool is unpinned (daatan#2558)', async () => {
    const closed = makePrediction({ resolveByDatetime: '2020-01-01T00:00:00.000Z', confidence: 3, settled: true })
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => closed })
    await act(async () => {
      render(wrap(
        <ForecastDetailClient
          initialData={closed as never}
          initialContextSnapshots={makeSnapshots(false, { externalProbability: 12, publishedProbability: 3, meta: { latchHold: { pool: 12, pin: 3 } } })}
        />,
      ))
    })

    expect(screen.getByTestId('settled-pin-notice')).toHaveTextContent(enMessages.forecast.settledPinNotice)
  })

  it('tells the context card the number the gauge shows (daatan#2646)', async () => {
    const glided = makePrediction({ confidence: 8 })
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => glided })
    await act(async () => {
      render(wrap(
        <ForecastDetailClient
          initialData={glided as never}
          initialContextSnapshots={makeSnapshots(false, { externalProbability: 34 })}
        />,
      ))
    })
    expect(screen.getByTestId('card-page-probability')).toHaveTextContent('8')
  })

  it('renders no notice when the latest snapshot is not settled', async () => {
    await act(async () => {
      render(wrap(
        <ForecastDetailClient
          initialData={makePrediction() as never}
          initialContextSnapshots={makeSnapshots(false)}
        />,
      ))
    })
    expect(screen.queryByTestId('settled-pin-notice')).not.toBeInTheDocument()
  })

  it('renders no notice without snapshots at all', async () => {
    await act(async () => {
      render(wrap(<ForecastDetailClient initialData={makePrediction() as never} />))
    })
    expect(screen.queryByTestId('settled-pin-notice')).not.toBeInTheDocument()
  })

  it('abstention wins: no pin notice when the latest run had insufficient data', async () => {
    await act(async () => {
      render(wrap(
        <ForecastDetailClient
          initialData={makePrediction({ confidence: null }) as never}
          initialContextSnapshots={makeSnapshots(true, { insufficientData: true, externalProbability: null })}
        />,
      ))
    })
    expect(screen.queryByTestId('settled-pin-notice')).not.toBeInTheDocument()
  })
})
