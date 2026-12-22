import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import EditForecastClient from '../EditForecastClient'
import messages from '../../../../../../messages/en.json'

// Mock next/navigation
const mockPush = vi.fn()
const mockParams = { id: 'pred-1' }

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useParams: () => mockParams,
}))

// Mock client-logger
vi.mock('@/lib/client-logger', () => ({
  createClientLogger: () => ({
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }),
}))

const renderWithIntl = (ui: React.ReactElement) =>
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      {ui}
    </NextIntlClientProvider>
  )

const BASE_PREDICTION = {
  id: 'pred-1',
  slug: 'test-slug',
  claimText: 'Bitcoin will reach $100k',
  detailsText: 'Some context',
  outcomeType: 'BINARY',
  resolutionRules: 'Resolved by CoinMarketCap',
  resolveByDatetime: '2027-01-01T00:00:00.000Z',
  status: 'ACTIVE',
  isPublic: true,
  author: { id: 'user-1' },
}

function mockFetchLoad(prediction = BASE_PREDICTION) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(JSON.stringify(prediction), { status: 200 })
  )
}

describe('EditForecastClient', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows loading spinner initially', () => {
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise(() => {})) // never resolves
    renderWithIntl(<EditForecastClient id="pred-1" />)
    // Spinner renders during load — no form fields yet
    expect(screen.queryByLabelText(/Claim Text/)).not.toBeInTheDocument()
  })

  it('shows error when fetch fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Not Found', { status: 404 })
    )
    renderWithIntl(<EditForecastClient id="pred-1" />)
    await waitFor(() => {
      expect(screen.getByText('Forecast not found')).toBeInTheDocument()
    })
  })

  it('loads form fields from API data', async () => {
    mockFetchLoad()
    renderWithIntl(<EditForecastClient id="pred-1" />)

    await waitFor(() => {
      expect(screen.getByDisplayValue('Bitcoin will reach $100k')).toBeInTheDocument()
    })
    expect(screen.getByDisplayValue('Some context')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Resolved by CoinMarketCap')).toBeInTheDocument()
  })

  it('shows forecast status in header', async () => {
    mockFetchLoad()
    renderWithIntl(<EditForecastClient id="pred-1" />)

    await waitFor(() => {
      expect(screen.getByText(/active/i)).toBeInTheDocument()
    })
    expect(screen.getByText('Edit Forecast')).toBeInTheDocument()
  })

  it('shows "Public" visibility button when isPublic is true', async () => {
    mockFetchLoad()
    renderWithIntl(<EditForecastClient id="pred-1" />)

    await waitFor(() => {
      expect(screen.getByText('Public')).toBeInTheDocument()
    })
    expect(screen.getByText('Visible to everyone and on feed')).toBeInTheDocument()
  })

  it('shows "Unlisted" when loaded with isPublic: false', async () => {
    mockFetchLoad({ ...BASE_PREDICTION, isPublic: false })
    renderWithIntl(<EditForecastClient id="pred-1" />)

    await waitFor(() => {
      expect(screen.getByText('Unlisted')).toBeInTheDocument()
    })
    expect(screen.getByText('Only visible via direct link')).toBeInTheDocument()
  })

  it('toggles visibility from Public to Unlisted', async () => {
    mockFetchLoad()
    renderWithIntl(<EditForecastClient id="pred-1" />)

    await waitFor(() => screen.getByText('Public'))

    fireEvent.click(screen.getByText('Public'))

    expect(screen.getByText('Unlisted')).toBeInTheDocument()
    expect(screen.getByText('Only visible via direct link')).toBeInTheDocument()
  })

  it('toggles visibility from Unlisted back to Public', async () => {
    mockFetchLoad({ ...BASE_PREDICTION, isPublic: false })
    renderWithIntl(<EditForecastClient id="pred-1" />)

    await waitFor(() => screen.getByText('Unlisted'))

    fireEvent.click(screen.getByText('Unlisted'))

    expect(screen.getByText('Public')).toBeInTheDocument()
    expect(screen.getByText('Visible to everyone and on feed')).toBeInTheDocument()
  })

  describe('Save button state', () => {
    const CLAIM = BASE_PREDICTION.claimText
    const saveButton = () => screen.getByRole('button', { name: /^(Save Changes|Saved)$/ })
    const type = (from: string, to: string) =>
      fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } })
    const answerSave = (body: object, status = 200) =>
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(body), { status }))

    it('is off until something changes, and off again when the change is undone', async () => {
      mockFetchLoad()
      renderWithIntl(<EditForecastClient id="pred-1" />)
      await screen.findByDisplayValue(CLAIM)

      expect(saveButton()).toBeDisabled()
      type(CLAIM, 'Another claim')
      expect(saveButton()).toBeEnabled()
      type('Another claim', CLAIM)
      expect(saveButton()).toBeDisabled()

      fireEvent.click(screen.getByText('Unlisted'))
      expect(saveButton()).toBeEnabled()
    })

    it('follows the date and the options too', async () => {
      const options = ['Yes', 'No', 'Maybe'].map((text, displayOrder) => ({ id: text, text, displayOrder }))
      mockFetchLoad({ ...BASE_PREDICTION, outcomeType: 'MULTIPLE_CHOICE', options } as never)
      renderWithIntl(<EditForecastClient id="pred-1" />)
      await screen.findByDisplayValue('01/01/2027')

      type('01/01/2027', '02/01/2027')
      expect(saveButton()).toBeEnabled()
      type('02/01/2027', '01/01/2027')
      expect(saveButton()).toBeDisabled()

      type('Maybe', 'Perhaps')
      expect(saveButton()).toBeEnabled()
      type('Perhaps', 'Maybe')
      expect(saveButton()).toBeDisabled()
      fireEvent.click(screen.getAllByTitle('Remove option')[2])
      expect(saveButton()).toBeEnabled()
    })

    it('says "Saved" after a save, until the next edit', async () => {
      mockFetchLoad()
      renderWithIntl(<EditForecastClient id="pred-1" />)
      await screen.findByDisplayValue(CLAIM)

      type(CLAIM, 'Another claim')
      answerSave({ ...BASE_PREDICTION, claimText: 'Another claim' })
      fireEvent.click(saveButton())

      await waitFor(() => expect(saveButton()).toHaveTextContent('Saved'))
      expect(saveButton()).toBeDisabled()
      expect(screen.getByRole('status')).toHaveTextContent('Changes saved successfully!')

      type('Another claim', 'A third claim')
      expect(saveButton()).toHaveTextContent('Save Changes')
      expect(saveButton()).toBeEnabled()
    })

    it('stays on after a failed save, with the error above the button', async () => {
      mockFetchLoad()
      renderWithIntl(<EditForecastClient id="pred-1" />)
      await screen.findByDisplayValue(CLAIM)

      type(CLAIM, 'Another claim')
      answerSave({ error: 'Unauthorized' }, 401)
      fireEvent.click(saveButton())

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('Unauthorized')
      expect(alert.compareDocumentPosition(saveButton())).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
      expect(saveButton()).toBeEnabled()
    })

    it.each([
      ['English', BASE_PREDICTION],
      ['original-language', { ...BASE_PREDICTION, originalLanguage: 'he', original: { claimText: CLAIM } }],
    ])('keeps what was typed during the request, still unsaved (%s)', async (_name, prediction) => {
      mockFetchLoad(prediction as never)
      renderWithIntl(<EditForecastClient id="pred-1" />)
      await screen.findByDisplayValue(CLAIM)

      type(CLAIM, 'Sent claim')
      let answer!: (r: Response) => void
      vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
      fireEvent.click(saveButton())
      type('Sent claim', 'Typed later')
      answer(new Response(JSON.stringify({ ...prediction, claimText: 'Sent claim' }), { status: 200 }))

      await waitFor(() => expect(saveButton()).toBeEnabled())
      expect(screen.getByDisplayValue('Typed later')).toBeInTheDocument()
      expect(saveButton()).toHaveTextContent('Save Changes')
    })
  })

  it('sends fields in PATCH payload', async () => {
    mockFetchLoad()
    renderWithIntl(<EditForecastClient id="pred-1" />)

    await waitFor(() => screen.getByDisplayValue('Bitcoin will reach $100k'))

    // Change claimText
    fireEvent.change(screen.getByDisplayValue('Bitcoin will reach $100k'), {
      target: { value: 'Bitcoin will reach $200k' },
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ...BASE_PREDICTION, claimText: 'Bitcoin will reach $200k' }), {
        status: 200,
      })
    )

    fireEvent.click(screen.getByText('Save Changes'))

    await waitFor(() => {
      expect(screen.getByText('Changes saved successfully!')).toBeInTheDocument()
    })

    const patchCall = vi.mocked(globalThis.fetch).mock.calls[1] // index 0 = GET, 1 = PATCH
    const body = JSON.parse(patchCall[1]?.body as string)
    expect(body.claimText).toBe('Bitcoin will reach $200k')
  })

  it('shows error message when PATCH fails', async () => {
    mockFetchLoad()
    renderWithIntl(<EditForecastClient id="pred-1" />)

    await waitFor(() => screen.getByDisplayValue('Bitcoin will reach $100k'))

    fireEvent.change(screen.getByDisplayValue('Bitcoin will reach $100k'), {
      target: { value: 'Updated claim' },
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
    )

    fireEvent.click(screen.getByText('Save Changes'))

    await waitFor(() => {
      expect(screen.getByText('Unauthorized')).toBeInTheDocument()
    })
  })

  it('navigates to forecast page when Cancel is clicked', async () => {
    mockFetchLoad()
    renderWithIntl(<EditForecastClient id="pred-1" />)

    await waitFor(() => screen.getByText('Cancel'))

    fireEvent.click(screen.getByText('Cancel'))

    expect(mockPush).toHaveBeenCalledWith('/forecasts/test-slug')
  })

  it('disables Save when claimText is empty', async () => {
    mockFetchLoad()
    renderWithIntl(<EditForecastClient id="pred-1" />)

    await waitFor(() => screen.getByDisplayValue('Bitcoin will reach $100k'))

    fireEvent.change(screen.getByDisplayValue('Bitcoin will reach $100k'), {
      target: { value: '' },
    })

    expect(screen.getByText('Save Changes').closest('button')).toBeDisabled()
  })

  it('shows the resolution date as DD/MM/YYYY with a 24h time field', async () => {
    mockFetchLoad()
    renderWithIntl(<EditForecastClient id="pred-1" />)

    // resolveByDatetime is 2027-01-01T00:00:00.000Z and tests run with TZ=UTC.
    await waitFor(() => {
      expect(screen.getByDisplayValue('01/01/2027')).toBeInTheDocument()
    })
    expect(screen.getByDisplayValue('00:00')).toBeInTheDocument()
  })

  it('disables Save when the date is invalid', async () => {
    mockFetchLoad()
    renderWithIntl(<EditForecastClient id="pred-1" />)

    await waitFor(() => screen.getByDisplayValue('01/01/2027'))

    // DateTimeField reports an unparseable date as '', which disables Save
    // (same pattern as an empty claimText).
    fireEvent.change(screen.getByDisplayValue('01/01/2027'), {
      target: { value: '99/99/2027' },
    })

    expect(screen.getByText('Save Changes').closest('button')).toBeDisabled()
  })

  it('loads the original-language text (not the English canonical) and shows the notice', async () => {
    mockFetchLoad({
      ...BASE_PREDICTION,
      status: 'DRAFT',
      claimText: 'At least one party will withdraw from the race',
      originalLanguage: 'he',
      original: { claimText: 'לפחות מפלגה אחת תפרוש מהמרוץ', detailsText: 'הקשר', resolutionRules: 'כללי הכרעה' },
    } as never)
    renderWithIntl(<EditForecastClient id="pred-1" />)

    // The Hebrew (author's) text is in the form — NOT the English canonical.
    await waitFor(() => expect(screen.getByDisplayValue('לפחות מפלגה אחת תפרוש מהמרוץ')).toBeInTheDocument())
    expect(screen.queryByDisplayValue('At least one party will withdraw from the race')).not.toBeInTheDocument()
    // The "editing in <language>" notice renders.
    expect(screen.getByText(/public English version updates automatically/)).toBeInTheDocument()
  })

  it('shows a diverged original apart from the fields, so a save cannot send it (daatan#2486)', async () => {
    const diverged = {
      ...BASE_PREDICTION,
      claimText: 'The corrected English claim',
      originalLanguage: 'he',
      original: {},
      divergedOriginal: { claimText: 'הטענה המקורית' },
    }
    mockFetchLoad(diverged as never)
    renderWithIntl(<EditForecastClient id="pred-1" />)

    expect(await screen.findByText('הטענה המקורית')).toBeInTheDocument()
    expect(screen.getByText(messages.Forecasts.originalDiverged)).toBeInTheDocument()
    expect(screen.getByDisplayValue('The corrected English claim')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('הטענה המקורית')).not.toBeInTheDocument()
  })

  describe('dates left behind by an edit (daatan#2586)', () => {
    const EMBASSY = {
      ...BASE_PREDICTION,
      claimText: 'Israel will reopen its embassy in Dublin by June 30, 2098.',
      resolutionRules: 'Resolves YES if the embassy is reported to be operational by June 30, 2097. Otherwise, resolves NO.',
      resolveByDatetime: '2098-06-30T23:59:00.000Z',
      claimDeadline: '2097-06-30T23:59:59.999Z',
    }
    const rulesWarning = /The rules say Jun 30, 2097, but the Resolve By date is Jun 30, 2098/

    it('warns that the rules still name the old date, until they agree', async () => {
      mockFetchLoad(EMBASSY as never)
      renderWithIntl(<EditForecastClient id="pred-1" />)

      expect(await screen.findByText(rulesWarning)).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText(messages.Forecasts.resolutionRulesLabel), {
        target: { value: 'Resolves YES if the embassy is reported to be operational by June 30, 2098.' },
      })
      expect(screen.queryByText(rulesWarning)).not.toBeInTheDocument()
    })

    it('trusts the date written in the claim over the stored one parsed before the edit', async () => {
      mockFetchLoad(EMBASSY as never)
      renderWithIntl(<EditForecastClient id="pred-1" />)

      const claim = await screen.findByDisplayValue(EMBASSY.claimText)
      expect(screen.queryByText(/implies a deadline of/)).not.toBeInTheDocument()
      fireEvent.change(claim, { target: { value: 'Israel will reopen its embassy in Dublin by June 30, 2099.' } })
      expect(screen.getByText(/implies a deadline of Jun 30, 2099/)).toBeInTheDocument()
    })

    it.each([
      ['name no deadline', BASE_PREDICTION.resolutionRules],
      ['are a day apart ("before" the resolution date)', 'Resolves YES if the embassy is operational before June 30, 2098.'],
    ])('says nothing when the rules %s', async (_why, resolutionRules) => {
      mockFetchLoad({ ...EMBASSY, resolutionRules } as never)
      renderWithIntl(<EditForecastClient id="pred-1" />)
      await screen.findByDisplayValue(resolutionRules)
      expect(screen.queryByText(/The rules say/)).not.toBeInTheDocument()
    })
  })

  describe('deadline divergence warning (daatan#1234)', () => {
    it('shows the warning when claimDeadline disagrees with resolveByDatetime beyond tolerance', async () => {
      mockFetchLoad({
        ...BASE_PREDICTION,
        claimDeadline: '2025-12-31T00:00:00.000Z',
        resolveByDatetime: '2027-10-10T00:00:00.000Z',
      } as never)
      renderWithIntl(<EditForecastClient id="pred-1" />)

      await waitFor(() => {
        expect(screen.getByText(/disagrees with the Resolve By date above/)).toBeInTheDocument()
      })
    })

    it('does not show the warning when the dates agree within tolerance', async () => {
      mockFetchLoad({
        ...BASE_PREDICTION,
        claimDeadline: '2027-01-01T00:00:00.000Z',
        resolveByDatetime: '2027-01-01T00:00:00.000Z',
      } as never)
      renderWithIntl(<EditForecastClient id="pred-1" />)

      await waitFor(() => expect(screen.getByDisplayValue('01/01/2027')).toBeInTheDocument())
      expect(screen.queryByText(/disagrees with the Resolve By date above/)).not.toBeInTheDocument()
    })

    it('does not show the warning when claimDeadline is null (not yet classified)', async () => {
      mockFetchLoad({ ...BASE_PREDICTION, claimDeadline: null } as never)
      renderWithIntl(<EditForecastClient id="pred-1" />)

      await waitFor(() => expect(screen.getByDisplayValue('01/01/2027')).toBeInTheDocument())
      expect(screen.queryByText(/disagrees with the Resolve By date above/)).not.toBeInTheDocument()
    })

    it('clears once the resolve date is edited back within tolerance', async () => {
      mockFetchLoad({
        ...BASE_PREDICTION,
        claimDeadline: '2025-12-31T00:00:00.000Z',
        resolveByDatetime: '2027-10-10T00:00:00.000Z',
      } as never)
      renderWithIntl(<EditForecastClient id="pred-1" />)

      await waitFor(() => {
        expect(screen.getByText(/disagrees with the Resolve By date above/)).toBeInTheDocument()
      })

      fireEvent.change(screen.getByDisplayValue('10/10/2027'), {
        target: { value: '31/12/2025' },
      })

      await waitFor(() => {
        expect(screen.queryByText(/disagrees with the Resolve By date above/)).not.toBeInTheDocument()
      })
    })
  })
})
