/**
 * daatan#2712 — the "includes time-remaining adjustment" line is shown only once the
 * claim's window has opened: before `claimStart` the number carries no adjustment.
 */
import { render, screen, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useSession } from 'next-auth/react'
import { NextIntlClientProvider } from 'next-intl'
import ForecastDetailClient from '../ForecastDetailClient'
import enMessages from '../../../../../messages/en.json'

vi.mock('next-auth/react', () => ({ useSession: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useParams: () => ({ id: 'pred-1' }),
}))
vi.mock('@/components/forecasts/Speedometer', () => ({ default: () => null }))
vi.mock('@/components/comments/CommentThread', () => ({ default: () => null }))
vi.mock('@/components/forecasts/ConfidenceSlider', () => ({ default: () => null }))
vi.mock('../ModeratorResolutionSection', () => ({ ModeratorResolutionSection: () => null }))
vi.mock('../_forecast/SimilarForecasts', () => ({ SimilarForecasts: () => null }))

const DAY = 86_400_000
const fromNow = (days: number) => new Date(Date.now() + days * DAY).toISOString()
const LINE = /includes time-remaining adjustment/

const globalFetch = global.fetch
afterEach(() => { global.fetch = globalFetch })

describe('ForecastDetailClient — time-remaining adjustment line', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useSession).mockReturnValue({ data: null, status: 'unauthenticated' } as never)
  })

  const renderWith = async (claimStart?: string | null) => {
    const data = {
      id: 'pred-1',
      claimText: 'Test claim',
      detailsText: '',
      outcomeType: 'BINARY',
      status: 'ACTIVE',
      resolveByDatetime: fromNow(60),
      claimDeadline: fromNow(60),
      claimArchetype: 'DIFFUSE',
      claimStart,
      author: { id: 'u1', name: 'User', username: 'user', image: null, rs: 100, role: 'USER' },
      options: [],
      commitments: [],
      totalCuCommitted: 0,
      isPublic: true,
      shareToken: 'token',
      confidence: 61,
      settled: false,
    }
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => data })
    await act(async () => {
      render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <ForecastDetailClient initialData={data as never} />
        </NextIntlClientProvider>,
      )
    })
  }

  it('is hidden while the window has not opened', async () => {
    await renderWith(fromNow(6))
    expect(screen.queryByText(LINE)).not.toBeInTheDocument()
  })

  it('is shown once the window has opened', async () => {
    await renderWith(fromNow(-6))
    expect(screen.getByText(LINE)).toBeInTheDocument()
  })

  it('is shown for a claim that states no window start', async () => {
    await renderWith(null)
    expect(screen.getByText(LINE)).toBeInTheDocument()
  })
})
