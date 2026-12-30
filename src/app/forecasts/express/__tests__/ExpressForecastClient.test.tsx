import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Activity } from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { GroundedDateOutcome } from '@/lib/llm/expressPrediction'
import ExpressForecastClient, { localizedValidationError, type GeneratedPrediction } from '../ExpressForecastClient'
import messages from '../../../../../messages/en.json'
import { CapabilitiesProvider } from '@/components/CapabilitiesProvider'

// Mock next/navigation
const mockRouter = {
  push: vi.fn(),
}

vi.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
}))

// External markets off by default so the review-screen market suggestion
// (daatan#2069) doesn't add a fetch to tests that index fetch calls.
const NO_MARKETS = { ai: true, aiResearch: true, externalMarkets: false, selfHosted: false }
const renderWithIntl = (ui: React.ReactElement, caps = NO_MARKETS) =>
  render(
    <CapabilitiesProvider value={caps}>
      <NextIntlClientProvider locale="en" messages={messages}>{ui}</NextIntlClientProvider>
    </CapabilitiesProvider>,
  )

// The fixtures resolve on fixed dates (2026-12-31 and later), and Publish refuses a
// date in the past, so the clock is pinned rather than real. Only Date is faked:
// timers stay real, and the pinned clock still advances.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true, now: new Date('2026-11-29T12:00:00Z') })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('ExpressForecastClient', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
  })

  it('renders input form initially', () => {
    renderWithIntl(<ExpressForecastClient userId="test-user" />)
    expect(screen.getByText('Create a forecast')).toBeInTheDocument()
    expect(screen.getByPlaceholderText(/Describe your event OR paste/)).toBeInTheDocument()
  })

  it('shows error for input less than 5 characters', async () => {
    renderWithIntl(<ExpressForecastClient userId="test-user" />)

    const input = screen.getByPlaceholderText(/Describe your event OR paste/)
    const button = screen.getByText('Generate Forecast')

    fireEvent.change(input, { target: { value: 'abc' } })

    // Button should be disabled for input < 5 chars
    expect(button).toBeDisabled()
  })

  it('disables button when input is empty', () => {
    renderWithIntl(<ExpressForecastClient userId="test-user" />)

    const button = screen.getByText('Generate Forecast')
    expect(button).toBeDisabled()
  })

  it('enables button when input is valid', () => {
    renderWithIntl(<ExpressForecastClient userId="test-user" />)

    const input = screen.getByPlaceholderText(/Describe your event OR paste/)
    const button = screen.getByText('Generate Forecast')

    fireEvent.change(input, { target: { value: 'Bitcoin will reach $100k' } })

    expect(button).not.toBeDisabled()
  })

  it('shows character count', () => {
    renderWithIntl(<ExpressForecastClient userId="test-user" />)

    const input = screen.getByPlaceholderText(/Describe your event OR paste/)

    fireEvent.change(input, { target: { value: 'Test input' } })

    expect(screen.getByText('10/1000 characters')).toBeInTheDocument()
  })

  it('renders example predictions', () => {
    renderWithIntl(<ExpressForecastClient userId="test-user" />)

    expect(screen.getByText('Examples:')).toBeInTheDocument()
    expect(screen.getByText(/Bitcoin will reach \$100k/)).toBeInTheDocument()
  })

  it('fills input when clicking example', () => {
    renderWithIntl(<ExpressForecastClient userId="test-user" />)

    const example = screen.getByText(/Bitcoin will reach \$100k/)
    fireEvent.click(example)

    const input = screen.getByPlaceholderText(/Describe your event OR paste/) as HTMLTextAreaElement
    expect(input.value).toContain('Bitcoin')
  })

  // ── Progress stages ────────────────────────────────────────────
  describe('progress stages', () => {
    it('shows checking step immediately on generate click', async () => {
      vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(new Promise(() => {})) // never resolves

      renderWithIntl(<ExpressForecastClient userId="test-user" />)
      const input = screen.getByPlaceholderText(/Describe your event OR paste/)
      fireEvent.change(input, { target: { value: 'Bitcoin will hit 100k' } })

      await act(async () => {
        fireEvent.click(screen.getByText('Generate Forecast'))
      })

      expect(screen.getByText('Checking content')).toBeInTheDocument()
    })

    it('transitions to searching step on searching SSE event', async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            JSON.stringify({ stage: 'searching', data: { message: 'Looking for articles…' } }) + '\n'
          ))
          // leave open so the component stays in that state
        },
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(stream, { status: 200 }))

      renderWithIntl(<ExpressForecastClient userId="test-user" />)
      fireEvent.change(screen.getByPlaceholderText(/Describe your event OR paste/), { target: { value: 'Bitcoin will hit 100k' } })

      await act(async () => {
        fireEvent.click(screen.getByText('Generate Forecast'))
      })

      await screen.findByText('Searching for articles')
      expect(screen.getByText(/Looking for articles/)).toBeInTheDocument()
    })

    it('shows AI analysis step and sub-message on analyzing SSE event', async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            JSON.stringify({ stage: 'analyzing', data: { message: 'AI is reading 3 articles…' } }) + '\n'
          ))
        },
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(stream, { status: 200 }))

      renderWithIntl(<ExpressForecastClient userId="test-user" />)
      fireEvent.change(screen.getByPlaceholderText(/Describe your event OR paste/), { target: { value: 'Bitcoin will hit 100k' } })

      await act(async () => {
        fireEvent.click(screen.getByText('Generate Forecast'))
      })

      await screen.findByText('AI analysis')
      expect(screen.getByText(/AI is reading 3 articles/)).toBeInTheDocument()
    })

    it('shows forecast preview when prediction_formed event arrives', async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            JSON.stringify({
              stage: 'prediction_formed',
              data: {
                message: 'Forecast drafted',
                preview: { claim: 'Bitcoin will hit $100k', resolveBy: '2026-12-31T23:59:59Z', outcomeType: 'BINARY', options: [] },
              },
            }) + '\n'
          ))
        },
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(stream, { status: 200 }))

      renderWithIntl(<ExpressForecastClient userId="test-user" />)
      fireEvent.change(screen.getByPlaceholderText(/Describe your event OR paste/), { target: { value: 'Bitcoin will hit 100k' } })

      await act(async () => {
        fireEvent.click(screen.getByText('Generate Forecast'))
      })

      await screen.findByText('Bitcoin will hit $100k')
    })
  })

  // ── Confirm & Publish flow (direct API integration) ───────────
  describe('handleCreatePrediction (Confirm & Publish)', () => {
    const generatedData: GeneratedPrediction = {
      claimText: 'Bitcoin will reach $100k',
      resolveByDatetime: '2026-12-31T23:59:59Z',
      detailsText: 'Context about Bitcoin',
      tags: ['Crypto', 'Finance'],
      resolutionRules: 'Resolved by CoinMarketCap',
      outcomeType: 'BINARY',
      options: [],
      probabilitySuggestion: 60,
      probabilityReasoning: 'Momentum is strong',
      newsAnchor: {
        url: 'https://example.com',
        title: 'Bitcoin News',
        snippet: 'Bitcoin is booming',
      },
      additionalLinks: [],
    }

    const renderInReviewState = async (data = generatedData) => {
      // 1. Mock the generation stream
      const streamBody = new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(JSON.stringify({ stage: 'complete', data }) + '\n')
          )
          controller.close()
        },
      })

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(streamBody, { status: 200 })
      )

      renderWithIntl(<ExpressForecastClient userId="test-user" />)

      const input = screen.getByPlaceholderText(/Describe your event OR paste/)
      fireEvent.change(input, { target: { value: 'Bitcoin will reach $100k this year' } })
      
      await act(async () => {
        fireEvent.click(screen.getByText('Generate Forecast'))
      })

      return await screen.findByText('Confirm & Publish', {}, { timeout: 3000 })
    }

    it('directly creates and publishes the prediction and redirects to the new page', async () => {
      const confirmButton = await renderInReviewState()

      // 2. Mock the creation API
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'new-id' }), { status: 201 })
      )
      // 3. Mock the publishing API
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'new-id', status: 'ACTIVE' }), { status: 200 })
      )

      await act(async () => {
        fireEvent.click(confirmButton)
      })

      // Verify immediate feedback (button is disabled while loading, and says why — #2195)
      expect(confirmButton).toBeDisabled()
      expect(screen.getByText(messages.expressForecast.publishingProgress)).toBeInTheDocument()

      // Wait for redirect
      await vi.waitFor(() => {
        expect(mockRouter.push).toHaveBeenCalledWith('/forecasts/new-id?newly_created=true')
      })
    })

    it('renders Review Forecast heading after successful generation', async () => {
      await renderInReviewState()
      expect(screen.getByText('Review Forecast')).toBeInTheDocument()
      expect(screen.getByText(generatedData.claimText)).toBeInTheDocument()
    })

    it('shows Binary outcome type badge for binary predictions', async () => {
      await renderInReviewState()
      expect(screen.getByText(/Binary/)).toBeInTheDocument()
    })

    it('shows Multiple Choice badge and options for multiple choice predictions', async () => {
      const mcData: GeneratedPrediction = {
        ...generatedData,
        claimText: 'Who will win the 2028 US presidential election?',
        outcomeType: 'MULTIPLE_CHOICE',
        options: ['Candidate A', 'Candidate B', 'Candidate C', 'Other'],
      }

      await renderInReviewState(mcData)
      expect(screen.getByText('Multiple Choice')).toBeInTheDocument()
      expect(screen.getByText('Candidate A')).toBeInTheDocument()
    })

    it('sends isPublic: true by default when publishing', async () => {
      await renderInReviewState()

      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'new-id' }), { status: 201 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'new-id', status: 'ACTIVE' }), { status: 200 }))

      await act(async () => {
        fireEvent.click(screen.getByText('Confirm & Publish'))
      })

      await vi.waitFor(() => {
        expect(mockRouter.push).toHaveBeenCalled()
      })

      // calls[0] = generate stream, calls[1] = create, calls[2] = publish
      const createCall = vi.mocked(globalThis.fetch).mock.calls[1]
      const body = JSON.parse(createCall[1]?.body as string)
      expect(body.isPublic).toBe(true)
    })

    it('shows Public visibility toggle by default on review step', async () => {
      await renderInReviewState()
      expect(screen.getByText(/Public — visible in the feed/)).toBeInTheDocument()
    })

    it('toggles to Unlisted when visibility button is clicked', async () => {
      await renderInReviewState()

      await act(async () => {
        fireEvent.click(screen.getByText(/Public — visible in the feed/))
      })
      expect(screen.getByText(/Unlisted — only people with the link/)).toBeInTheDocument()
    })

    it('sends isPublic: false when set to Unlisted before publishing', async () => {
      await renderInReviewState()

      // Toggle to unlisted
      await act(async () => {
        fireEvent.click(screen.getByText(/Public — visible in the feed/))
      })

      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'new-id' }), { status: 201 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'new-id', status: 'ACTIVE' }), { status: 200 }))

      await act(async () => {
        fireEvent.click(screen.getByText('Confirm & Publish'))
      })

      await vi.waitFor(() => {
        expect(mockRouter.push).toHaveBeenCalled()
      })

      // calls[0] = generate stream, calls[1] = create, calls[2] = publish
      const createCall = vi.mocked(globalThis.fetch).mock.calls[1]
      const body = JSON.parse(createCall[1]?.body as string)
      expect(body.isPublic).toBe(false)
    })

    it('shows edit form when Edit button clicked', async () => {
      await renderInReviewState()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })

      expect(screen.getByText('Save Changes')).toBeInTheDocument()
    })

    it('blocks adding a 6th tag in edit mode and shows the limit hint (#1787)', async () => {
      await renderInReviewState({ ...generatedData, tags: ['A', 'B', 'C', 'D'] })

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })

      const input = screen.getByPlaceholderText('Add tag...')
      await act(async () => {
        fireEvent.change(input, { target: { value: 'E' } })
        fireEvent.keyDown(input, { key: 'Enter' })
      })

      expect(screen.getByText('E')).toBeInTheDocument()
      expect(screen.queryByPlaceholderText('Add tag...')).not.toBeInTheDocument()
      expect(screen.getByText('Maximum of 5 tags — remove one to add another.')).toBeInTheDocument()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Remove tag E' }))
      })
      expect(screen.getByPlaceholderText('Add tag...')).toBeInTheDocument()
    })

    it('never sends more than 5 tags to the create endpoint (#1787)', async () => {
      await renderInReviewState({ ...generatedData, tags: ['A', 'B', 'C', 'D', 'E', 'F', 'G'] })

      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'p1' }), { status: 201 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'p1' }), { status: 200 }))

      await act(async () => {
        fireEvent.click(screen.getByText('Confirm & Publish'))
      })

      const body = JSON.parse(vi.mocked(globalThis.fetch).mock.calls[1][1]?.body as string)
      expect(body.tags).toEqual(['A', 'B', 'C', 'D', 'E'])
    })

    it('shows a localized field message instead of the raw ZodError text (#1787)', async () => {
      await renderInReviewState()

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
        error: 'Validation failed: tags (Invalid input)',
        details: [{ path: ['tags'], message: 'Invalid input' }],
      }), { status: 400 }))

      await act(async () => {
        fireEvent.click(screen.getByText('Confirm & Publish'))
      })

      expect(await screen.findByText(/keep at most 5 tags/)).toBeInTheDocument()
      expect(screen.queryByText(/Validation failed/)).not.toBeInTheDocument()
    })

    it('hides visibility toggle during edit mode', async () => {
      await renderInReviewState()

      const editBtn = screen.getByRole('button', { name: /edit/i })
      await act(async () => {
        fireEvent.click(editBtn)
      })

      expect(screen.queryByText(/Public — visible in the feed/)).not.toBeInTheDocument()
      expect(screen.queryByText(/Unlisted — only people with the link/)).not.toBeInTheDocument()
    })

    it('edit mode offers a low-key Rewrite with AI that warns about losing edits (#2135)', async () => {
      await renderInReviewState()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /edit/i }))
      })

      const rewrite = screen.getByRole('button', { name: messages.expressForecast.rewriteWithAi })
      expect(rewrite).toHaveAttribute('title', messages.expressForecast.rewriteWithAiTooltip)
      expect(screen.queryByRole('button', { name: messages.expressForecast.regenerate })).not.toBeInTheDocument()
      expect(screen.getByText('Save Changes')).toBeInTheDocument()
    })

    it('the labelled Start over button returns to an empty input step (#2135)', async () => {
      await renderInReviewState()

      await act(async () => {
        fireEvent.click(screen.getAllByRole('button', { name: messages.expressForecast.startOver })[0])
      })

      expect(screen.queryByText('Confirm & Publish')).not.toBeInTheDocument()
      expect(screen.getByRole('textbox')).toBeInTheDocument()
    })

    it('entering a valid date and 24h time in edit mode updates the field values', async () => {
      await renderInReviewState()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })

      // DateTimeField splits the value (2026-12-31T23:59:59Z, TZ=UTC in tests)
      // into a DD/MM/YYYY date field and a 24-hour time field.
      const dateInput = screen.getByDisplayValue('31/12/2026') as HTMLInputElement
      const timeInput = screen.getByDisplayValue('23:59') as HTMLInputElement

      await act(async () => {
        fireEvent.change(dateInput, { target: { value: '15/06/2027' } })
        fireEvent.change(timeInput, { target: { value: '12:00' } })
      })

      expect(dateInput.value).toBe('15/06/2027')
      expect(timeInput.value).toBe('12:00')
    })

    it('entering a partial/invalid date does not throw', async () => {
      await renderInReviewState()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })

      const dateInput = screen.getByDisplayValue('31/12/2026') as HTMLInputElement

      // Incomplete input mid-edit (e.g. just "6") must not produce an Invalid
      // Date; DateTimeField reports it as '' instead.
      expect(() => {
        fireEvent.change(dateInput, { target: { value: '6' } })
      }).not.toThrow()
    })

    it('shows the unverified-date warning when the server flags ungrounded years', async () => {
      await renderInReviewState({
        ...generatedData,
        claimText: 'Knesset elections will be held by December 31, 2027',
        resolveByDatetime: '2027-12-31T23:59:59Z',
        ungroundedYears: ['2027'],
      })

      expect(screen.getByText('Unverified date: 2027')).toBeInTheDocument()
      expect(screen.getByText(/The AI inferred this date/)).toBeInTheDocument()
    })

    it('shows no date warning when ungroundedYears is absent or empty', async () => {
      await renderInReviewState({ ...generatedData, ungroundedYears: [] })

      expect(screen.queryByText(/Unverified date/)).not.toBeInTheDocument()
    })

    it('clears the date warning once the author removes the flagged year from the claim', async () => {
      await renderInReviewState({
        ...generatedData,
        claimText: 'Knesset elections will be held by December 31, 2027',
        ungroundedYears: ['2027'],
      })
      expect(screen.getByText('Unverified date: 2027')).toBeInTheDocument()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })
      fireEvent.change(screen.getByLabelText('Claim text'), {
        target: { value: 'Knesset elections will be held by December 31, 2026' },
      })
      await act(async () => {
        fireEvent.click(screen.getByText('Save Changes'))
      })

      expect(screen.queryByText(/Unverified date/)).not.toBeInTheDocument()
    })

    it('keeps the date warning while the flagged year survives the edit', async () => {
      await renderInReviewState({
        ...generatedData,
        claimText: 'Knesset elections will be held by December 31, 2027',
        ungroundedYears: ['2027'],
      })

      // Rewords the claim but leaves the suspect 2027 in place — still unverified.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })
      fireEvent.change(screen.getByLabelText('Claim text'), {
        target: { value: 'The next Knesset elections will happen by December 31, 2027' },
      })
      await act(async () => {
        fireEvent.click(screen.getByText('Save Changes'))
      })

      expect(screen.getByText('Unverified date: 2027')).toBeInTheDocument()
    })

    it('shows the assumed-date warning when dateBasis is "assumed" and the date is not a default horizon (#1706)', async () => {
      await renderInReviewState({
        ...generatedData,
        resolveByDatetime: '2027-06-15T23:59:59Z',
        dateBasis: 'assumed',
        isDefaultHorizonDate: false,
      })

      expect(screen.getByText('Assumed resolution date')).toBeInTheDocument()
    })

    it('suppresses the assumed-date warning when the server flags the date as its own rule 3/3a default horizon', async () => {
      await renderInReviewState({
        ...generatedData,
        dateBasis: 'assumed',
        isDefaultHorizonDate: true,
      })

      expect(screen.queryByText('Assumed resolution date')).not.toBeInTheDocument()
    })

    it('shows no assumed-date warning when dateBasis is explicit_in_claim or from_sources', async () => {
      await renderInReviewState({
        ...generatedData,
        resolveByDatetime: '2027-06-15T23:59:59Z',
        dateBasis: 'from_sources',
        isDefaultHorizonDate: false,
      })

      expect(screen.queryByText('Assumed resolution date')).not.toBeInTheDocument()
    })

    it('reclassifies dateBasis to explicit_in_claim once the author edits the resolve date, clearing the warning', async () => {
      await renderInReviewState({
        ...generatedData,
        resolveByDatetime: '2027-06-15T23:59:59Z',
        dateBasis: 'assumed',
        isDefaultHorizonDate: false,
      })
      expect(screen.getByText('Assumed resolution date')).toBeInTheDocument()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })
      const dateInput = screen.getByDisplayValue('15/06/2027') as HTMLInputElement
      fireEvent.change(dateInput, { target: { value: '20/06/2027' } })
      await act(async () => {
        fireEvent.click(screen.getByText('Save Changes'))
      })

      expect(screen.queryByText('Assumed resolution date')).not.toBeInTheDocument()
    })

    it('names the event behind a looked-up resolution date so the author can check it is the right one (#1706 option 2)', async () => {
      await renderInReviewState({
        ...generatedData,
        resolveByDatetime: '2026-10-28T23:59:59Z',
        dateBasis: 'from_sources',
        groundedDate: { fired: true, status: 'found', event: 'FOMC meeting', date: '2026-10-28', sourceUrl: '', adopted: true },
      })

      expect(screen.getByText('Date looked up: FOMC meeting — Oct 28, 2026')).toBeInTheDocument()
      expect(screen.queryByText('Assumed resolution date')).not.toBeInTheDocument()
    })

    it.each<[string, GroundedDateOutcome]>([
      ['the lookup did not fire', { fired: false }],
      ['the lookup found nothing', { fired: true, status: 'no_date' }],
      ['the re-draft ignored the looked-up date', { fired: true, status: 'found', event: 'FOMC meeting', date: '2026-10-28', sourceUrl: '', adopted: false }],
    ])('shows no looked-up-date notice when %s', async (_label, groundedDate) => {
      await renderInReviewState({ ...generatedData, groundedDate })

      expect(screen.queryByText(/Date looked up/)).not.toBeInTheDocument()
    })

    it('drops the looked-up-date notice once the author edits the resolve date', async () => {
      await renderInReviewState({
        ...generatedData,
        resolveByDatetime: '2027-06-15T23:59:59Z',
        dateBasis: 'from_sources',
        groundedDate: { fired: true, status: 'found', event: 'Some summit', date: '2027-06-15', sourceUrl: '', adopted: true },
      })
      expect(screen.getByText(/Date looked up: Some summit/)).toBeInTheDocument()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })
      fireEvent.change(screen.getByDisplayValue('15/06/2027'), { target: { value: '20/06/2027' } })
      await act(async () => {
        fireEvent.click(screen.getByText('Save Changes'))
      })

      expect(screen.queryByText(/Date looked up/)).not.toBeInTheDocument()
    })

    it('shows the claim/date mismatch warning when the server flags one (#1706 proposal 5)', async () => {
      await renderInReviewState({
        ...generatedData,
        claimText: 'Israel will hold Knesset elections by June 15, 2027',
        resolveByDatetime: '2027-12-31T23:59:59Z',
        claimDeadlineMismatch: '2027-06-15T23:59:59.999Z',
      })

      expect(screen.getByText('Claim/date mismatch: Jun 15, 2027')).toBeInTheDocument()
      expect(screen.getByText(/names a different date than the resolution date/)).toBeInTheDocument()
    })

    it('shows the rules/date mismatch warning (daatan#2734)', async () => {
      await renderInReviewState({ ...generatedData, rulesDeadlineMismatch: '2026-12-31T23:59:59.999Z' })
      expect(screen.getByText('Rules/date mismatch: Dec 31, 2026')).toBeInTheDocument()
    })

    it('sets the resolution date from the rules in one click (daatan#2762)', async () => {
      await renderInReviewState({
        ...generatedData,
        claimText: 'Bitcoin will reach $100k',
        resolutionRules: 'Resolves YES if it happens by June 30, 2027.',
        resolveByDatetime: '2027-12-31T23:59:59Z',
        rulesDeadlineMismatch: '2027-06-30T23:59:59.999Z',
        suggestedDeadline: '2027-06-30T23:59:59.999Z',
      })
      fireEvent.click(screen.getByRole('button', { name: 'Set the resolution date to Jun 30, 2027' }))
      expect(screen.queryByText(/Rules\/date mismatch/)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Set the resolution date/ })).not.toBeInTheDocument()
      expect(screen.getByText(/^(June 30|July 1), 2027/)).toBeInTheDocument()
    })

    describe('news article (daatan#2768)', () => {
      const withArticle = { ...generatedData, newsAnchor: { url: 'https://ynet.co.il/flying', title: 'Flying taxis', snippet: '' } }
      const chosen = { url: 'https://globes.co.il/robotaxi', title: 'Robotaxi rules', snippet: 's', source: 'globes.co.il' }
      const enterLink = async (url: string) => {
        fireEvent.change(screen.getByLabelText('Link to the article'), { target: { value: url } })
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Use this article' })) })
      }

      it('publishes with the article the author linked', async () => {
        await renderInReviewState(withArticle)
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async url =>
          new Response(JSON.stringify(String(url).endsWith('/express/article') ? { article: chosen } : { id: 'p1' }), { status: 200 }))

        fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
        await enterLink(chosen.url)
        expect(screen.getByText('Robotaxi rules').closest('a')).toHaveAttribute('href', chosen.url)
        expect(screen.queryByText('Flying taxis')).not.toBeInTheDocument()
        expect(screen.queryByLabelText('Link to the article')).not.toBeInTheDocument()

        await act(async () => { fireEvent.click(screen.getByText('Confirm & Publish')) })
        const create = fetchSpy.mock.calls.find(([url]) => url === '/api/forecasts')
        expect(JSON.parse(create![1]!.body as string)).toMatchObject({ newsAnchorUrl: chosen.url, newsAnchorTitle: 'Robotaxi rules' })
      })

      it('removes the article, after which another can be added', async () => {
        await renderInReviewState(withArticle)
        fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
        expect(screen.queryByText('Flying taxis')).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Add an article by link' })).toBeInTheDocument()
      })

      it('refuses what is not a web link without asking the server', async () => {
        await renderInReviewState(withArticle)
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockClear()
        fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
        await enterLink('javascript:alert(1)')
        expect(screen.getByRole('alert')).toHaveTextContent('https://')
        expect(fetchSpy).not.toHaveBeenCalled()
      })

      it('keeps the old article and says so when the lookup fails', async () => {
        await renderInReviewState(withArticle)
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 500 }))
        fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
        await enterLink(chosen.url)
        expect(screen.getByRole('alert')).toHaveTextContent("Couldn't attach")
        expect(screen.getByText('Flying taxis')).toBeInTheDocument()
      })
    })

    it('offers no one-click date when none suits both texts', async () => {
      await renderInReviewState({ ...generatedData, rulesDeadlineMismatch: '2026-12-31T23:59:59.999Z', suggestedDeadline: null })
      expect(screen.queryByRole('button', { name: /Set the resolution date/ })).not.toBeInTheDocument()
    })

    it('shows no mismatch warning when claimDeadlineMismatch is absent or null', async () => {
      await renderInReviewState({ ...generatedData, claimDeadlineMismatch: null })

      expect(screen.queryByText(/Claim\/date mismatch/)).not.toBeInTheDocument()
    })

    it('surfaces a mismatch introduced by editing the claim text to name a conflicting date', async () => {
      await renderInReviewState({ ...generatedData, claimDeadlineMismatch: null })
      expect(screen.queryByText(/Claim\/date mismatch/)).not.toBeInTheDocument()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })
      fireEvent.change(screen.getByLabelText('Claim text'), {
        target: { value: 'Bitcoin will reach $100k by June 15, 2027' },
      })
      await act(async () => {
        fireEvent.click(screen.getByText('Save Changes'))
      })

      // generatedData's resolveByDatetime (2026-12-31) still disagrees with the
      // newly-typed June 2027 date — the edit must not silently keep the stale
      // (null) flag from generation.
      expect(screen.getByText('Claim/date mismatch: Jun 15, 2027')).toBeInTheDocument()
    })

    it('clears the mismatch warning once the author edits the date to agree with the claim text', async () => {
      await renderInReviewState({
        ...generatedData,
        claimText: 'Israel will hold Knesset elections by June 15, 2027',
        resolveByDatetime: '2027-12-31T23:59:59Z',
        claimDeadlineMismatch: '2027-06-15T23:59:59.999Z',
      })
      expect(screen.getByText('Claim/date mismatch: Jun 15, 2027')).toBeInTheDocument()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })
      const dateInput = screen.getByDisplayValue('31/12/2027') as HTMLInputElement
      fireEvent.change(dateInput, { target: { value: '15/06/2027' } })
      await act(async () => {
        fireEvent.click(screen.getByText('Save Changes'))
      })

      expect(screen.queryByText(/Claim\/date mismatch/)).not.toBeInTheDocument()
    })

    const publishAndReadCreateBody = async () => {
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'new-id' }), { status: 201 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'new-id', status: 'ACTIVE' }), { status: 200 }))
      await act(async () => {
        fireEvent.click(screen.getByText('Confirm & Publish'))
      })
      await vi.waitFor(() => {
        expect(mockRouter.push).toHaveBeenCalled()
      })
      const createCall = vi.mocked(globalThis.fetch).mock.calls[1]
      return JSON.parse(createCall[1]?.body as string)
    }

    it('drops the probability suggestion once the author edits the claim text (#1784)', async () => {
      await renderInReviewState({ ...generatedData, probabilitySuggestion: 0, probabilityReasoning: 'Only 7 exist' })
      expect(screen.getByText('0%')).toBeInTheDocument()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })
      fireEvent.change(screen.getByLabelText('Claim text'), {
        target: { value: 'Bitcoin will reach $150k' },
      })
      await act(async () => {
        fireEvent.click(screen.getByText('Save Changes'))
      })

      expect(screen.queryByText('0%')).not.toBeInTheDocument()
      expect(screen.queryByText('Only 7 exist')).not.toBeInTheDocument()
      expect(screen.getByText('Guess chances')).toBeInTheDocument()
      const body = await publishAndReadCreateBody()
      expect(body.confidence).toBeUndefined()
    })

    it('model abstain: fixed heading, the model reasoning kept underneath as what is missing (#1806)', async () => {
      await renderInReviewState({
        ...generatedData,
        probabilitySuggestion: null,
        probabilityReasoning: 'not enough information',
      })
      const box = screen.getByTestId('guess-abstained')
      expect(box).toHaveTextContent(messages.expressForecast.guessAbstainTitle)
      expect(box).toHaveTextContent(`${messages.expressForecast.guessAbstainMissing} not enough information`)
      expect(screen.getByText('Guess chances')).toBeInTheDocument()
    })

    // daatan#2195: publishing mid-guess left a phone stuck on /create.
    it('blocks Confirm & Publish while a guess is in flight, then applies the guess', async () => {
      await renderInReviewState({ ...generatedData, probabilitySuggestion: null, probabilityReasoning: '' })

      let resolveGuess!: (r: Response) => void
      vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
        String(url).includes('/express/guess')
          ? new Promise<Response>(res => { resolveGuess = res })
          : Promise.resolve(new Response('{}', { status: 200 })),
      )

      await act(async () => { fireEvent.click(screen.getByText('Guess chances')) })
      const waiting = screen.getByText(messages.expressForecast.waitForGuess).closest('button')!
      expect(waiting).toBeDisabled()

      await act(async () => {
        resolveGuess(new Response(JSON.stringify({ probability: 42, reasoning: 'Coin flip-ish' }), { status: 200 }))
      })
      expect(await screen.findByText('42%')).toBeInTheDocument()
      expect(screen.getByText('Confirm & Publish').closest('button')).not.toBeDisabled()
    })

    it('Start over aborts an in-flight guess without showing an error (#2195)', async () => {
      await renderInReviewState({ ...generatedData, probabilitySuggestion: null, probabilityReasoning: '' })

      let guessSignal: AbortSignal | undefined
      vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
        if (!String(url).includes('/express/guess')) return Promise.resolve(new Response('{}', { status: 200 }))
        guessSignal = init?.signal ?? undefined
        return new Promise<Response>((_, reject) => {
          guessSignal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        })
      })

      await act(async () => { fireEvent.click(screen.getByText('Guess chances')) })
      expect(guessSignal?.aborted).toBe(false)

      await act(async () => { fireEvent.click(screen.getAllByText(messages.expressForecast.startOver)[0]) })
      expect(guessSignal?.aborted).toBe(true)
      expect(screen.queryByText(messages.expressForecast.guessError)).not.toBeInTheDocument()
    })

    it('offers Start over at the top of the review screen too, not only below the fold (#2195)', async () => {
      await renderInReviewState()
      const buttons = screen.getAllByRole('button', { name: messages.expressForecast.startOver })
      expect(buttons).toHaveLength(2)
      expect(buttons[0]).not.toBeDisabled()
    })

    // daatan#2195 (Andrey): with cacheComponents, Next keeps /create alive in a hidden
    // <Activity> after the publish redirect; going back must not restore the published
    // review stuck on "Publishing…".
    it('resets to an empty input step when shown again after a successful publish (#2195)', async () => {
      const streamBody = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ stage: 'complete', data: generatedData }) + '\n'))
          controller.close()
        },
      })
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(streamBody, { status: 200 }))
      const tree = (mode: 'visible' | 'hidden') => (
        <CapabilitiesProvider value={NO_MARKETS}>
          <NextIntlClientProvider locale="en" messages={messages}>
            <Activity mode={mode}><ExpressForecastClient userId="test-user" /></Activity>
          </NextIntlClientProvider>
        </CapabilitiesProvider>
      )
      const { rerender } = render(tree('visible'))
      fireEvent.change(screen.getByPlaceholderText(/Describe your event OR paste/), {
        target: { value: 'Bitcoin will reach $100k this year' },
      })
      await act(async () => { fireEvent.click(screen.getByText('Generate Forecast')) })
      await screen.findByText('Confirm & Publish', {}, { timeout: 3000 })

      await publishAndReadCreateBody()
      expect(screen.getByText(messages.expressForecast.publishingProgress)).toBeInTheDocument()

      await act(async () => { rerender(tree('hidden')) })
      await act(async () => { rerender(tree('visible')) })

      expect(screen.queryByText(messages.expressForecast.publishingProgress)).not.toBeInTheDocument()
      expect(screen.queryByText('Confirm & Publish')).not.toBeInTheDocument()
      expect(screen.getByPlaceholderText(/Describe your event OR paste/)).toHaveValue('')
    })

    it('never asked: shows the hint, not the abstain heading (#1806)', async () => {
      await renderInReviewState({ ...generatedData, probabilitySuggestion: null, probabilityReasoning: '' })
      expect(screen.queryByTestId('guess-abstained')).not.toBeInTheDocument()
      expect(screen.getByText(messages.expressForecast.probabilityHint)).toBeInTheDocument()
    })

    it('keeps the probability suggestion when an edit leaves the claim text unchanged', async () => {
      await renderInReviewState()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^edit$/i }))
      })
      await act(async () => {
        fireEvent.click(screen.getByText('Save Changes'))
      })

      expect(screen.getByText('60%')).toBeInTheDocument()
      const body = await publishAndReadCreateBody()
      expect(body.confidence).toBe(60)
    })

    it('reverts button when publish API fails', async () => {
      await renderInReviewState()

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
      )

      await act(async () => {
        fireEvent.click(screen.getByText('Confirm & Publish'))
      })

      // Button should revert from "Publishing..." back to normal after failure
      await vi.waitFor(() => {
        expect(screen.getByText('Confirm & Publish')).toBeInTheDocument()
      })
      expect(screen.queryByText('Publishing...')).not.toBeInTheDocument()
    })
  })
})

