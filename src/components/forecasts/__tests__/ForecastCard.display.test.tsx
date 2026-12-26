import { render, screen } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useSession } from 'next-auth/react'
import { NextIntlClientProvider } from 'next-intl'
import ForecastCard, { Prediction } from '../ForecastCard'
import messages from '../../../../messages/en.json'
import heMessages from '../../../../messages/he.json'
import ruMessages from '../../../../messages/ru.json'

const renderWithIntl = (ui: React.ReactElement) =>
  render(<NextIntlClientProvider locale="en" messages={messages}>{ui}</NextIntlClientProvider>)

vi.mock('next-auth/react', () => ({
  useSession: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}))

const basePrediction: Prediction = {
  id: 'pred-1',
  claimText: 'Test prediction',
  outcomeType: 'BINARY',
  status: 'ACTIVE',
  resolveByDatetime: new Date().toISOString(),
  author: {
    id: 'user-1',
    name: 'Author',
    username: 'author',
    image: null,
    rs: 100,
    role: 'USER',
  },
  newsAnchor: null,
  tags: [],
  _count: { commitments: 0 },
  totalCuCommitted: 0,
  userHasCommitted: false,
}

describe('ForecastCard voter pill', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(useSession).mockReturnValue({ data: null, status: 'unauthenticated' } as any)
  })

  it('renders voter count when commitments > 0', () => {
    const prediction = { ...basePrediction, _count: { commitments: 5 }, totalCuCommitted: 250 }
    renderWithIntl(<ForecastCard prediction={prediction} />)

    // Voters tooltip embeds the count + CU; the pill itself shows the number
    // but "5" may also appear elsewhere (dates, RS), so we assert on the title.
    const pill = screen.getByTitle(/5 voters ·.*CU/i)
    expect(pill).toBeInTheDocument()
    expect(pill.textContent).toMatch(/5/)
  })

  it('hides voter pill when commitments = 0', () => {
    renderWithIntl(<ForecastCard prediction={basePrediction} />)
    expect(screen.queryByTitle(/voter/i)).toBeNull()
  })

  it('uses singular "voter" tooltip when exactly one commitment', () => {
    const prediction = { ...basePrediction, _count: { commitments: 1 }, totalCuCommitted: 10 }
    renderWithIntl(<ForecastCard prediction={prediction} />)
    // Singular voter key: "1 voter · {cu} CU staked"
    expect(screen.getByTitle(/1 voter ·/i)).toBeInTheDocument()
  })

  it('does NOT render the legacy "Confidence: N" text', () => {
    // Regression: we replaced the misleading "Confidence: {totalCuCommitted}" pill
    // with a voter count pill. The old copy should not leak back into the card.
    const prediction = { ...basePrediction, _count: { commitments: 3 }, totalCuCommitted: 133 }
    renderWithIntl(<ForecastCard prediction={prediction} />)
    expect(screen.queryByText(/Confidence:/i)).toBeNull()
  })
})

describe("ForecastCard viewer's own forecast (daatan#2202)", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(useSession).mockReturnValue({ data: null, status: 'unauthenticated' } as any)
  })

  it('shows the binary percent instead of the bare Committed pill', () => {
    const prediction = { ...basePrediction, userHasCommitted: true, userForecast: { probability: 70, optionText: null } }
    renderWithIntl(<ForecastCard prediction={prediction} />)
    expect(screen.getByText('You: 70%')).toBeInTheDocument()
    expect(screen.queryByText('Committed')).toBeNull()
  })

  it('shows the picked option for multiple choice', () => {
    const prediction = { ...basePrediction, outcomeType: 'MULTIPLE_CHOICE', userHasCommitted: true, userForecast: { probability: null, optionText: 'Yesh Atid' } }
    renderWithIntl(<ForecastCard prediction={prediction} />)
    expect(screen.getByText('You: Yesh Atid')).toBeInTheDocument()
  })

  it('falls back to Committed when the value is unknown', () => {
    renderWithIntl(<ForecastCard prediction={{ ...basePrediction, userHasCommitted: true }} />)
    expect(screen.getByText('Committed')).toBeInTheDocument()
  })
})

describe('ForecastCard AI estimate pill', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(useSession).mockReturnValue({ data: null, status: 'unauthenticated' } as any)
  })

  it('renders "AI: X% (low–high)" when aiCiLow/aiCiHigh are present', () => {
    const prediction = {
      ...basePrediction,
      confidence: 60,
      aiCiLow: 45,
      aiCiHigh: 75,
    }
    renderWithIntl(<ForecastCard prediction={prediction} />)
    expect(screen.getByText('AI: 60% (45–75)')).toBeInTheDocument()
  })

  it('shows an off-centre range as it is, never a ± that runs past 100% (#2291)', () => {
    const prediction = {
      ...basePrediction,
      confidence: 97,
      aiCiLow: 91,
      aiCiHigh: 99,
    }
    renderWithIntl(<ForecastCard prediction={prediction} />)
    expect(screen.getByText('AI: 97% (91–99)')).toBeInTheDocument()
    expect(screen.queryByText(/±/)).toBeNull()
  })

  it('renders "AI: X%" (no ±) when only confidence is present', () => {
    const prediction = {
      ...basePrediction,
      confidence: 72,
      aiCiLow: null,
      aiCiHigh: null,
    }
    renderWithIntl(<ForecastCard prediction={prediction} />)
    expect(screen.getByText('AI: 72%')).toBeInTheDocument()
  })

  it('hides AI pill when confidence is null', () => {
    renderWithIntl(<ForecastCard prediction={basePrediction} />)
    expect(screen.queryByText(/^AI: /)).toBeNull()
  })

  it('hides AI pill on non-ACTIVE forecasts', () => {
    const prediction = {
      ...basePrediction,
      status: 'RESOLVED_CORRECT',
      confidence: 60,
      aiCiLow: 45,
      aiCiHigh: 75,
    }
    renderWithIntl(<ForecastCard prediction={prediction} />)
    expect(screen.queryByText(/^AI: /)).toBeNull()
  })

  it('falls back to plain "AI: X%" when CI bounds are degenerate (high <= low)', () => {
    const prediction = {
      ...basePrediction,
      confidence: 55,
      aiCiLow: 55,
      aiCiHigh: 55,
    }
    renderWithIntl(<ForecastCard prediction={prediction} />)
    expect(screen.getByText('AI: 55%')).toBeInTheDocument()
  })
})

