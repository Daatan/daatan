'use client'

import { useState, useRef, useEffect, useEffectEvent } from 'react'
import { useTranslations } from 'next-intl'
import { CheckCircle, XCircle, Ban, HelpCircle, Sparkles, Loader2, ShieldAlert, Clock } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { useCapabilities } from '@/components/CapabilitiesProvider'
import { getEstimate, recordDuration } from '@/lib/forecast-timing'
import { detectPinContradiction } from '@/lib/utils/pin-contradiction'
import { detectEarlyResolution, effectiveDeadline } from '@/lib/utils/early-resolution'
import { needsOutcomeTime } from '@/lib/utils/outcome-time'
import type { OutcomeTimeSuggestion } from '@/lib/services/outcome-time-suggestion'
import { completeOutcomeTime, draftFromSuggestion, EMPTY_OUTCOME_TIME, OutcomeTimeField } from './OutcomeTimeField'

const RESEARCH_TIMING_KEY = 'daatan:research-timings'
const RESEARCH_TIMING_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_RESEARCH_TIMINGS = { searchMs: 8_000, llmMs: 10_000 }

function loadResearchTimings() {
  try {
    const raw = localStorage.getItem(RESEARCH_TIMING_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      const isStale = !parsed.savedAt || Date.now() - parsed.savedAt > RESEARCH_TIMING_TTL_MS
      if (!isStale) return { searchMs: parsed.searchMs ?? DEFAULT_RESEARCH_TIMINGS.searchMs, llmMs: parsed.llmMs ?? DEFAULT_RESEARCH_TIMINGS.llmMs }
    }
  } catch { /* ignore */ }
  return DEFAULT_RESEARCH_TIMINGS
}

function saveResearchTimings(timings: { searchMs: number; llmMs: number }) {
  try {
    localStorage.setItem(RESEARCH_TIMING_KEY, JSON.stringify({ ...timings, savedAt: Date.now() }))
  } catch { /* storage full or private mode */ }
}

type AiCondition = { condition: string; status: 'met' | 'failed' | 'unconfirmed'; evidence?: string }

/** daatan#2180: a verdict shown as advice only, with nothing preselected. */
interface AiCaution {
  suggested: string
  reasoning: string
  conditions: AiCondition[]
  unconfirmed: boolean
  conflict: boolean
}

const CONDITION_LABEL: Record<AiCondition['status'], string> = { met: '✓ met', failed: '✗ failed', unconfirmed: '? unconfirmed' }

interface ResolutionFormProps {
  predictionId: string
  outcomeType: string
  options: Array<{ id: string; text: string }>
  settled?: boolean
  confidence?: number | null
  claimDeadline?: string | Date | null
  resolveByDatetime?: string | Date | null
  onResolved?: () => void
  /** Waits before each "did it land?" check after a gateway error. Tests shorten it. */
  recheckDelaysMs?: number[]
}

const RESOLVE_TIMEOUT_MS = 90_000
const GATEWAY_STATUSES = [502, 503, 504]
const RECHECK_DELAYS_MS = [2_000, 6_000, 12_000]

/** The forecast's status on the server, or `null` if it never answered. */
async function fetchStatus(predictionId: string, delaysMs: number[]): Promise<string | null> {
  for (const delayMs of delaysMs) {
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    try {
      const response = await fetch(`/api/forecasts/${predictionId}`, { cache: 'no-store' })
      if (!response.ok) continue
      const { status } = await response.json()
      if (typeof status !== 'string') continue
      return status
    } catch { /* still restarting — try again */ }
  }
  return null
}

const CLOSED_STATUSES = ['RESOLVED_CORRECT', 'RESOLVED_WRONG', 'VOID', 'UNRESOLVABLE']
const isClosed = (status: string | null): status is string =>
  status !== null && CLOSED_STATUSES.includes(status)

