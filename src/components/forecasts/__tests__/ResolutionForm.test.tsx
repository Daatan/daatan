import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'
import { render as rtlRender, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import messages from '../../../../messages/en.json'
import { ResolutionForm } from '../ResolutionForm'

const render = (ui: ReactElement) =>
  rtlRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={messages}>
        {children}
      </NextIntlClientProvider>
    ),
  })

const mockFetch = vi.fn()

/** Answer the required "when did the outcome become known" with the shortest choice. */
const answerTime = () => fireEvent.click(screen.getByLabelText(/cannot be established/))

describe('ResolutionForm', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    global.fetch = mockFetch
    localStorage.clear()
  })

  it('renders outcome options and submit button', () => {
    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

    expect(screen.getByText('Correct')).toBeInTheDocument()
    expect(screen.getByText('Wrong')).toBeInTheDocument()
    expect(screen.getByText('Void')).toBeInTheDocument()
    expect(screen.getByText('Unresolvable')).toBeInTheDocument()
    const submitButtons = screen.getAllByRole('button', { name: /Confirm Resolution/i })
    expect(submitButtons.length).toBeGreaterThan(0)
  })

  it('calls resolve API on submit with correct outcome', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) })

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} onResolved={vi.fn()} />)

    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
    fireEvent.click(submitButton)

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith('/api/forecasts/pred-1/resolve', {
        method: 'POST',
        signal: expect.any(AbortSignal),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          outcome: 'correct',
          evidenceLinks: undefined,
          resolutionNote: undefined,
          outcomeTime: { kind: 'unknown' },
        }),
      })
    })
  })

  it('disables submit until an outcome is selected', async () => {
    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

    const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
    expect(submitButton).toBeDisabled()

    fireEvent.click(submitButton)
    expect(mockFetch).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    expect(submitButton).not.toBeDisabled()
  })

  it('calls onResolved callback when resolution succeeds', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) })
    const onResolved = vi.fn()

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} onResolved={onResolved} />)

    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
    fireEvent.click(submitButton)

    await waitFor(() => {
      expect(onResolved).toHaveBeenCalled()
    })
  })

  it('sends selected outcome when different option chosen', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) })

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

    fireEvent.click(screen.getByText('Wrong'))
    answerTime()
    const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
    fireEvent.click(submitButton)

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalled()
      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body)
      expect(callBody.outcome).toBe('wrong')
    })
  })

  it('displays error when API returns non-ok', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: 'Prediction not found' }),
    })

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
    fireEvent.click(submitButton)

    await waitFor(() => {
      expect(screen.getByText('Prediction not found')).toBeInTheDocument()
    })
  })

  const gatewayError = { ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token <') } }
  const resolveAsCorrect = (onResolved?: () => void) => {
    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} onResolved={onResolved} recheckDelaysMs={[0]} />)
    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    fireEvent.click(screen.getAllByRole('button', { name: /Confirm Resolution/i })[0])
  }

  // daatan#2530: the app restarted right after the resolution committed; the form said
  // "Failed to resolve" about a forecast that was already resolved.
  it('reports success when a gateway error hides a resolution that landed', async () => {
    mockFetch.mockResolvedValueOnce(gatewayError)
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'RESOLVED_CORRECT' }) })
    const onResolved = vi.fn()

    resolveAsCorrect(onResolved)

    await waitFor(() => {
      expect(screen.getByText('Forecast resolved as: correct')).toBeInTheDocument()
    })
    expect(mockFetch.mock.calls[1][0]).toBe('/api/forecasts/pred-1')
    expect(onResolved).toHaveBeenCalledTimes(1)
  })

  it('shows the outcome the server holds, not the one just clicked', async () => {
    mockFetch.mockResolvedValueOnce(gatewayError)
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'RESOLVED_WRONG' }) })

    resolveAsCorrect()

    await waitFor(() => {
      expect(screen.getByText('Forecast resolved as: wrong')).toBeInTheDocument()
    })
  })

  it('shows the plain error when a gateway error left the forecast open', async () => {
    mockFetch.mockResolvedValueOnce(gatewayError)
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'ACTIVE' }) })
    const onResolved = vi.fn()

    resolveAsCorrect(onResolved)

    await waitFor(() => {
      expect(screen.getByText('Failed to resolve prediction (HTTP 502)')).toBeInTheDocument()
    })
    expect(onResolved).not.toHaveBeenCalled()
  })

  it('asks for a reload when the server cannot confirm after a gateway error', async () => {
    mockFetch.mockResolvedValueOnce(gatewayError)
    mockFetch.mockResolvedValueOnce(gatewayError)

    resolveAsCorrect()

    await waitFor(() => {
      expect(screen.getByText(/HTTP 502\) and did not confirm the outcome\. Reload the page/)).toBeInTheDocument()
    })
  })

  it('says the forecast is already resolved when the server refuses a stale form', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Prediction cannot be resolved' }) })
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'RESOLVED_CORRECT' }) })
    const onResolved = vi.fn()

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} onResolved={onResolved} />)
    fireEvent.click(screen.getByText('Wrong'))
    answerTime()
    fireEvent.click(screen.getAllByRole('button', { name: /Confirm Resolution/i })[0])

    expect(await screen.findByText('Already resolved as: Correct')).toBeInTheDocument()
    expect(screen.queryByText('Prediction cannot be resolved')).not.toBeInTheDocument()
    expect(onResolved).toHaveBeenCalledTimes(1)
  })

  it('keeps the server error when the refused forecast is still open', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Deadline has not passed' }) })
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'ACTIVE' }) })

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)
    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    fireEvent.click(screen.getAllByRole('button', { name: /Confirm Resolution/i })[0])

    expect(await screen.findByText('Deadline has not passed')).toBeInTheDocument()
  })

  it('replaces the form on return to the tab when the forecast was closed elsewhere', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'RESOLVED_WRONG' }) })
    const onResolved = vi.fn()

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} onResolved={onResolved} />)
    fireEvent(document, new Event('visibilitychange'))

    expect(await screen.findByText('Already resolved as: Wrong')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Confirm Resolution/i })).not.toBeInTheDocument()
    expect(onResolved).toHaveBeenCalledTimes(1)
  })

  // next-auth refetches the session on the same event, so the parent re-renders with a new
  // onResolved while the status request is still on its way.
  it('still replaces the form when the parent re-renders during the status check', async () => {
    let answer!: (value: unknown) => void
    mockFetch.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    const onResolved = vi.fn()

    const { rerender } = render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} onResolved={vi.fn()} />)
    fireEvent(document, new Event('visibilitychange'))
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
    rerender(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} onResolved={onResolved} />)
    answer({ ok: true, json: async () => ({ status: 'RESOLVED_CORRECT' }) })

    expect(await screen.findByText('Already resolved as: Correct')).toBeInTheDocument()
    expect(onResolved).toHaveBeenCalledTimes(1)
  })

  it('keeps the form and what was typed on return to the tab while the forecast is open', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'PENDING' }) })

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)
    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    fireEvent(document, new Event('visibilitychange'))

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]).not.toBeDisabled()
  })

  it('stops spinning with a clear error when the request times out', async () => {
    mockFetch.mockRejectedValueOnce(new DOMException('signal timed out', 'TimeoutError'))

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    fireEvent.click(screen.getAllByRole('button', { name: /Confirm Resolution/i })[0])

    await waitFor(() => {
      expect(screen.getByText(/did not respond in time/)).toBeInTheDocument()
    })
    expect(screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]).not.toBeDisabled()
    expect(mockFetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
  })

  it('shows a reachability error when the network request fails', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    fireEvent.click(screen.getAllByRole('button', { name: /Confirm Resolution/i })[0])

    await waitFor(() => {
      expect(screen.getByText(/Could not reach the server/)).toBeInTheDocument()
    })
  })

  it('includes evidence links when provided', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) })

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    const evidenceTextarea = document.getElementById('evidence') as HTMLTextAreaElement
    fireEvent.change(evidenceTextarea, {
      target: { value: 'https://example.com/1\nhttps://example.com/2' },
    })
    const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
    fireEvent.click(submitButton)

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalled()
      const callBody = JSON.parse(mockFetch.mock.calls[0][1].body)
      expect(callBody.evidenceLinks).toEqual(['https://example.com/1', 'https://example.com/2'])
    })
  })

  it('shows "Searching articles..." during AI research', async () => {
    let resolveResearch!: (value: unknown) => void
    mockFetch.mockReturnValueOnce(
      new Promise((resolve) => { resolveResearch = resolve })
    )

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

    fireEvent.click(screen.getByText('AI Assist'))

    await waitFor(() => {
      expect(screen.getByText('Searching articles...')).toBeInTheDocument()
    })

    await act(async () => {
      resolveResearch({
        ok: true,
        json: async () => ({
          outcome: 'correct',
          reasoning: 'test',
          evidenceLinks: [],
          timings: { searchMs: 5000, llmMs: 8000, totalMs: 13000 },
        }),
      })
    })

    await waitFor(() => {
      expect(screen.getByText('AI Assist')).toBeInTheDocument()
    })
  })

  it('shows "Scoring commitments..." during resolution submit', async () => {
    let resolveSubmit!: (value: unknown) => void
    mockFetch.mockReturnValueOnce(
      new Promise((resolve) => { resolveSubmit = resolve })
    )

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
    fireEvent.click(submitButton)

    await waitFor(() => {
      expect(screen.getByText('Scoring commitments...')).toBeInTheDocument()
    })

    await act(async () => {
      resolveSubmit({ ok: true, json: async () => ({}) })
    })
  })

  it('saves research timings to localStorage after successful AI research', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        outcome: 'correct',
        reasoning: 'test',
        evidenceLinks: [],
        timings: { searchMs: 6000, llmMs: 9000, totalMs: 15000 },
      }),
    })

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

    fireEvent.click(screen.getByText('AI Assist'))

    await waitFor(() => {
      expect(screen.getByText('AI Assist')).toBeInTheDocument()
    })

    const stored = JSON.parse(localStorage.getItem('daatan:research-timings') ?? 'null')
    expect(stored?.searchMs).toBe(6000)
    expect(stored?.llmMs).toBe(9000)
  })

  it('saves resolve-step timings to localStorage after a successful resolution (daatan#1139)', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'pred-1', timings: { scoringMs: 1500, updatingMs: 600 } }),
    })

    render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

    fireEvent.click(screen.getByText('Correct'))
    answerTime()
    const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
    fireEvent.click(submitButton)

    await waitFor(() => {
      expect(screen.getByText(/resolved as: correct/i)).toBeInTheDocument()
    })

    // recordDuration is an EWMA (60% prior default, 40% latest sample), not a
    // raw overwrite — first-ever call blends the measured value into the
    // built-in default (1200/800ms): round(1200*.6 + 1500*.4) = 1320, round(800*.6 + 600*.4) = 720.
    expect(Number(localStorage.getItem('daatan:timing:resolve-scoring'))).toBe(1320)
    expect(Number(localStorage.getItem('daatan:timing:resolve-updating'))).toBe(720)
  })

  // daatan#1479
  describe('stale AI note on a human-flipped outcome', () => {
    const runAiResearch = async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          outcome: 'wrong',
          reasoning: 'The claim cannot be resolved from available evidence.',
          evidenceLinks: [],
        }),
      })
      fireEvent.click(screen.getByText('AI Assist'))
      await waitFor(() => {
        expect(screen.getByText('AI Assist')).toBeInTheDocument()
      })
    }

    it('clears the untouched AI note when the human flips the outcome', async () => {
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)
      await runAiResearch()

      const noteTextarea = document.getElementById('note') as HTMLTextAreaElement
      expect(noteTextarea.value).toBe('The claim cannot be resolved from available evidence.')

      fireEvent.click(screen.getByText('Correct'))
      answerTime()
      expect(noteTextarea.value).toBe('')
    })

    it('keeps the AI note when the human re-selects the AI-suggested outcome', async () => {
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)
      await runAiResearch()

      fireEvent.click(screen.getByText('Wrong'))
      answerTime()
      const noteTextarea = document.getElementById('note') as HTMLTextAreaElement
      expect(noteTextarea.value).toBe('The claim cannot be resolved from available evidence.')
    })

    it('keeps a human-edited note when the outcome is flipped', async () => {
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)
      await runAiResearch()

      const noteTextarea = document.getElementById('note') as HTMLTextAreaElement
      fireEvent.change(noteTextarea, { target: { value: 'My own reasoning.' } })

      fireEvent.click(screen.getByText('Correct'))
      answerTime()
      expect(noteTextarea.value).toBe('My own reasoning.')
    })

    it('does not submit the stale AI note after a flip', async () => {
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)
      await runAiResearch()

      fireEvent.click(screen.getByText('Correct'))
      answerTime()
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) })
      const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
      fireEvent.click(submitButton)

      await waitFor(() => {
        const resolveCall = mockFetch.mock.calls.find(([url]) => url.endsWith('/resolve'))
        const callBody = JSON.parse(resolveCall![1].body)
        expect(callBody.outcome).toBe('correct')
        expect(callBody.resolutionNote).toBeUndefined()
      })
    })
  })

  // daatan#1234 check #2
  describe('pin-acknowledgment gate', () => {
    it('does not show the banner when the outcome agrees with the pin', () => {
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} settled confidence={3} />)

      fireEvent.click(screen.getByText('Wrong'))
      answerTime()
      expect(screen.queryByText(/reviewed the disagreement/i)).not.toBeInTheDocument()
    })

    it('shows the banner and disables submit until acknowledged when settled contradicts the outcome', () => {
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} settled confidence={3} />)

      fireEvent.click(screen.getByText('Correct'))
      answerTime()
      expect(screen.getByText(/settled this forecast as an accomplished fact/i)).toBeInTheDocument()
      const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
      expect(submitButton).toBeDisabled()

      fireEvent.click(screen.getByRole('checkbox'))
      expect(submitButton).not.toBeDisabled()
    })

    it('shows the extreme-confidence wording (not the settled wording) when unsettled but extreme', () => {
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} confidence={95} />)

      fireEvent.click(screen.getByText('Wrong'))
      answerTime()
      expect(screen.getByText(/current confidence is extreme/i)).toBeInTheDocument()
    })

    it('resets acknowledgment when the outcome selection changes', () => {
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} settled confidence={3} />)

      fireEvent.click(screen.getByText('Correct'))
      answerTime()
      fireEvent.click(screen.getByRole('checkbox'))
      const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
      expect(submitButton).not.toBeDisabled()

      fireEvent.click(screen.getByText('Wrong'))
      answerTime()
      fireEvent.click(screen.getByText('Correct'))
      answerTime()
      expect(submitButton).toBeDisabled()
    })

    it('sends resolutionOverrodePin: true once acknowledged', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) })
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} settled confidence={3} />)

      fireEvent.click(screen.getByText('Correct'))
      answerTime()
      fireEvent.click(screen.getByRole('checkbox'))
      const submitButton = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
      fireEvent.click(submitButton)

      await waitFor(() => {
        expect(mockFetch).toHaveBeenCalled()
        const callBody = JSON.parse(mockFetch.mock.calls[0][1].body)
        expect(callBody.resolutionOverrodePin).toBe(true)
      })
    })

    it('does not gate MULTIPLE_CHOICE resolutions even with settled + extreme confidence', () => {
      render(
        <ResolutionForm
          predictionId="pred-1"
          outcomeType="MULTIPLE_CHOICE"
          options={[{ id: 'o1', text: 'Option A' }]}
          settled
          confidence={3}
        />,
      )

      fireEvent.click(screen.getByText('Correct'))
      expect(screen.queryByText(/reviewed the disagreement/i)).not.toBeInTheDocument()
    })
  })

  // daatan#2076 — Winds of Winter fixture: deadline 2026-12-31, resolved 2026-11-01.
  describe('pre-deadline gate', () => {
    const future = new Date(Date.now() + 60 * 86_400_000).toISOString()

    it('requires acknowledgment for an early Wrong, then sends the flag', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) })
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} resolveByDatetime={future} />)

      fireEvent.click(screen.getByText('Wrong'))
      answerTime()
      const submit = screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
      expect(screen.getByText(/has not passed yet/)).toBeInTheDocument()
      expect(submit).toBeDisabled()

      fireEvent.click(screen.getByLabelText(/I confirm this resolution before the deadline/))
      expect(submit).not.toBeDisabled()
      fireEvent.click(submit)

      await waitFor(() => {
        const body = JSON.parse(mockFetch.mock.calls[0][1].body)
        expect(body).toMatchObject({ outcome: 'wrong', earlyResolutionAcknowledged: true })
      })
    })

    it('does not gate an early Correct', () => {
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} resolveByDatetime={future} />)
      fireEvent.click(screen.getByText('Correct'))
      answerTime()
      expect(screen.queryByText(/has not passed yet/)).not.toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]).not.toBeDisabled()
    })

    it('shows a too-early banner for a premature AI verdict and preselects nothing', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ outcome: 'unresolvable', premature: true, reasoning: 'Too early: not published yet.', evidenceLinks: [] }),
      })
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} resolveByDatetime="2026-12-31T23:59:59Z" />)

      fireEvent.click(screen.getByText('AI Assist'))

      await waitFor(() => {
        expect(screen.getByTestId('premature-banner')).toHaveTextContent('Too early to resolve — deadline is 2026-12-31')
      })
      expect(screen.getByText('Too early: not published yet.')).toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]).toBeDisabled()
    })

    it('shows the conditions and preselects nothing when the guard fired (#2180)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          outcome: 'unresolvable',
          unconfirmedConditions: true,
          reasoning: 'No House seat count found.',
          evidenceLinks: ['https://a/1'],
          conditions: [
            { condition: 'Senate seat won', status: 'met', evidence: 'AP, 2026-11-04' },
            { condition: 'Majority of the 38 House seats', status: 'unconfirmed' },
          ],
        }),
      })
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

      fireEvent.click(screen.getByText('AI Assist'))

      await waitFor(() => {
        expect(screen.getByTestId('ai-caution-banner')).toHaveTextContent('could not confirm every condition')
      })
      const banner = screen.getByTestId('ai-caution-banner')
      expect(banner).toHaveTextContent('✓ met: Senate seat won (AP, 2026-11-04)')
      expect(banner).toHaveTextContent('? unconfirmed: Majority of the 38 House seats')
      expect(banner).toHaveTextContent('No House seat count found.')
      expect(screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]).toBeDisabled()
    })

    it('warns on settlement claims both ways and preselects nothing (#2180)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ outcome: 'wrong', settlementConflict: true, reasoning: 'House 24-14.', evidenceLinks: [], conditions: [] }),
      })
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)

      fireEvent.click(screen.getByText('AI Assist'))

      await waitFor(() => {
        expect(screen.getByTestId('ai-caution-banner')).toHaveTextContent('AI Assist suggests "wrong". Nothing is preselected.')
      })
      expect(screen.getByTestId('ai-caution-banner')).toHaveTextContent('settlement claims on both sides')
      expect(screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]).toBeDisabled()
    })
  })

  // daatan#2739
  describe('when the outcome became known', () => {
    const reply = (body: unknown) => ({ ok: true, json: async () => body })
    const submit = () => screen.getAllByRole('button', { name: /Confirm Resolution/i })[0]
    const event = {
      kind: 'event', at: '2026-12-10T20:13:00.000Z', url: 'https://news.example/vote', title: 'Government sworn in',
      source: 'news.example', event: 'The Knesset approved the government.', dateOnly: false,
    }
    /** Routes each endpoint to its own reply, whatever the order of the calls. */
    const serve = (suggestion: unknown, verdict: unknown = {}) =>
      mockFetch.mockImplementation(async (url: string) => reply(url.endsWith('/outcome-time') ? { suggestion } : url.endsWith('/research') ? verdict : {}))
    const sent = () => JSON.parse(mockFetch.mock.calls.find(([url]) => url.endsWith('/resolve'))![1].body).outcomeTime

    it('blocks a scored binary resolution until answered, and does not ask on void', () => {
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)
      fireEvent.click(screen.getByText('Correct'))
      expect(submit()).toBeDisabled()
      fireEvent.click(screen.getByLabelText(/when it was first reported/))
      expect(submit()).toBeDisabled()

      fireEvent.click(screen.getByText('Void'))
      expect(screen.queryByTestId('outcome-time')).not.toBeInTheDocument()
      expect(submit()).not.toBeDisabled()
    })

    it('prefills the time and link after AI Assist and sends them as an exact instant', async () => {
      serve(event, { outcome: 'correct', reasoning: 'Vote passed.', evidenceLinks: [] })
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)
      fireEvent.click(screen.getByText('AI Assist'))

      expect(await screen.findByTestId('outcome-time-suggestion')).toHaveTextContent('The Knesset approved the government.')
      expect(screen.getByRole('link', { name: /Government sworn in/ })).toHaveAttribute('href', event.url)
      fireEvent.click(submit())
      await waitFor(() => expect(sent()).toEqual({ kind: 'event', at: event.at, url: event.url }))
    })

    it('drops the suggestion when the outcome changes', async () => {
      serve(event)
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)
      fireEvent.click(screen.getByText('Correct'))
      fireEvent.click(screen.getByRole('button', { name: 'Suggest the time' }))
      await screen.findByTestId('outcome-time-suggestion')

      fireEvent.click(screen.getByText('Wrong'))
      expect(screen.queryByTestId('outcome-time-suggestion')).not.toBeInTheDocument()
      expect(submit()).toBeDisabled()
    })

    it('keeps what the resolver chose while the suggestion was loading', async () => {
      serve(event)
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)
      fireEvent.click(screen.getByText('Correct'))
      fireEvent.click(screen.getByRole('button', { name: 'Suggest the time' }))
      answerTime()
      await screen.findByTestId('outcome-time-suggestion')
      expect(screen.getByLabelText(/cannot be established/)).toBeChecked()
    })

    it('offers the deadline only once it has passed', () => {
      const { unmount } = render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} resolveByDatetime="2026-01-31T23:59:59Z" />)
      fireEvent.click(screen.getByText('Wrong'))
      expect(screen.getByLabelText('When the deadline passed (2026-01-31)')).toBeInTheDocument()
      unmount()
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} resolveByDatetime={new Date(Date.now() + 86_400_000).toISOString()} />)
      fireEvent.click(screen.getByText('Correct'))
      expect(screen.queryByLabelText(/When the deadline passed/)).not.toBeInTheDocument()
    })

    it('says so when the suggestion fails, and still lets the resolver answer', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 })
      render(<ResolutionForm predictionId="pred-1" outcomeType="BINARY" options={[]} />)
      fireEvent.click(screen.getByText('Correct'))
      fireEvent.click(screen.getByRole('button', { name: 'Suggest the time' }))
      expect(await screen.findByText(/The suggestion failed/)).toBeInTheDocument()
      answerTime()
      expect(submit()).not.toBeDisabled()
    })
  })
})
