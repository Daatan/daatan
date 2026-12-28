import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useSession } from 'next-auth/react'
import { NextIntlClientProvider } from 'next-intl'
import { toast } from 'react-hot-toast'
import ForecastDetailClient from '../ForecastDetailClient'
import enMessages from '../../../../../messages/en.json'

vi.mock('next-auth/react', () => ({ useSession: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useParams: () => ({ id: 'pred-1' }),
}))
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn() } }))
vi.mock('@/components/forecasts/Speedometer', () => ({ default: () => null }))
vi.mock('@/components/comments/CommentThread', () => ({ default: () => null }))
vi.mock('@/components/forecasts/ContextTimeline', () => ({ default: () => null }))
vi.mock('@/components/forecasts/ConfidenceSlider', () => ({ default: () => null }))
vi.mock('../_forecast/SimilarForecasts', () => ({ SimilarForecasts: () => null }))
vi.mock('../ModeratorResolutionSection', () => ({ ModeratorResolutionSection: () => null }))

const draft = (isBot: boolean) => ({
  id: 'pred-1', claimText: 'Test claim', detailsText: '', outcomeType: 'BINARY', status: 'PENDING_APPROVAL',
  source: 'topic_suggestion', resolveByDatetime: '2030-01-01T00:00:00.000Z',
  author: { id: 'u1', name: 'Daatan', username: 'daatan', image: null, rs: 100, role: 'USER', isBot },
  options: [], commitments: [], totalCuCommitted: 0, isPublic: false, shareToken: 'token', settled: false,
})

const globalFetch = global.fetch
afterEach(() => { global.fetch = globalFetch })

/** Renders the draft page for an admin; every write answers `status`. Returns the writes made. */
function setup(isBot: boolean, status = 200) {
  const writes: string[] = []
  global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method) {
      writes.push(`${init.method} ${String(url)}`)
      return { ok: status === 200, status, json: async () => (status === 200 ? {} : { error: 'The deadline has passed' }) }
    }
    return { ok: true, status: 200, json: async () => draft(isBot) }
  }) as never
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ForecastDetailClient initialData={draft(isBot) as never} />
    </NextIntlClientProvider>,
  )
  return writes
}

describe('ForecastDetailClient — approving a draft', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useSession).mockReturnValue({ data: { user: { id: 'a', role: 'ADMIN' } }, status: 'authenticated' } as never)
  })

  it('sends a bot draft through approve, not the status PATCH that refuses a topic draft', async () => {
    const writes = setup(true)
    expect(screen.getByText('Analyze context')).toBeTruthy()
    fireEvent.click(screen.getByText(enMessages.forecast.approve))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(writes).toEqual(['POST /api/forecasts/pred-1/approve'])
  })

  it('keeps the status PATCH for a draft that no bot wrote, and for reject', async () => {
    const writes = setup(false)
    fireEvent.click(screen.getByText(enMessages.forecast.approve))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    fireEvent.click(await screen.findByText(enMessages.forecast.reject))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2))
    expect(writes).toEqual(['PATCH /api/admin/forecasts/pred-1', 'PATCH /api/admin/forecasts/pred-1'])
  })

  it('shows why the server refused', async () => {
    setup(true, 409)
    fireEvent.click(screen.getByText(enMessages.forecast.approve))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('The deadline has passed'))
  })
})