describe('localizedValidationError (#1787)', () => {
  const t = (key: string, values?: Record<string, string | number>) => `${key}${values ? JSON.stringify(values) : ''}`

  it('maps a tags issue to the tags message', () => {
    expect(localizedValidationError({ details: [{ path: ['tags'] }] }, t)).toBe('validationTags{"max":5}')
  })

  it('names a known field via its localized label', () => {
    expect(localizedValidationError({ details: [{ path: ['resolutionRules'] }] }, t))
      .toBe('validationField{"field":"resolutionRules"}')
  })

  it('falls back to the generic message for an unknown field', () => {
    expect(localizedValidationError({ details: [{ path: ['newsAnchorUrl'] }] }, t)).toBe('validationGeneric')
  })

  it('returns null when there are no field details (non-Zod 400)', () => {
    expect(localizedValidationError({}, t)).toBeNull()
    expect(localizedValidationError(null, t)).toBeNull()
  })
})

describe('ExpressForecastClient market suggestion (daatan#2069)', () => {
  const WITH_MARKETS = { ...NO_MARKETS, externalMarkets: true }
  const data: GeneratedPrediction = {
    claimText: 'Bitcoin will reach $100k by the end of 2026',
    resolveByDatetime: '2026-12-31T23:59:59Z',
    detailsText: 'Context',
    tags: ['Crypto'],
    resolutionRules: 'Resolved by CoinMarketCap closing price on Dec 31',
    outcomeType: 'BINARY',
    options: [],
    probabilitySuggestion: 60,
    probabilityReasoning: 'Momentum',
    newsAnchor: { url: 'https://example.com', title: 'Bitcoin News', snippet: 'x' },
    additionalLinks: [],
  }
  const match = {
    externalMarketId: 'mkt-1',
    provider: 'POLYMARKET',
    providerLabel: 'Polymarket',
    question: 'Will Bitcoin reach $100,000 at any point before January 1, 2027, according to the Binance BTC/USDT 1-minute candle high?',
    yesProbability: 42,
    url: 'https://polymarket.com/event/btc-100k',
    score: 88,
  }

  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    mockRouter.push.mockClear()
  })

  const streamOf = (d: GeneratedPrediction) => new Response(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(JSON.stringify({ stage: 'complete', data: d }) + '\n'))
      c.close()
    },
  }), { status: 200 })

  const generate = async (d: GeneratedPrediction, suggest: unknown) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(streamOf(d))
      .mockResolvedValueOnce(new Response(JSON.stringify(suggest), { status: 200 }))
    renderWithIntl(<ExpressForecastClient userId="u" />, WITH_MARKETS)
    fireEvent.change(screen.getByPlaceholderText(/Describe your event OR paste/), { target: { value: 'Bitcoin 100k' } })
    await act(async () => { fireEvent.click(screen.getByText('Generate Forecast')) })
    await screen.findByText('Confirm & Publish', {}, { timeout: 3000 })
    return fetchSpy
  }

  it('offers a high-similarity market with its full question, opening the market in a new tab', async () => {
    const fetchSpy = await generate(data, { match })

    const card = await screen.findByTestId('market-suggestion')
    expect(card).toHaveTextContent(match.question)
    const link = screen.getByText(match.question).closest('a')
    expect(link).toHaveAttribute('href', match.url)
    expect(link).toHaveAttribute('target', '_blank')
    expect(card).toHaveTextContent(/rarely ask exactly the same question/)

    const suggestCall = fetchSpy.mock.calls[1]
    expect(suggestCall[0]).toBe('/api/forecasts/suggest-market')
    expect(JSON.parse(suggestCall[1]?.body as string)).toEqual({
      claimText: data.claimText,
      deadline: '2026-12-31T23:59:59.000Z',
    })
  })

  it('links the suggested market on publish when the author accepts it', async () => {
    const fetchSpy = await generate(data, { match })
    await screen.findByTestId('market-suggestion')

    await act(async () => { fireEvent.click(screen.getByText('Link this market')) })
    expect(screen.queryByTestId('market-suggestion')).not.toBeInTheDocument()
    expect(screen.getByText('Linked Market')).toBeInTheDocument()

    fetchSpy
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'p1' }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'p1' }), { status: 200 }))
    await act(async () => { fireEvent.click(screen.getByText('Confirm & Publish')) })
    await vi.waitFor(() => expect(mockRouter.push).toHaveBeenCalled())

    const create = fetchSpy.mock.calls.find(c => c[0] === '/api/forecasts')
    expect(JSON.parse(create?.[1]?.body as string).externalMarketId).toBe('mkt-1')
  })

  it('does not ask for a suggestion when the input already linked a market', async () => {
    const fetchSpy = await generate(
      { ...data, externalMarketId: 'pasted', market: { provider: 'POLYMARKET', providerLabel: 'Polymarket', question: 'Q?', url: 'https://polymarket.com/event/q', probability: 30 } },
      { match },
    )
    expect(fetchSpy.mock.calls.some(c => c[0] === '/api/forecasts/suggest-market')).toBe(false)
    expect(screen.queryByTestId('market-suggestion')).not.toBeInTheDocument()
  })
})