export function ResolutionForm({ predictionId, outcomeType, options, settled, confidence, claimDeadline, resolveByDatetime, onResolved, recheckDelaysMs = RECHECK_DELAYS_MS }: ResolutionFormProps) {
  const t = useTranslations('forecast')
  const tTime = useTranslations('outcomeTime')
  const { aiResearch } = useCapabilities()
  const [outcome, setOutcome] = useState<'correct' | 'wrong' | 'void' | 'unresolvable' | null>(null)
  const [correctOptionId, setCorrectOptionId] = useState<string>('')
  const [evidenceLinks, setEvidenceLinks] = useState<string>('')
  const [resolutionNote, setResolutionNote] = useState('')
  const [pinAcknowledged, setPinAcknowledged] = useState(false)
  const [earlyAcknowledged, setEarlyAcknowledged] = useState(false)
  const [outcomeTime, setOutcomeTime] = useState(EMPTY_OUTCOME_TIME)
  const [timeSuggestion, setTimeSuggestion] = useState<OutcomeTimeSuggestion | null>(null)
  // Fixed at mount: render must not read the clock.
  const [openedAt] = useState(() => Date.now())
  const [suggestStatus, setSuggestStatus] = useState<'idle' | 'loading' | 'none' | 'failed'>('idle')
  // Numbers the suggestion requests, so an answer for an outcome since changed is dropped.
  const suggestRun = useRef(0)
  const [prematureNote, setPrematureNote] = useState<string | null>(null)
  const [aiCaution, setAiCaution] = useState<AiCaution | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isResearching, setIsResearching] = useState(false)
  const [researchStep, setResearchStep] = useState<'searching' | 'analyzing' | null>(null)
  const [resolveStep, setResolveStep] = useState<'scoring' | 'updating' | null>(null)
  const researchTimers = useRef<ReturnType<typeof setTimeout>[]>([])
  const resolveTimers = useRef<ReturnType<typeof setTimeout>[]>([])
  const [error, setError] = useState<string | null>(null)
  const [resolved, setResolved] = useState(false)
  const [resolvedAs, setResolvedAs] = useState<string | null>(null)
  const [closedElsewhere, setClosedElsewhere] = useState(false)
  const aiPrefill = useRef<{ outcome: typeof outcome; note: string } | null>(null)

  // An effect event: the parent passes a new onResolved on every render, and next-auth
  // re-renders it on the same visibilitychange, which would cancel the check below.
  const showClosedElsewhere = useEffectEvent((status: string) => {
    setResolvedAs(status.replace('RESOLVED_', '').toLowerCase())
    setClosedElsewhere(true)
    setResolved(true)
    onResolved?.()
  })

  // Another tab or another resolver may have closed the forecast while this form was open.
  useEffect(() => {
    if (resolved || isSubmitting) return
    let cancelled = false
    const recheck = async () => {
      if (document.hidden) return
      const status = await fetchStatus(predictionId, [0])
      if (!cancelled && isClosed(status)) showClosedElsewhere(status)
    }
    document.addEventListener('visibilitychange', recheck)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', recheck)
    }
  }, [predictionId, resolved, isSubmitting])

  // The time belongs to one outcome: a different outcome was decided by a different event.
  const resetOutcomeTime = () => {
    suggestRun.current += 1
    setOutcomeTime(EMPTY_OUTCOME_TIME)
    setTimeSuggestion(null)
    setSuggestStatus('idle')
  }

  const suggestOutcomeTime = async (forOutcome: typeof outcome) => {
    if (!needsOutcomeTime(outcomeType, forOutcome)) return
    const run = ++suggestRun.current
    setSuggestStatus('loading')
    setTimeSuggestion(null)
    try {
      const response = await fetch(`/api/forecasts/${predictionId}/outcome-time`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ outcome: forOutcome }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const { suggestion } = (await response.json()) as { suggestion: OutcomeTimeSuggestion | null }
      if (run !== suggestRun.current) return
      setSuggestStatus(suggestion ? 'idle' : 'none')
      if (!suggestion) return
      setTimeSuggestion(suggestion)
      // Never over what the resolver entered while waiting.
      setOutcomeTime((current) => (current.kind === null ? draftFromSuggestion(suggestion) : current))
    } catch {
      if (run === suggestRun.current) setSuggestStatus('failed')
    }
  }

  const selectOutcome = (next: typeof outcome) => {
    if (next !== outcome) resetOutcomeTime()
    setOutcome(next)
    setPinAcknowledged(false)
    setEarlyAcknowledged(false)
    // daatan#1479: an AI note must not survive a human flip to a different
    // outcome — clear it unless the human already edited it.
    const ai = aiPrefill.current
    if (ai && next !== ai.outcome && resolutionNote === ai.note) {
      setResolutionNote('')
    }
  }

  const pinContradiction = outcome
    ? detectPinContradiction(settled, confidence, outcomeType, outcome)
    : { contradicts: false, impliedOutcome: null, isSettled: false }

  const early = outcome
    ? detectEarlyResolution(outcome, claimDeadline, resolveByDatetime)
    : { isEarly: false }
  const deadline = effectiveDeadline(claimDeadline, resolveByDatetime)
  const deadlineLabel = deadline?.toISOString().split('T')[0]
  const askOutcomeTime = needsOutcomeTime(outcomeType, outcome)
  const outcomeTimeAnswer = askOutcomeTime ? completeOutcomeTime(outcomeTime) : null

  const handleAiResearch = async () => {
    const timings = loadResearchTimings()
    setIsResearching(true)
    setResearchStep('searching')
    setError(null)
    setPrematureNote(null)
    setAiCaution(null)

    researchTimers.current = [
      setTimeout(() => setResearchStep('analyzing'), timings.searchMs),
    ]

    try {
      const response = await fetch(`/api/forecasts/${predictionId}/research`, {
        method: 'POST',
      })

      if (!response.ok) {
        throw new Error('Failed to perform AI research')
      }

      const data = await response.json()
      if (data.timings) {
        saveResearchTimings({ searchMs: data.timings.searchMs, llmMs: data.timings.llmMs })
      }
      setEvidenceLinks((data.evidenceLinks ?? []).join('\n'))
      // daatan#2076: a premature verdict is advice, not an outcome — don't
      // preselect anything the resolver could confirm by reflex.
      if (data.premature) {
        setPrematureNote(data.reasoning)
        return
      }
      // daatan#2180: a condition the AI could not confirm, or settlement claims
      // on both sides of the pool — show the verdict, preselect nothing.
      if (data.unconfirmedConditions || data.settlementConflict) {
        setAiCaution({
          suggested: data.outcome,
          reasoning: data.reasoning,
          conditions: data.conditions ?? [],
          unconfirmed: Boolean(data.unconfirmedConditions),
          conflict: Boolean(data.settlementConflict),
        })
        return
      }
      if (data.outcome !== outcome) resetOutcomeTime()
      setOutcome(data.outcome)
      setEarlyAcknowledged(false)
      setResolutionNote(data.reasoning)
      aiPrefill.current = { outcome: data.outcome, note: data.reasoning }
      if (data.correctOptionId) {
        setCorrectOptionId(data.correctOptionId)
      }
      void suggestOutcomeTime(data.outcome)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AI research failed')
    } finally {
      researchTimers.current.forEach(clearTimeout)
      researchTimers.current = []
      setIsResearching(false)
      setResearchStep(null)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)

    if (!outcome) {
      setError('Please select an outcome')
      return
    }

    if (pinContradiction.contradicts && !pinAcknowledged) {
      setError('Please acknowledge the Oracul disagreement before confirming')
      return
    }

    if (early.isEarly && !earlyAcknowledged) {
      setError('Please acknowledge that the deadline has not passed before confirming')
      return
    }

    if (askOutcomeTime && !outcomeTimeAnswer) {
      setError(tTime('required'))
      return
    }

    setIsSubmitting(true)
    setResolveStep('scoring')

    const isMultipleChoice = outcomeType === 'MULTIPLE_CHOICE'
    if (isMultipleChoice && (outcome === 'correct' || outcome === 'wrong') && !correctOptionId) {
      setError('Please select the correct option')
      setIsSubmitting(false)
      setResolveStep(null)
      return
    }

    resolveTimers.current = [
      setTimeout(() => setResolveStep('updating'), getEstimate('resolve-scoring')),
    ]

    try {
      const links = evidenceLinks
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0)

      const response = await fetch(`/api/forecasts/${predictionId}/resolve`, {
        method: 'POST',
        // Without a deadline a request to a server that went away mid-flight (e.g. staging
        // powering itself off) leaves the button spinning forever. The server's own
        // transaction timeout is 60s, so 90s only fires when no answer is coming.
        signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          outcome,
          evidenceLinks: links.length > 0 ? links : undefined,
          resolutionNote: resolutionNote.trim() || undefined,
          correctOptionId: isMultipleChoice ? correctOptionId : undefined,
          resolutionOverrodePin: pinContradiction.contradicts ? pinAcknowledged : undefined,
          earlyResolutionAcknowledged: early.isEarly ? earlyAcknowledged : undefined,
          outcomeTime: outcomeTimeAnswer ?? undefined,
        }),
      })

      if (!response.ok) {
        // A gateway error says the answer was lost, not that the write failed: the app can
        // restart around a resolution (daatan#2530). Any other error is a real refusal,
        // which happens when the forecast is already closed.
        const answerLost = GATEWAY_STATUSES.includes(response.status)
        const status = await fetchStatus(predictionId, answerLost ? recheckDelaysMs : [0])
        if (isClosed(status)) {
          // Show what the server holds, which need not be this click's outcome.
          setResolvedAs(status.replace('RESOLVED_', '').toLowerCase())
          setClosedElsewhere(!answerLost)
          setResolved(true)
          onResolved?.()
          return
        }
        if (answerLost && status === null) {
          throw new Error(`The server returned an error (HTTP ${response.status}) and did not confirm the outcome. Reload the page to check whether the forecast was resolved before retrying.`)
        }
        // A proxy error page (502/504) is HTML, not JSON — don't surface a parse error.
        const data = await response.json().catch(() => ({}))
        throw new Error(data.error || `Failed to resolve prediction (HTTP ${response.status})`)
      }

      const data = await response.json()
      if (data.timings) {
        recordDuration('resolve-scoring', data.timings.scoringMs)
        recordDuration('resolve-updating', data.timings.updatingMs)
      }

      setResolved(true)
      onResolved?.()
    } catch (err) {
      if (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        setError('The server did not respond in time. Reload the page to check whether the forecast was resolved before retrying.')
      } else if (err instanceof TypeError) {
        setError('Could not reach the server. Reload the page to check whether the forecast was resolved before retrying.')
      } else {
        setError(err instanceof Error ? err.message : 'Failed to resolve prediction')
      }
    } finally {
      resolveTimers.current.forEach(clearTimeout)
      resolveTimers.current = []
      setIsSubmitting(false)
      setResolveStep(null)
    }
  }

  if (resolved) {
    return (
      <div className="bg-teal/10 border border-green-500/40 rounded-lg p-6 flex items-center gap-3 text-green-300">
        <CheckCircle className="w-6 h-6 text-green-400 shrink-0" />
        <div>
          <div className="font-semibold">
            {closedElsewhere && resolvedAs
              ? t('alreadyResolvedAs', { outcome: t(resolvedAs) })
              : <>Forecast resolved as: {resolvedAs ?? outcome}</>}
          </div>
          <div className="text-sm text-green-400">Page will refresh shortly.</div>
        </div>
      </div>
    )
  }

  const isMultipleChoice = outcomeType === 'MULTIPLE_CHOICE'

  return (
    <form onSubmit={handleSubmit} className="bg-navy-700 rounded-lg border border-navy-600 p-6 space-y-6 shadow-xs">
      <div className="flex items-center justify-between">
        <h3 className="text-lg font-semibold text-white">Resolve Forecast</h3>
        {aiResearch && (
        <Button
          type="button"
          onClick={handleAiResearch}
          loading={isResearching}
          disabled={isSubmitting}
          variant="secondary"
          size="sm"
          leftIcon={!isResearching && <Sparkles className="w-4 h-4" />}
          className="text-blue-600 bg-cobalt/10 border border-cobalt/20 hover:bg-blue-100"
        >
          {isResearching
            ? researchStep === 'analyzing' ? 'Analyzing outcomes...' : 'Searching articles...'
            : 'AI Assist'}
        </Button>
        )}
      </div>

      {prematureNote && (
        <div className="p-4 border border-cobalt/30 rounded-xl bg-navy-800 space-y-2" data-testid="premature-banner">
          <div className="flex items-center gap-2 text-sm font-medium text-cobalt-light">
            <Clock className="w-4 h-4 shrink-0" />
            Too early to resolve{deadlineLabel ? ` — deadline is ${deadlineLabel}` : ''}
          </div>
          <p className="text-sm text-text-secondary">{prematureNote}</p>
        </div>
      )}

      {aiCaution && (
        <div className="p-4 border border-amber-500/30 rounded-xl bg-navy-700 space-y-2" data-testid="ai-caution-banner">
          <div className="flex items-start gap-2 text-sm font-medium text-amber-300">
            <ShieldAlert className="w-4 h-4 mt-0.5 shrink-0" />
            <span>
              {aiCaution.unconfirmed
                ? 'AI Assist could not confirm every condition. Nothing is preselected.'
                : `AI Assist suggests "${aiCaution.suggested}". Nothing is preselected.`}
            </span>
          </div>
          {aiCaution.conflict && (
            <p className="text-sm text-amber-200">
              The evidence pool has settlement claims on both sides. Check what each one says before resolving.
            </p>
          )}
          {aiCaution.conditions.length > 0 && (
            <ul className="text-sm text-text-secondary space-y-1">
              {aiCaution.conditions.map((c, i) => (
                <li key={i}>
                  <span className="font-medium">{CONDITION_LABEL[c.status]}</span>: {c.condition}
                  {c.evidence ? <span className="text-text-subtle"> ({c.evidence})</span> : null}
                </li>
              ))}
            </ul>
          )}
          <p className="text-sm text-text-secondary">{aiCaution.reasoning}</p>
        </div>
      )}

      {/* Outcome Selection */}
      <div className="space-y-3">
        <div id="outcome-label" className="block text-sm font-medium text-text-secondary">Outcome</div>
        <div role="group" aria-labelledby="outcome-label" className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => selectOutcome('correct')}
            className={`flex items-center gap-3 p-3 rounded-lg border-2 transition-all ${outcome === 'correct'
              ? 'border-green-500 bg-teal/10'
              : 'border-navy-600 hover:border-green-300'
              }`}
          >
            <CheckCircle className={`w-5 h-5 ${outcome === 'correct' ? 'text-green-600' : 'text-gray-400'}`} />
            <div className="text-left">
              <div className="font-medium text-white">Correct</div>
              <div className="text-xs text-gray-500">Forecast came true</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => selectOutcome('wrong')}
            className={`flex items-center gap-3 p-3 rounded-lg border-2 transition-all ${outcome === 'wrong'
              ? 'border-red-500 bg-red-900/20'
              : 'border-navy-600 hover:border-red-300'
              }`}
          >
            <XCircle className={`w-5 h-5 ${outcome === 'wrong' ? 'text-red-600' : 'text-gray-400'}`} />
            <div className="text-left">
              <div className="font-medium text-white">Wrong</div>
              <div className="text-xs text-gray-500">Forecast did not happen</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => selectOutcome('void')}
            className={`flex items-center gap-3 p-3 rounded-lg border-2 transition-all ${outcome === 'void'
              ? 'border-yellow-500 bg-amber-900/20'
              : 'border-navy-600 hover:border-yellow-300'
              }`}
          >
            <Ban className={`w-5 h-5 ${outcome === 'void' ? 'text-yellow-600' : 'text-gray-400'}`} />
            <div className="text-left">
              <div className="font-medium text-white">Void</div>
              <div className="text-xs text-gray-500">Invalid prediction</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => selectOutcome('unresolvable')}
            className={`flex items-center gap-3 p-3 rounded-lg border-2 transition-all ${outcome === 'unresolvable'
              ? 'border-gray-400 bg-navy-800'
              : 'border-navy-600 hover:border-gray-300'
              }`}
          >
            <HelpCircle className={`w-5 h-5 ${outcome === 'unresolvable' ? 'text-gray-600' : 'text-gray-400'}`} />
            <div className="text-left">
              <div className="font-medium text-white">Unresolvable</div>
              <div className="text-xs text-gray-500">Cannot determine</div>
            </div>
          </button>
        </div>
      </div>

      {/* Multiple Choice Option Selector */}
      {isMultipleChoice && (outcome === 'correct' || outcome === 'wrong') && (
        <div className="space-y-3">
          <div id="correct-option-label" className="block text-sm font-medium text-text-secondary">Which option was correct?</div>
          <div role="group" aria-labelledby="correct-option-label" className="grid grid-cols-1 gap-2">
            {options.map((option) => (
              <button
                key={option.id}
                type="button"
                onClick={() => setCorrectOptionId(option.id)}
                className={`flex items-center justify-between p-3 rounded-lg border transition-all text-sm ${correctOptionId === option.id
                  ? 'border-blue-500 bg-cobalt/10 text-cobalt-light'
                  : 'border-navy-600 hover:bg-navy-800 text-text-secondary'
                  }`}
              >
                <span>{option.text}</span>
                {correctOptionId === option.id && <CheckCircle className="w-4 h-4" />}
              </button>
            ))}
          </div>
        </div>
      )}

      {askOutcomeTime && (
        <OutcomeTimeField
          value={outcomeTime}
          onChange={setOutcomeTime}
          passedDeadline={deadline && deadline.getTime() < openedAt ? (deadlineLabel ?? null) : null}
          suggestion={timeSuggestion}
          suggestStatus={suggestStatus}
          onSuggest={aiResearch ? () => void suggestOutcomeTime(outcome) : undefined}
        />
      )}

      {/* Evidence Links */}
      <div>
        <label htmlFor="evidence" className="block text-sm font-medium text-text-secondary mb-2">
          Evidence Links
        </label>
        <textarea
          id="evidence"
          value={evidenceLinks}
          onChange={(e) => setEvidenceLinks(e.target.value)}
          placeholder="https://example.com/source-article"
          rows={2}
          className="w-full px-3 py-2 bg-navy-800 border border-navy-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-sm text-white placeholder-gray-500"
        />
        <p className="mt-1 text-xs text-gray-400">One URL per line (optional)</p>
      </div>

      {/* Resolution Note */}
      <div>
        <label htmlFor="note" className="block text-sm font-medium text-text-secondary mb-2">
          Resolution Note
        </label>
        <textarea
          id="note"
          value={resolutionNote}
          onChange={(e) => setResolutionNote(e.target.value)}
          placeholder="Brief explanation for the users..."
          rows={3}
          className="w-full px-3 py-2 bg-navy-800 border border-navy-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-sm text-white placeholder-gray-500"
        />
      </div>

      {/* Pin-contradiction gate (daatan#1234 check #2): only once an outcome is
          picked AND it disagrees with the Oracul's current estimate. Doesn't
          block outcome selection itself — only Confirm, until acknowledged. */}
      {pinContradiction.contradicts && (
        <div className="p-4 border border-amber-500/30 rounded-xl bg-navy-700 space-y-3">
          <div className="flex items-start gap-2 text-sm text-amber-300">
            <ShieldAlert className="w-4 h-4 mt-0.5 shrink-0" />
            <span>
              {pinContradiction.isSettled
                ? "The Oracul settled this forecast as an accomplished fact, and its direction disagrees with the outcome you're about to declare."
                : "The Oracul's current confidence is extreme, and its direction disagrees with the outcome you're about to declare."}
              {' '}Confirm you&apos;ve reviewed the disagreement before proceeding.
            </span>
          </div>
          <label className="flex items-center gap-2 text-sm text-amber-200 cursor-pointer">
            <input
              type="checkbox"
              checked={pinAcknowledged}
              onChange={(e) => setPinAcknowledged(e.target.checked)}
              className="rounded-sm border-amber-500/50"
            />
            I&apos;ve reviewed the Oracul&apos;s estimate and confirm this resolution
          </label>
        </div>
      )}

      {/* Pre-deadline gate (daatan#2076): 'wrong'/'unresolvable' before the
          claim's deadline — "hasn't happened yet" is not "didn't happen". */}
      {early.isEarly && (
        <div className="p-4 border border-amber-500/30 rounded-xl bg-navy-700 space-y-3">
          <div className="flex items-start gap-2 text-sm text-amber-300">
            <Clock className="w-4 h-4 mt-0.5 shrink-0" />
            <span>
              This forecast&apos;s deadline ({deadlineLabel}) has not passed yet. Resolve it as {outcome} now only if
              the event can no longer happen (cancelled, officially ruled out) — not just because it hasn&apos;t happened so far.
            </span>
          </div>
          <label className="flex items-center gap-2 text-sm text-amber-200 cursor-pointer">
            <input
              type="checkbox"
              checked={earlyAcknowledged}
              onChange={(e) => setEarlyAcknowledged(e.target.checked)}
              className="rounded-sm border-amber-500/50"
            />
            I confirm this resolution before the deadline
          </label>
        </div>
      )}

      {error && (
        <div className="p-3 bg-red-900/20 border border-red-800/50 rounded-lg text-red-400 text-sm">
          {error}
        </div>
      )}

      <Button
        type="submit"
        loading={isSubmitting}
        disabled={!outcome || (pinContradiction.contradicts && !pinAcknowledged) || (early.isEarly && !earlyAcknowledged) || (askOutcomeTime && !outcomeTimeAnswer)}
        fullWidth
        size="lg"
      >
        {isSubmitting
          ? resolveStep === 'updating' ? 'Updating ratings...' : 'Scoring commitments...'
          : 'Confirm Resolution'}
      </Button>
    </form>
  )
}