describe('ForecastCard navigation link', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(useSession).mockReturnValue({ data: null, status: 'unauthenticated' } as any)
  })

  it('renders the card as a real link to the forecast (so Ctrl/Cmd/middle-click open a new tab)', () => {
    renderWithIntl(<ForecastCard prediction={basePrediction} />)
    const link = screen.getByRole('link', { name: basePrediction.claimText })
    expect(link).toHaveAttribute('href', '/forecasts/pred-1')
  })

  it('prefers the slug over the id in the link href', () => {
    const prediction = { ...basePrediction, slug: 'will-x-happen' }
    renderWithIntl(<ForecastCard prediction={prediction} />)
    const link = screen.getByRole('link', { name: basePrediction.claimText })
    expect(link).toHaveAttribute('href', '/forecasts/will-x-happen')
  })

  describe('deadline day (daatan#2030)', () => {
    const deadline = '2026-11-03T23:59:59.000Z'

    afterEach(() => vi.useRealTimers())

    it('labels an active forecast "Expires today" on its deadline day', () => {
      vi.useFakeTimers({ now: new Date('2026-11-03T10:00:00.000Z'), toFake: ['Date'] })
      renderWithIntl(<ForecastCard prediction={{ ...basePrediction, status: 'ACTIVE', resolveByDatetime: deadline }} />)
      expect(screen.getByText('Expires today')).toBeInTheDocument()
    })

    it('keeps the date the day before, and on a non-active forecast', () => {
      vi.useFakeTimers({ now: new Date('2026-11-02T10:00:00.000Z'), toFake: ['Date'] })
      const { unmount } = renderWithIntl(<ForecastCard prediction={{ ...basePrediction, status: 'ACTIVE', resolveByDatetime: deadline }} />)
      expect(screen.queryByText('Expires today')).not.toBeInTheDocument()
      unmount()
      vi.setSystemTime(new Date('2026-11-03T10:00:00.000Z'))
      renderWithIntl(<ForecastCard prediction={{ ...basePrediction, status: 'PENDING', resolveByDatetime: deadline }} />)
      expect(screen.queryByText('Expires today')).not.toBeInTheDocument()
    })
  })
})

describe('ForecastCard topic chips (daatan#2330)', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(useSession).mockReturnValue({ data: null, status: 'unauthenticated' } as never)
  })

  it('translates standard topics in any spelling and leaves other tags as stored', () => {
    const prediction = { ...basePrediction, tags: [{ name: 'politics', slug: 'politics' }, { name: 'Israel', slug: 'israel' }] }
    render(<NextIntlClientProvider locale="ru" messages={ruMessages}><ForecastCard prediction={prediction} /></NextIntlClientProvider>)
    expect(screen.getByRole('link', { name: 'Политика' })).toHaveAttribute('href', '/ru/tags/politics')
    expect(screen.getByRole('link', { name: 'Israel' })).toBeInTheDocument()
  })
})

describe('ForecastCard in Hebrew (daatan#2333)', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(useSession).mockReturnValue({ data: null, status: 'unauthenticated' } as never)
  })

  it('shows the deadline in the page language, not "Mar 19, 2027"', () => {
    const prediction = { ...basePrediction, resolveByDatetime: '2027-03-19T12:00:00.000Z' }
    render(<NextIntlClientProvider locale="he" messages={heMessages}><ForecastCard prediction={prediction} /></NextIntlClientProvider>)
    expect(document.body.textContent).toContain(new Date('2027-03-19T12:00:00.000Z').toLocaleDateString('he', { month: 'short', day: 'numeric', year: 'numeric' }))
    expect(document.body.textContent).not.toMatch(/Mar 19, 2027/)
  })

  it('links the Hebrew forecast page, so crawlers reach translated pages through links (daatan#2336)', () => {
    const prediction = { ...basePrediction, slug: 'will-x-happen' }
    render(<NextIntlClientProvider locale="he" messages={heMessages}><ForecastCard prediction={prediction} /></NextIntlClientProvider>)
    expect(screen.getByRole('link', { name: basePrediction.claimText })).toHaveAttribute('href', '/he/forecasts/will-x-happen')
  })
})