// daatan#2388: the flow's transitions, pinned before the state moved into a reducer.
// Tests marked "pins current behaviour" record what the flow does today, not what it
// should do; changing one of those is a behaviour change, not a refactor.
describe('ExpressForecastClient flow transitions (#2388)', () => {
  const ef = messages.expressForecast
  const GENERATE = '/api/forecasts/express/generate'
  const GUESS = '/api/forecasts/express/guess'
  const DEFINEDNESS = '/api/forecasts/express/definedness'
  const SUGGEST = '/api/forecasts/suggest-market'
  const draft: GeneratedPrediction = {
    claimText: 'Bitcoin will reach $100k',
    resolveByDatetime: '2026-12-31T23:59:59Z',
    detailsText: 'Context about Bitcoin',
    tags: ['Crypto'],
    resolutionRules: 'Resolved by CoinMarketCap',
    outcomeType: 'BINARY',
    options: [],
    probabilitySuggestion: null,
    probabilityReasoning: '',
    newsAnchor: { url: 'https://example.com', title: 'Bitcoin News', snippet: 'x' },
    additionalLinks: [],
  }
  const unclear = {
    verdict: 'unclear' as const,
    enforced: true,
    term: 'reach',
    question: 'Reach at any moment, or close above?',
    options: ['Bitcoin trades above $100k at any moment', 'Bitcoin closes a day above $100k'],
  }

  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    mockRouter.push.mockClear()
  })

  const streamOf = (...events: unknown[]) => new Response(new ReadableStream({
    start(c) {
      for (const e of events) c.enqueue(new TextEncoder().encode(JSON.stringify(e) + '\n'))
      c.close()
    },
  }), { status: 200 })
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  const complete = (data: GeneratedPrediction) => () => streamOf({ stage: 'complete', data })
  const pending = () => {
    const p: { resolve: (r: Response) => void; reply: () => Promise<Response> } = {
      resolve: () => {},
      reply: () => new Promise<Response>(res => { p.resolve = res }),
    }
    return p
  }
  // Replies by exact URL, in order; anything else (e.g. the similar-forecasts lookup)
  // gets an empty 200, so it can neither take a queued reply nor reach the network.
  const fakeFetch = (routes: Record<string, Array<() => Response | Promise<Response>>>) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const next = routes[String(url)]?.shift()
      return Promise.resolve(next ? next() : new Response('{}'))
    })
  type FetchSpy = ReturnType<typeof fakeFetch>
  const callsTo = (spy: FetchSpy, url: string) => spy.mock.calls.filter(c => String(c[0]) === url)
  const bodyOf = (call: unknown[] | undefined) => JSON.parse((call?.[1] as RequestInit).body as string)
  const input = () => screen.getByPlaceholderText(/Describe your event OR paste/) as HTMLTextAreaElement
  const generate = async (text = 'Bitcoin will hit 100k') => {
    fireEvent.change(input(), { target: { value: text } })
    await act(async () => { fireEvent.click(screen.getByText('Generate Forecast')) })
  }
  const publishButton = () => screen.getByText(/Confirm & Publish|Publish anyway|Waiting for the probability guess|Choose a version first/).closest('button')!

  describe('error step', () => {
    it('no articles: shows the search hints and a skip-sources retry; Try again keeps the input', async () => {
      fakeFetch({ [GENERATE]: [() => streamOf({
        stage: 'error', error: 'NO_ARTICLES_FOUND', message: 'Nothing found',
        details: { searchedFor: 'btc 100k', isUrl: true, isNonLatin: true },
      })] })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()

      expect(await screen.findByText(ef.errorTitle)).toBeInTheDocument()
      expect(screen.getByText('Nothing found')).toBeInTheDocument()
      expect(screen.getByText('btc 100k')).toBeInTheDocument()
      expect(screen.getByText(ef.hintTryEnglish)).toBeInTheDocument()
      expect(screen.getByText(ef.hintUrlFailed)).toBeInTheDocument()
      expect(screen.getByText(ef.skipSourcesAndRetry)).toBeInTheDocument()

      await act(async () => { fireEvent.click(screen.getByText(ef.tryAgain)) })
      expect(input().value).toBe('Bitcoin will hit 100k')
      expect(screen.queryByText('Nothing found')).not.toBeInTheDocument()
    })

    it.each<[string, Record<string, unknown>, string]>([
      ['offensive input', { stage: 'error', error: 'OFFENSIVE_INPUT', message: 'Moderation: insult' }, 'Moderation: insult'],
      ['a moderation-prefixed failure', { stage: 'error', error: 'GENERATION_FAILED', message: 'OFFENSIVE_INPUT: slur' }, 'Moderation: slur'],
      ['a generic failure', { stage: 'error', error: 'GENERATION_FAILED', message: 'Failed: timeout' }, 'Failed: timeout'],
      ['a failure without a message', { stage: 'error', error: 'GENERATION_FAILED' }, ef.failedGenerate],
    ])('%s: shows the message and only Try again', async (_label, event, shown) => {
      fakeFetch({ [GENERATE]: [() => streamOf(event)] })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()

      expect(await screen.findByText(shown)).toBeInTheDocument()
      expect(screen.getByText(ef.tryAgain)).toBeInTheDocument()
      expect(screen.queryByText(ef.skipSourcesAndRetry)).not.toBeInTheDocument()
    })

    it('a non-OK response or a network failure lands on the error step', async () => {
      fakeFetch({ [GENERATE]: [
        () => new Response('nope', { status: 500 }),
        () => Promise.reject(new Error('offline')),
      ] })
      renderWithIntl(<ExpressForecastClient userId="u" />)

      await generate()
      expect(await screen.findByText(ef.failedGenerate)).toBeInTheDocument()

      await act(async () => { fireEvent.click(screen.getByText(ef.tryAgain)) })
      await generate()
      expect(await screen.findByText('offline')).toBeInTheDocument()
    })

    it('a stream that errors after progress shows the error step, not the stepper', async () => {
      fakeFetch({ [GENERATE]: [() => streamOf(
        { stage: 'searching', data: { message: 'Looking…' } },
        { stage: 'found_articles', data: { count: 3, sources: 'A, B' } },
        { stage: 'error', error: 'GENERATION_FAILED', message: 'Failed: late' },
      )] })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()

      expect(await screen.findByText('Failed: late')).toBeInTheDocument()
      expect(screen.queryByText('Searching for articles')).not.toBeInTheDocument()
    })
  })

  // daatan#2405: the retry used to read skipSources from the render the click happened
  // in, so it still asked for sources.
  it('Create without sources: the retry asks for a draft without sources; the choice sticks for the next run', async () => {
    const fetchSpy = fakeFetch({ [GENERATE]: [
      () => streamOf({
        stage: 'error', error: 'NO_ARTICLES_FOUND', message: 'Nothing found',
        details: { searchedFor: 'x', isUrl: false, isNonLatin: false },
      }),
      complete(draft),
      complete(draft),
    ] })
    renderWithIntl(<ExpressForecastClient userId="u" />)
    await generate()
    await act(async () => { fireEvent.click(await screen.findByText(ef.skipSourcesAndRetry)) })
    await screen.findByText('Confirm & Publish')

    const runs = callsTo(fetchSpy, GENERATE)
    expect(bodyOf(runs[0])).toEqual({ userInput: 'Bitcoin will hit 100k', skipSources: false })
    expect(bodyOf(runs[1])).toEqual({ userInput: 'Bitcoin will hit 100k', skipSources: true })

    await act(async () => { fireEvent.click(screen.getAllByText(ef.startOver)[0]) })
    expect(screen.getByRole('checkbox')).toBeChecked()
    await act(async () => { fireEvent.click(screen.getByText('Generate Forecast')) })
    await screen.findByText('Confirm & Publish')
    expect(bodyOf(callsTo(fetchSpy, GENERATE)[2]).skipSources).toBe(true)
  })

  // daatan#2405: a delayed generate used to read the input from the render the click
  // happened in, so the draft came from the original input and the edits were lost.
  it('Rewrite with AI: re-generates from the edited claim, which is left in the input box', async () => {
    const fetchSpy = fakeFetch({ [GENERATE]: [complete(draft), complete({ ...draft, claimText: 'Second draft' })] })
    renderWithIntl(<ExpressForecastClient userId="u" />)
    await generate('original user input')
    await screen.findByText('Confirm & Publish')

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^edit$/i })) })
    fireEvent.change(screen.getByLabelText('Claim text'), { target: { value: 'Edited claim text' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: ef.rewriteWithAi })) })

    expect(await screen.findByText('Second draft')).toBeInTheDocument()
    expect(bodyOf(callsTo(fetchSpy, GENERATE)[1])).toEqual({ userInput: 'Edited claim text', skipSources: false })
    expect(screen.queryByText(ef.saveChanges)).not.toBeInTheDocument()

    await act(async () => { fireEvent.click(screen.getAllByText(ef.startOver)[0]) })
    expect(input().value).toBe('Edited claim text')
  })

  it('Cancel discards the edits, and Edit starts again from the shown draft', async () => {
    fakeFetch({ [GENERATE]: [complete(draft)] })
    renderWithIntl(<ExpressForecastClient userId="u" />)
    await generate()
    await screen.findByText('Confirm & Publish')

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^edit$/i })) })
    fireEvent.change(screen.getByLabelText('Claim text'), { target: { value: 'Never saved' } })
    await act(async () => { fireEvent.click(screen.getByText(ef.cancel)) })

    expect(screen.getByText(draft.claimText)).toBeInTheDocument()
    expect(screen.queryByText('Never saved')).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^edit$/i })) })
    expect(screen.getByLabelText('Claim text')).toHaveValue(draft.claimText)
  })

  it('Start over keeps the typed input, the skip-sources choice and the visibility choice', async () => {
    const fetchSpy = fakeFetch({ [GENERATE]: [complete(draft), complete(draft)] })
    renderWithIntl(<ExpressForecastClient userId="u" />)
    fireEvent.click(screen.getByRole('checkbox'))
    await generate()
    await screen.findByText('Confirm & Publish')
    expect(bodyOf(callsTo(fetchSpy, GENERATE)[0]).skipSources).toBe(true)
    await act(async () => { fireEvent.click(screen.getByText(/Public — visible in the feed/)) })

    await act(async () => { fireEvent.click(screen.getAllByText(ef.startOver)[0]) })
    expect(input().value).toBe('Bitcoin will hit 100k')
    expect(screen.getByRole('checkbox')).toBeChecked()

    await act(async () => { fireEvent.click(screen.getByText('Generate Forecast')) })
    await screen.findByText('Confirm & Publish')
    expect(screen.getByText(ef.visibilityUnlisted)).toBeInTheDocument()
  })

  it('a resolution date in the past is refused on the review screen without calling the API', async () => {
    const fetchSpy = fakeFetch({ [GENERATE]: [complete({ ...draft, resolveByDatetime: '2020-01-01T00:00:00Z' })] })
    renderWithIntl(<ExpressForecastClient userId="u" />)
    await generate()
    await act(async () => { fireEvent.click(await screen.findByText('Confirm & Publish')) })

    expect(screen.getByText(ef.resolutionDateFutureError)).toBeInTheDocument()
    expect(callsTo(fetchSpy, '/api/forecasts')).toHaveLength(0)
  })

  describe('market suggestion across a Regenerate (daatan#2069)', () => {
    const match = {
      externalMarketId: 'm1', provider: 'POLYMARKET', providerLabel: 'Polymarket',
      question: 'Old market question?', yesProbability: 40, url: 'https://polymarket.com/x', score: 90,
    }

    // daatan#2405: the old draft's suggestion used to stay on a new draft with no match of its own.
    it('Regenerate re-runs the same input and drops the previous draft\'s market suggestion', async () => {
      const fetchSpy = fakeFetch({
        [GENERATE]: [complete(draft), complete({ ...draft, claimText: 'Second draft' }), complete(draft)],
        [SUGGEST]: [() => json({ match }), () => json({ match: null }), () => json({ match: null })],
      })
      renderWithIntl(<ExpressForecastClient userId="u" />, { ...NO_MARKETS, externalMarkets: true })
      await generate()
      await screen.findByText('Old market question?')

      await act(async () => { fireEvent.click(screen.getByTitle(ef.regenerate)) })
      expect(await screen.findByText('Second draft')).toBeInTheDocument()
      await vi.waitFor(() => expect(callsTo(fetchSpy, SUGGEST)).toHaveLength(2))
      expect(bodyOf(callsTo(fetchSpy, GENERATE)[1])).toEqual({ userInput: 'Bitcoin will hit 100k', skipSources: false })
      expect(screen.queryByText('Old market question?')).not.toBeInTheDocument()

      await act(async () => { fireEvent.click(screen.getAllByText(ef.startOver)[0]) })
      await act(async () => { fireEvent.click(screen.getByText('Generate Forecast')) })
      await screen.findByText('Confirm & Publish')
      expect(screen.queryByText('Old market question?')).not.toBeInTheDocument()
    })

    it('a lookup for the old draft that lands while the new one is generating is dropped', async () => {
      const oldLookup = pending()
      const secondRun = pending()
      const fetchSpy = fakeFetch({
        [GENERATE]: [complete(draft), secondRun.reply],
        [SUGGEST]: [oldLookup.reply, () => json({ match: null })],
      })
      renderWithIntl(<ExpressForecastClient userId="u" />, { ...NO_MARKETS, externalMarkets: true })
      await generate()
      await screen.findByText('Confirm & Publish')

      await act(async () => { fireEvent.click(screen.getByTitle(ef.regenerate)) })
      await act(async () => { oldLookup.resolve(json({ match })) })
      await act(async () => { secondRun.resolve(streamOf({ stage: 'complete', data: { ...draft, claimText: 'Second draft' } })) })

      expect(await screen.findByText('Second draft')).toBeInTheDocument()
      await vi.waitFor(() => expect(callsTo(fetchSpy, SUGGEST)).toHaveLength(2))
      expect(screen.queryByText('Old market question?')).not.toBeInTheDocument()
    })
  })

  describe('guess in flight (#2195)', () => {
    // daatan#2427: Publish used to wait for a guess the new draft would discard. The
    // claim is kept word for word here, so only the abort keeps the old estimate out.
    it('is cancelled by a Regenerate: the new draft is publishable at once and no old estimate lands', async () => {
      const guess = pending()
      const fetchSpy = fakeFetch({
        [GENERATE]: [complete(draft), complete({ ...draft, detailsText: 'Second context' })],
        [GUESS]: [guess.reply],
      })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()
      await screen.findByText('Confirm & Publish')

      await act(async () => { fireEvent.click(screen.getByText(ef.guessChances)) })
      await act(async () => { fireEvent.click(screen.getByTitle(ef.regenerate)) })
      await screen.findByText('Second context')
      expect((callsTo(fetchSpy, GUESS)[0][1] as RequestInit).signal?.aborted).toBe(true)
      expect(publishButton()).not.toBeDisabled()

      await act(async () => { guess.resolve(json({ probability: 42, reasoning: 'Coin flip' })) })
      expect(screen.getByText(ef.guessChances)).toBeInTheDocument()
      expect(screen.queryByText('42%')).not.toBeInTheDocument()
    })

    // daatan#2405: Edit used to snapshot the whole draft, so Save dropped a guess that landed mid-edit.
    it('a guess that lands mid-edit is kept by a Save that leaves the claim unchanged', async () => {
      const guess = pending()
      fakeFetch({ [GENERATE]: [complete(draft)], [GUESS]: [guess.reply] })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()
      await screen.findByText('Confirm & Publish')

      await act(async () => { fireEvent.click(screen.getByText(ef.guessChances)) })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^edit$/i })) })
      fireEvent.change(screen.getByLabelText('Context'), { target: { value: 'More context' } })
      await act(async () => { guess.resolve(json({ probability: 42, reasoning: 'Coin flip' })) })
      await act(async () => { fireEvent.click(screen.getByText(ef.saveChanges)) })

      expect(screen.getByText('42%')).toBeInTheDocument()
      expect(screen.getByText('More context')).toBeInTheDocument()
      expect(publishButton()).not.toBeDisabled()
    })

    it('a guess that lands mid-edit is dropped by a Save that changes the claim (#1784)', async () => {
      const guess = pending()
      fakeFetch({ [GENERATE]: [complete(draft)], [GUESS]: [guess.reply] })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()
      await screen.findByText('Confirm & Publish')

      await act(async () => { fireEvent.click(screen.getByText(ef.guessChances)) })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^edit$/i })) })
      fireEvent.change(screen.getByLabelText('Claim text'), { target: { value: 'Bitcoin closes a day above $100k' } })
      await act(async () => { guess.resolve(json({ probability: 42, reasoning: 'Coin flip' })) })
      await act(async () => { fireEvent.click(screen.getByText(ef.saveChanges)) })

      expect(screen.getByText('Bitcoin closes a day above $100k')).toBeInTheDocument()
      expect(screen.getByText(ef.guessChances)).toBeInTheDocument()
      expect(screen.queryByText('42%')).not.toBeInTheDocument()
    })

    it('a failed guess shows the guess error on the review screen and frees Publish', async () => {
      fakeFetch({ [GENERATE]: [complete(draft)], [GUESS]: [() => new Response('{}', { status: 500 })] })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()
      await screen.findByText('Confirm & Publish')

      await act(async () => { fireEvent.click(screen.getByText(ef.guessChances)) })

      expect(await screen.findByRole('alert')).toHaveTextContent(ef.guessError)
      expect(publishButton()).not.toBeDisabled()
    })
  })

  describe('rules-strength hint (#1885)', () => {
    const weaker = {
      verdict: 'weaker' as const,
      kind: 'announcement',
      yesTrigger: 'CoinMarketCap announces a $100k print',
      fixedRules: 'Resolved YES if CoinMarketCap shows a daily close above $100k',
    }

    it('names the weaker event, leaves Publish enabled, and swaps in the stricter rules on one click', async () => {
      const fetchSpy = fakeFetch({
        [GENERATE]: [complete({ ...draft, rulesStrength: weaker })],
        '/api/forecasts': [() => json({ id: 'p1' }, 201)],
        '/api/forecasts/p1/publish': [() => json({ id: 'p1' })],
      })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()
      await screen.findByText(ef.rulesStrengthTitle)
      expect(screen.getByText(ef.rulesStrengthYesTrigger.replace('{trigger}', weaker.yesTrigger))).toBeInTheDocument()
      expect(screen.getByText(weaker.fixedRules)).toBeInTheDocument()
      expect(publishButton()).not.toBeDisabled()

      await act(async () => { fireEvent.click(screen.getByText(ef.rulesStrengthUseStricter)) })
      expect(screen.queryByText(ef.rulesStrengthTitle)).not.toBeInTheDocument()
      expect(screen.getByText(weaker.fixedRules)).toBeInTheDocument()
      expect(screen.queryByText(draft.resolutionRules)).not.toBeInTheDocument()

      await act(async () => { fireEvent.click(publishButton()) })
      await vi.waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/forecasts/p1?newly_created=true'))
      expect(bodyOf(callsTo(fetchSpy, '/api/forecasts')[0]).resolutionRules).toBe(weaker.fixedRules)
    })

    it('keeping the rules publishes them unchanged', async () => {
      const fetchSpy = fakeFetch({
        [GENERATE]: [complete({ ...draft, rulesStrength: weaker })],
        '/api/forecasts': [() => json({ id: 'p1' }, 201)],
        '/api/forecasts/p1/publish': [() => json({ id: 'p1' })],
      })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()
      await screen.findByText(ef.rulesStrengthTitle)

      await act(async () => { fireEvent.click(publishButton()) })
      await vi.waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/forecasts/p1?newly_created=true'))
      expect(bodyOf(callsTo(fetchSpy, '/api/forecasts')[0]).resolutionRules).toBe(draft.resolutionRules)
    })

    it('shows no hint for rules the judge passed', async () => {
      fakeFetch({ [GENERATE]: [complete({ ...draft, rulesStrength: { ...weaker, verdict: 'ok', fixedRules: '' } })] })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()
      await screen.findByText(draft.claimText)
      expect(screen.queryByText(ef.rulesStrengthTitle)).not.toBeInTheDocument()
    })
  })

  it('#2586: a month without a year says which date was taken and re-drafts with the other year in one click', async () => {
    const june: GeneratedPrediction = {
      ...draft, resolveByDatetime: '2027-06-30T23:59:59Z', dateBasis: 'assumed', isDefaultHorizonDate: false,
      assumedYear: { month: 5, otherYear: 2028 },
    }
    const fetchSpy = fakeFetch({
      [GENERATE]: [complete(june), complete({ ...june, resolveByDatetime: '2028-06-30T23:59:59Z', dateBasis: 'explicit_in_claim', assumedYear: null })],
    })
    renderWithIntl(<ExpressForecastClient userId="u" />)
    await generate('Bitcoin will hit 100k till June')

    expect(await screen.findByText("You didn't name a year, so we took Jun 30, 2027")).toBeInTheDocument()
    // One notice about the date, not two.
    expect(screen.queryByText(ef.dateBasisWarningTitle)).not.toBeInTheDocument()

    await act(async () => { fireEvent.click(screen.getByText('I meant June 2028')) })
    await vi.waitFor(() => expect(callsTo(fetchSpy, GENERATE)).toHaveLength(2))
    expect(bodyOf(callsTo(fetchSpy, GENERATE)[1])).toEqual({ userInput: 'Bitcoin will hit 100k till June (June 2028)', skipSources: false })
    expect(await screen.findByText('Confirm & Publish')).toBeInTheDocument()
    expect(screen.queryByText(/You didn't name a year/)).not.toBeInTheDocument()
  })

  describe('claim definedness (#2166)', () => {
    it('an enforced unclear claim blocks Publish; picking a reading re-drafts from it and allows Publish anyway, logging the override first', async () => {
      const fetchSpy = fakeFetch({
        [GENERATE]: [complete({ ...draft, definedness: unclear }), complete({ ...draft, definedness: unclear })],
        [DEFINEDNESS]: [() => json({})],
        '/api/forecasts': [() => json({ id: 'p1' }, 201)],
        '/api/forecasts/p1/publish': [() => json({ id: 'p1' })],
      })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()
      await screen.findByText(unclear.question)
      expect(screen.getByText(ef.definednessBlockedHint)).toBeInTheDocument()

      // #2584: the button says what is missing and leads to it; it does not publish.
      const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
      expect(publishButton()).toHaveTextContent(ef.definednessChooseFirst)
      await act(async () => { fireEvent.click(publishButton()) })
      expect(scrolled).toHaveBeenCalledTimes(1)
      expect(screen.getByText(unclear.options[0])).toHaveFocus()
      expect(callsTo(fetchSpy, '/api/forecasts')).toHaveLength(0)
      expect(callsTo(fetchSpy, DEFINEDNESS)).toHaveLength(0)

      await act(async () => { fireEvent.click(screen.getByText(unclear.options[0])) })
      expect(await screen.findByText(ef.definednessStillUnclearHint)).toBeInTheDocument()
      expect(bodyOf(callsTo(fetchSpy, GENERATE)[1])).toEqual({ userInput: unclear.options[0], skipSources: false })
      expect(screen.queryByText(unclear.options[1])).not.toBeInTheDocument()
      expect(publishButton()).toHaveTextContent(ef.definednessPublishAnyway)
      expect(publishButton()).not.toBeDisabled()

      await act(async () => { fireEvent.click(publishButton()) })
      await vi.waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/forecasts/p1?newly_created=true'))

      const publishCalls = fetchSpy.mock.calls.map(c => String(c[0]))
        .filter(u => [DEFINEDNESS, '/api/forecasts', '/api/forecasts/p1/publish'].includes(u))
      expect(publishCalls).toEqual([DEFINEDNESS, '/api/forecasts', '/api/forecasts/p1/publish'])
      expect(bodyOf(callsTo(fetchSpy, DEFINEDNESS)[0])).toMatchObject({ kind: 'override', userInput: unclear.options[0], term: 'reach' })
    })

    it('a hand edit is re-checked once; Publish waits for the re-check', async () => {
      const recheck = pending()
      const fetchSpy = fakeFetch({
        [GENERATE]: [complete({ ...draft, definedness: unclear })],
        [DEFINEDNESS]: [recheck.reply],
      })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()
      await screen.findByText(unclear.question)

      await act(async () => { fireEvent.click(screen.getByText(ef.definednessEditMyself)) })
      fireEvent.change(screen.getByLabelText('Claim text'), { target: { value: 'Bitcoin closes a day above $100k' } })
      await act(async () => { fireEvent.click(screen.getByText(ef.saveChanges)) })

      // The banner and the button both say the edit is being checked.
      const rechecking = screen.getAllByText(ef.definednessRechecking)
      expect(rechecking).toHaveLength(2)
      expect(rechecking[1].closest('button')).toBeDisabled()
      expect(bodyOf(callsTo(fetchSpy, DEFINEDNESS)[0])).toEqual({
        kind: 'recheck', userInput: 'Bitcoin will hit 100k',
        claimText: 'Bitcoin closes a day above $100k', resolutionRules: draft.resolutionRules,
      })

      await act(async () => { recheck.resolve(json({ definedness: null })) })
      expect(screen.queryByText(ef.definednessRechecking)).not.toBeInTheDocument()
      expect(screen.queryByText(unclear.question)).not.toBeInTheDocument()
      expect(publishButton()).toHaveTextContent('Confirm & Publish')
      expect(publishButton()).not.toBeDisabled()

      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^edit$/i })) })
      fireEvent.change(screen.getByLabelText('Claim text'), { target: { value: 'Another edit' } })
      await act(async () => { fireEvent.click(screen.getByText(ef.saveChanges)) })
      expect(callsTo(fetchSpy, DEFINEDNESS)).toHaveLength(1)
    })

    // daatan#2405: Edit used to snapshot the whole draft, so Save put back the verdict
    // the re-check had just replaced.
    it('a re-check that lands while the author edits again is kept by the Save', async () => {
      const recheck = pending()
      fakeFetch({
        [GENERATE]: [complete({ ...draft, definedness: unclear })],
        [DEFINEDNESS]: [recheck.reply],
      })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()
      await screen.findByText(unclear.question)

      await act(async () => { fireEvent.click(screen.getByText(ef.definednessEditMyself)) })
      fireEvent.change(screen.getByLabelText('Claim text'), { target: { value: 'Bitcoin closes a day above $100k' } })
      await act(async () => { fireEvent.click(screen.getByText(ef.saveChanges)) })
      expect(screen.getAllByText(ef.definednessRechecking)).not.toHaveLength(0)

      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^edit$/i })) })
      fireEvent.change(screen.getByLabelText('Context'), { target: { value: 'More context' } })
      await act(async () => { recheck.resolve(json({ definedness: null })) })
      await act(async () => { fireEvent.click(screen.getByText(ef.saveChanges)) })

      expect(screen.getByText('More context')).toBeInTheDocument()
      expect(publishButton()).toHaveTextContent('Confirm & Publish')
      expect(publishButton()).not.toBeDisabled()
      expect(screen.queryByText(unclear.question)).not.toBeInTheDocument()
    })

    it('Regenerate gives the author a fresh re-check', async () => {
      fakeFetch({ [GENERATE]: [1, 2, 3].map(() => complete({ ...draft, definedness: unclear })) })
      renderWithIntl(<ExpressForecastClient userId="u" />)
      await generate()
      await act(async () => { fireEvent.click(await screen.findByText(unclear.options[0])) })
      await screen.findByText(ef.definednessStillUnclearHint)

      await act(async () => { fireEvent.click(screen.getByTitle(ef.regenerate)) })
      expect(await screen.findByText(unclear.options[1])).toBeInTheDocument()
      expect(screen.getByText(ef.definednessBlockedHint)).toBeInTheDocument()
      expect(publishButton()).toHaveTextContent(ef.definednessChooseFirst)
    })
  })

  // Every request's exact URL and init: headers, body key order, and which call carries
  // a signal. Pinned before the calls moved into an API client.
  it('wire format: a full create sends exactly these requests, in this order', async () => {
    const edited = 'Bitcoin closes a day above $100k'
    const wired: GeneratedPrediction = {
      ...draft,
      resolveByDatetime: '2030-06-30T12:00:00Z',
      tags: [' Crypto ', 'crypto', 'Markets'],
      additionalLinks: [{ url: 'https://example.com/2', title: 'Second' }],
      definedness: unclear,
    }
    const fetchSpy = fakeFetch({
      [GENERATE]: [complete(wired)],
      [SUGGEST]: [() => json({})],
      [DEFINEDNESS]: [() => json({ definedness: unclear }), () => json({})],
      [GUESS]: [() => json({ probability: 40, reasoning: 'r' })],
      '/api/forecasts': [() => json({ id: 'p1' }, 201)],
      '/api/forecasts/p1/publish': [() => json({ id: 'p1' })],
    })
    renderWithIntl(<ExpressForecastClient userId="u" />, { ...NO_MARKETS, externalMarkets: true })
    await generate()
    await screen.findByText(unclear.question)

    await act(async () => { fireEvent.click(screen.getByText(ef.definednessEditMyself)) })
    fireEvent.change(screen.getByLabelText('Claim text'), { target: { value: edited } })
    await act(async () => { fireEvent.click(screen.getByText(ef.saveChanges)) })
    await vi.waitFor(() => expect(publishButton()).toHaveTextContent(ef.definednessPublishAnyway))

    await act(async () => { fireEvent.click(screen.getByText('Guess chances')) })
    await vi.waitFor(() => expect(publishButton()).not.toBeDisabled())
    await act(async () => { fireEvent.click(publishButton()) })
    await vi.waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/forecasts/p1?newly_created=true'))

    const post = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const requests = fetchSpy.mock.calls.filter(([url]) => !String(url).startsWith('/api/forecasts/similar'))
    expect(requests).toStrictEqual([
      [GENERATE, post({ userInput: 'Bitcoin will hit 100k', skipSources: false })],
      [SUGGEST, post({ claimText: wired.claimText, deadline: '2030-06-30T12:00:00.000Z' })],
      [DEFINEDNESS, post({ kind: 'recheck', userInput: 'Bitcoin will hit 100k', claimText: edited, resolutionRules: wired.resolutionRules })],
      [GUESS, {
        ...post({
          claimText: edited,
          detailsText: wired.detailsText,
          articles: [{ title: 'Bitcoin News', source: 'News', snippet: 'x' }, { title: 'Second', source: 'Related', snippet: '' }],
        }),
        signal: expect.any(AbortSignal),
      }],
      [DEFINEDNESS, post({ kind: 'override', userInput: 'Bitcoin will hit 100k', claimText: edited, resolutionRules: wired.resolutionRules, term: 'reach' })],
      ['/api/forecasts', post({
        claimText: edited,
        detailsText: wired.detailsText,
        resolutionRules: wired.resolutionRules,
        resolveByDatetime: '2030-06-30T12:00:00Z',
        outcomeType: 'BINARY',
        tags: ['Crypto', 'Markets'],
        newsAnchorUrl: 'https://example.com',
        newsAnchorTitle: 'Bitcoin News',
        isPublic: true,
        confidence: 40,
      })],
      ['/api/forecasts/p1/publish', { method: 'POST' }],
    ])
  })

  it.each<[string, Array<() => Response | Promise<Response>>, Array<() => Response>, string | RegExp]>([
    ['create refused: the route\'s error', [() => json({ error: 'Unauthorized' }, 401)], [], 'Unauthorized'],
    ['create refused over dates: the page\'s own wording (#2762)', [() => json({ error: 'raw', dateConflict: { field: 'rules', date: '2030-01-31T23:59:59.999Z', resolveByDatetime: '2030-06-30T12:00:00.000Z' } }, 400)], [], /^The rules say Jan 31, 2030, but the Resolve By date is Jun 30, 2030/],
    ['create refused without an error', [() => json({}, 500)], [], messages.expressForecast.createFailed],
    ['create body not JSON: the parse error', [() => new Response('Bad gateway', { status: 502 })], [], /is not valid JSON/],
    ['create request failed: its message', [() => Promise.reject(new Error('offline'))], [], 'offline'],
    ['publish refused: the route\'s error', [() => json({ id: 'p1' }, 201)], [() => json({ error: 'Already published' }, 409)], 'Already published'],
    ['publish refused without an error', [() => json({ id: 'p1' }, 201)], [() => json({}, 500)], messages.expressForecast.publishFailed],
  ])('publish failure, %s, is shown and frees the button', async (_, create, publish, message) => {
    fakeFetch({
      [GENERATE]: [complete({ ...draft, resolveByDatetime: '2030-06-30T12:00:00Z' })],
      '/api/forecasts': create,
      '/api/forecasts/p1/publish': publish,
    })
    renderWithIntl(<ExpressForecastClient userId="u" />)
    await generate()
    await act(async () => { fireEvent.click(await screen.findByText('Confirm & Publish')) })
    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(publishButton()).not.toBeDisabled()
    expect(mockRouter.push).not.toHaveBeenCalled()
  })

  it('a refusal over dates offers the date next to it, and the next publish sends it (#2762)', async () => {
    fakeFetch({
      [GENERATE]: [complete({ ...draft, resolveByDatetime: '2030-12-31T23:59:59Z' })],
      '/api/forecasts': [
        () => json({ error: 'raw', dateConflict: { field: 'rules', date: '2030-06-30T23:59:59.999Z', resolveByDatetime: '2030-12-31T23:59:59.000Z', suggestedDate: '2030-06-30T23:59:59.999Z' } }, 400),
        () => json({ id: 'p1' }, 201),
      ],
      '/api/forecasts/p1/publish': [() => json({})],
    })
    renderWithIntl(<ExpressForecastClient userId="u" />)
    await generate()
    await act(async () => { fireEvent.click(await screen.findByText('Confirm & Publish')) })
    fireEvent.click(await screen.findByRole('button', { name: 'Set the resolution date to Jun 30, 2030' }))
    expect(screen.queryByText(/^The rules say/)).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(publishButton()) })
    const bodies = vi.mocked(global.fetch).mock.calls.filter(([u]) => u === '/api/forecasts').map(([, i]) => JSON.parse(String(i!.body)))
    expect(bodies.map(b => b.resolveByDatetime)).toEqual(['2030-12-31T23:59:59Z', '2030-06-30T23:59:59.999Z'])
    expect(mockRouter.push).toHaveBeenCalled()
  })

  it('a stream line split across chunks still lands (#2427)', async () => {
    const line = (e: unknown) => JSON.stringify(e) + '\n'
    const done = line({ stage: 'complete', data: draft })
    fakeFetch({ [GENERATE]: [() => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(done.slice(0, 40)))
        c.enqueue(new TextEncoder().encode(done.slice(40)))
        c.close()
      },
    }), { status: 200 })] })
    renderWithIntl(<ExpressForecastClient userId="u" />)
    await generate()
    expect(await screen.findByText(draft.claimText)).toBeInTheDocument()
  })
})
