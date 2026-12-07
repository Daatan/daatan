import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import EditForecastClient from '../EditForecastClient'
import { followCorrection } from '../EnglishCorrectionAdmin'
import messages from '../../../../../../messages/en.json'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/client-logger', () => ({
  createClientLogger: () => ({ error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}))
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
const session = vi.hoisted(() => ({ role: 'ADMIN' }))
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { id: 'a1', role: session.role } } }) }))

const OLD_DETAILS = 'Registration of the Yesh Atid list closes in March'
const NEW_DETAILS = 'Registration of the Yashar list closes in March'
// The details have no original row: the form shows them in English.
const FORECAST = {
  id: 'pred-1',
  slug: 'party-withdraw',
  claimText: 'At least one party will withdraw from the race',
  detailsText: OLD_DETAILS,
  resolutionRules: 'Resolves YES if a party leaves the race',
  resolveByDatetime: '2027-01-01T00:00:00.000Z',
  status: 'ACTIVE',
  isPublic: true,
  outcomeType: 'BINARY',
  options: [],
  author: { id: 'user-1' },
  originalLanguage: 'he',
  original: { claimText: 'לפחות מפלגה אחת תפרוש מהמרוץ', resolutionRules: 'ייפתר כן אם מפלגה פורשת' },
}

function renderForm() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <EditForecastClient id="pred-1" />
    </NextIntlClientProvider>,
  )
}

const fetchMock = vi.fn()
const englishPosts = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/english'))

beforeEach(() => {
  vi.clearAllMocks()
  session.role = 'ADMIN'
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockImplementation(async (url: string) =>
    String(url).endsWith('/english')
      ? new Response(JSON.stringify({ changed: ['detailsText'], check: 'ok' }), { status: 200 })
      : new Response(JSON.stringify(FORECAST), { status: 200 }),
  )
})

describe('followCorrection', () => {
  it('moves only the form fields that showed the old English', () => {
    const form = { claimText: 'עברית', detailsText: OLD_DETAILS, resolutionRules: 'כללים' }
    const next = followCorrection(form, FORECAST, { claimText: 'Corrected claim', detailsText: NEW_DETAILS })
    expect(next).toEqual({ claimText: 'עברית', detailsText: NEW_DETAILS, resolutionRules: 'כללים' })
  })
})

describe('Fix the English translation block (daatan#2473)', () => {
  it('is admin-only', async () => {
    session.role = 'USER'
    renderForm()
    await waitFor(() => expect(screen.getByDisplayValue(FORECAST.original.claimText)).toBeInTheDocument())
    expect(screen.queryByText(/Fix the English translation/)).not.toBeInTheDocument()
  })

  it('after a correction the form shows the new English, so its next save cannot undo it', async () => {
    const { container } = renderForm()
    await waitFor(() => expect(container.querySelector('#english-detailsText')).toBeInTheDocument())
    expect((container.querySelector('#detailsText') as HTMLTextAreaElement).value).toBe(OLD_DETAILS)

    fireEvent.change(container.querySelector('#english-detailsText') as Element, { target: { value: NEW_DETAILS } })
    fireEvent.click(screen.getByText('Check and save English'))

    await waitFor(() => expect((container.querySelector('#detailsText') as HTMLTextAreaElement).value).toBe(NEW_DETAILS))
    expect(JSON.parse(englishPosts()[0][1].body)).toEqual({ detailsText: NEW_DETAILS })
    // the Hebrew fields are untouched
    expect((container.querySelector('#claimText') as HTMLTextAreaElement).value).toBe(FORECAST.original.claimText)
  })

  it('shows what the meaning check found and saves only on "Save anyway"', async () => {
    const mismatches = [{ original: 'מפלגת ישר', english: 'Yesh Atid', why: 'a different party' }]
    let first = true
    fetchMock.mockImplementation(async (url: string) => {
      if (!String(url).endsWith('/english')) return new Response(JSON.stringify(FORECAST), { status: 200 })
      if (first) {
        first = false
        return new Response(JSON.stringify({ error: 'diff', mismatches }), { status: 409 })
      }
      return new Response(JSON.stringify({ changed: ['detailsText'], check: 'acknowledged' }), { status: 200 })
    })
    const { container } = renderForm()
    await waitFor(() => expect(container.querySelector('#english-detailsText')).toBeInTheDocument())

    fireEvent.change(container.querySelector('#english-detailsText') as Element, { target: { value: NEW_DETAILS } })
    fireEvent.click(screen.getByText('Check and save English'))
    await waitFor(() => expect(screen.getByText(/a different party/)).toBeInTheDocument())
    expect((container.querySelector('#detailsText') as HTMLTextAreaElement).value).toBe(OLD_DETAILS)

    fireEvent.click(screen.getByText('Save anyway'))
    await waitFor(() => expect(englishPosts()).toHaveLength(2))
    expect(JSON.parse(englishPosts()[1][1].body)).toEqual({ detailsText: NEW_DETAILS, acknowledgeMismatch: true })
  })
})
