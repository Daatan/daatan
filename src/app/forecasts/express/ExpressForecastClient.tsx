'use client'

import { useState, useEffect, useReducer, useRef, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import { Sparkles, Search, FileText, Loader2, AlertCircle, Edit2, RotateCcw, ArrowLeft, X, Plus, List, Trash2, Eye, EyeOff, ShieldCheck, Newspaper, ExternalLink, Info, type LucideIcon } from 'lucide-react'
import { useTranslations, useLocale } from 'next-intl'
import { dateConflictText } from '@/lib/date-conflict-text'
import { Button } from '@/components/ui/Button'
import { DateTimeField } from '@/components/ui/DateTimeField'
import { SimilarForecastsWarning } from '@/components/forecasts/SimilarForecastsWarning'
import { WarningBanner } from '@/components/ui/WarningBanner'
import { MarketSuggestionCard } from '@/components/forecasts/MarketSuggestionCard'
import { useCapabilities } from '@/components/CapabilitiesProvider'
import { createClientLogger } from '@/lib/client-logger'
import { toLocalDatetimeInput, formatDisplayDate, intlLocale } from '@/lib/utils/date'
import { MAX_FORECAST_TAGS, normalizeForecastTags } from '@/lib/forecast-tags'
import { PublishAsDaatanToggle } from '@/components/forecasts/PublishAsDaatanToggle'
import {
  expressFlowReducer, initExpressFlow, stepOf, unclearDefinedness, weakerRules, reviewDisplay, publishBlock,
  editNeedsDefinednessRecheck, type GeneratedPrediction, type PublishBlock, type Step,
} from './expressFlow'
import {
  streamExpressDraft, suggestMarket, recheckClaimDefinedness, logDefinednessOverride, guessChances,
  createDraftForecast, publishForecast, type DraftStreamEvent, type PublishError,
} from './expressApi'

const log = createClientLogger('ExpressForecast')

interface ExpressForecastClientProps {
  userId: string
  /** Shows the admin-only "publish as Daatan" option (#2301); the API enforces it too. */
  isAdmin?: boolean
  initialInput?: string
  onInputChange?: (val: string) => void
}

export type { GeneratedPrediction } from './expressFlow'

// Field-level ZodError details from handleRouteError → a message in the author's
// language, instead of the raw English "Validation failed: tags (…)" (#1787).
const VALIDATION_FIELD_LABEL_KEYS: Record<string, string> = {
  claimText: 'forecastClaim',
  detailsText: 'context',
  resolutionRules: 'resolutionRules',
  resolveByDatetime: 'resolutionDate',
  outcomePayload: 'options',
  tags: 'tags',
}

export function localizedValidationError(
  errData: { details?: Array<{ path?: unknown[] }> } | null | undefined,
  t: (key: string, values?: Record<string, string | number>) => string,
): string | null {
  const field = errData?.details?.[0]?.path?.[0]
  if (typeof field !== 'string') return null
  if (field === 'tags') return t('validationTags', { max: MAX_FORECAST_TAGS })
  const labelKey = VALIDATION_FIELD_LABEL_KEYS[field]
  return labelKey ? t('validationField', { field: t(labelKey) }) : t('validationGeneric')
}

const PUBLISH_BLOCK_LABEL_KEYS: Record<PublishBlock, string> = {
  rechecking: 'definednessRechecking',
  choose: 'definednessChooseFirst',
  guessing: 'waitForGuess',
}

class PublishRefused extends Error {
  constructor(message: string, readonly suggestedDeadline?: string | null) {
    super(message)
  }
}

export default function ExpressForecastClient({
  userId,
  isAdmin = false,
  initialInput = '',
  onInputChange
}: ExpressForecastClientProps) {
  const t = useTranslations('expressForecast')
  const f = useTranslations('forecast')
  const locale = useLocale()
  const router = useRouter()

  const ANALYZING_MESSAGES = useMemo(() => [
    t('analyzingReading'),
    t('analyzingIdentifying'),
    t('analyzingDrafting'),
    t('analyzingCalibrating'),
    t('analyzingEstimating'),
    t('analyzingAlmostThere'),
  ], [t])
  const [state, dispatch] = useReducer(expressFlowReducer, initialInput, initExpressFlow)
  const { userInput, skipSources, error, marketSuggestion, definednessRechecked, isGuessing, isRechecking, isPublishing } = state
  const step: Step = stepOf(state.phase)
  const progress = state.phase.kind === 'generating' ? state.phase : null
  const review = state.phase.kind === 'review' ? state.phase : null
  const generated = review?.generated ?? null
  const editForm = review?.editForm ?? null
  const isEditing = editForm !== null
  const originalLang = review?.originalLang ?? null
  const noArticlesDetails = state.phase.kind === 'error' ? state.phase.noArticles : null
  // 1..5 honest progress phase for the stepper (0 = idle):
  // 1 check · 2 search · 3 found · 4 analyze+draft · 5 finalize
  const phase = progress?.progress ?? 0
  const progressMessage = progress?.message ?? ''
  const articlesFound = progress?.articlesFound ?? 0
  const sourcesSummary = progress?.sourcesSummary ?? ''
  const predictionPreview = progress?.preview ?? null

  const [analyzingMsgIdx, setAnalyzingMsgIdx] = useState(0)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const startTimeRef = useRef<number | null>(null)

  const handleUserInputChange = (val: string) => {
    dispatch({ type: 'inputChanged', value: val })
    onInputChange?.(val)
  }
  const { externalMarkets } = useCapabilities()
  const suggestionRequest = useRef(0)
  // daatan#2195: the guess call takes ~25 s; keep a handle so "Start over" and
  // leaving the page cancel it instead of leaving a request dangling.
  const guessAbort = useRef<AbortController | null>(null)
  useEffect(() => () => guessAbort.current?.abort(), [])
  // Set once a publish succeeds. With `cacheComponents` on, Next keeps a page the
  // user navigated away from alive in a hidden React <Activity>, state and all —
  // so coming back to /create via the menu restored the already-published review
  // screen, stuck on "Publishing…" with Start over disabled; only a full reload
  // cleared it (daatan#2195, Andrey 2026-11-15). Effects re-run when the hidden
  // page is shown again, so the reset lives in the mount effect below.
  const published = useRef(false)

  const [isPublic, setIsPublic] = useState(true)
  const [asDaatan, setAsDaatan] = useState(false)
  const [newTag, setNewTag] = useState('')

  // Rotate analyzing sub-messages every 4s, run elapsed timer during long steps
  useEffect(() => {
    const isLongStep = ['checking', 'searching', 'analyzing', 'generating'].includes(step)
    if (!isLongStep) {
      startTimeRef.current = null
      // eslint-disable-next-line react-hooks/set-state-in-effect -- timer lifecycle — resets progress when the flow leaves a long-running step
      setElapsedSeconds(0)
      setAnalyzingMsgIdx(0)
      return
    }
    if (!startTimeRef.current) startTimeRef.current = Date.now()

    const timer = setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startTimeRef.current!) / 1000))
      if (step === 'analyzing') {
        setAnalyzingMsgIdx(i => (i + 1) % ANALYZING_MESSAGES.length)
      }
    }, 4000)
    return () => clearInterval(timer)
  }, [step, ANALYZING_MESSAGES.length])

  const examples = [
    t('exampleBitcoin'),
    t('exampleChampionsLeague'),
    t('exampleTuringTest'),
    t('exampleOlympics'),
  ]

  // One line of the generate stream. A throw here is logged by the stream reader, not shown.
  const handleDraftEvent = (data: DraftStreamEvent) => {
    if (data.stage === 'checking') {
      dispatch({ type: 'streamProgress', stage: 'checking', message: data.data?.message || t('checkingMsg') })
    } else if (data.stage === 'searching') {
      dispatch({ type: 'streamProgress', stage: 'searching', message: data.data?.message || t('searchingMsg') })
    } else if (data.stage === 'found_articles') {
      dispatch({
        type: 'streamProgress',
        stage: 'found_articles',
        count: data.data?.count || 0,
        sources: data.data?.sources || '',
        message: data.data?.message || t('foundSources', { count: data.data?.count ?? 0 }),
      })
    } else if (data.stage === 'analyzing') {
      dispatch({ type: 'streamProgress', stage: 'analyzing', message: data.data?.message || t('analyzingMsg') })
    } else if (data.stage === 'prediction_formed') {
      dispatch({
        type: 'streamProgress',
        stage: 'prediction_formed',
        message: data.data?.message || t('predictionFormed'),
        preview: data.data?.preview || null,
      })
    } else if (data.stage === 'finalizing') {
      dispatch({ type: 'streamProgress', stage: 'finalizing', message: data.data?.message || t('finalizingMsg') })
    } else if (data.stage === 'complete') {
      dispatch({ type: 'draftReady', generated: reviewDisplay(data.data), originalLang: data.data.localized?.language ?? null })
      if (externalMarkets && !data.data.externalMarketId) {
        // English claim, not the localized one — markets are matched in English.
        void fetchMarketSuggestion(data.data.claimText, data.data.resolveByDatetime)
      }
    } else if (data.stage === 'error') {
      let message: string
      if (data.error === 'NO_ARTICLES_FOUND') {
        message = data.message || t('noArticlesFound')
      } else if (data.error === 'OFFENSIVE_INPUT') {
        message = data.message
      } else if (data.message?.startsWith('OFFENSIVE_INPUT:')) {
        const aiReason = data.message.split('OFFENSIVE_INPUT:')[1].trim()
        message = t('moderationPrefix', { reason: aiReason })
      } else {
        message = data.message || t('failedGenerate')
      }
      const noArticles = data.error === 'NO_ARTICLES_FOUND' && data.details ? data.details : undefined
      dispatch({ type: 'generateFailed', message, noArticles })
    }
  }

  // Drops in-flight market and guess requests; the caller resets the flow state.
  const cancelPendingRequests = () => {
    suggestionRequest.current++
    guessAbort.current?.abort()
    guessAbort.current = null
  }

  // A handler sees the state of the render it was created in, not what it dispatched just
  // before calling this, so a caller that changes the input or skipSources passes the new
  // value (daatan#2405).
  const handleGenerate = async (request: { input: string; skipSources: boolean } = { input: userInput, skipSources }) => {
    const { input } = request
    if (!input.trim() || input.length < 5) {
      dispatch({ type: 'errorShown', message: t('minCharError') })
      return
    }

    // URL detection for UI feedback — a link pasted anywhere (even alongside
    // text) is honored as the news anchor server-side, so flag it here too.
    const isUrl = /https?:\/\/[^\s]+/i.test(input)

    // A market lookup or guess still running for the previous draft is dropped with it.
    cancelPendingRequests()
    dispatch({ type: 'generateStarted', message: t('checkingMsg') })

    const result = await streamExpressDraft({ userInput: input, skipSources: request.skipSources }, handleDraftEvent)
    if (!result.ok) {
      const { error } = result
      // A failed request shows its own message; a refused one, the generic one.
      const message = error.kind === 'request'
        ? (error.cause instanceof Error ? error.cause.message : t('somethingWrong'))
        : t('failedGenerate')
      dispatch({ type: 'generateFailed', message })
    }
  }

  const fetchMarketSuggestion = async (claimText: string, resolveBy: string | undefined) => {
    const requestId = ++suggestionRequest.current
    // Best-effort — a missing suggestion never blocks creation.
    const result = await suggestMarket({ claimText, resolveBy })
    if (result.ok && result.data && requestId === suggestionRequest.current) dispatch({ type: 'marketSuggested', match: result.data })
  }

  const linkSuggestedMarket = () => dispatch({ type: 'marketLinked' })

  const handleTryAgain = () => {
    cancelPendingRequests()
    dispatch({ type: 'startedOver' })
  }

  // #2166: a picked reading is re-drafted through the whole pipeline, so the deadline, rules,
  // estimate and checks all follow it. It uses up the author's one re-check.
  const handlePickDefinednessOption = (option: string) => {
    handleUserInputChange(option)
    dispatch({ type: 'definednessOptionPicked' })
    void handleGenerate({ input: option, skipSources })
  }

  // #2586: spelled out in the input and re-drafted, so the claim, rules and date move together.
  const otherYear = generated?.assumedYear
    ? new Date(Date.UTC(generated.assumedYear.otherYear, generated.assumedYear.month, 1))
        .toLocaleDateString(intlLocale(locale), { month: 'long', year: 'numeric', timeZone: 'UTC' })
    : null
  const handleTakeOtherYear = () => {
    const input = `${userInput} (${otherYear})`
    handleUserInputChange(input)
    dispatch({ type: 'definednessRecheckReset' })
    void handleGenerate({ input, skipSources })
  }

  // daatan#2762: one click instead of editing the date by hand. Shown once: in the mismatch
  // notice, or next to a refusal that only the server could see (text in another language).
  const takeDeadlineButton = generated?.suggestedDeadline ? (
    <button
      type="button"
      onClick={() => dispatch({ type: 'suggestedDeadlineTaken' })}
      disabled={isPublishing}
      className="text-start text-sm px-3 py-2 rounded-lg border border-cobalt/40 text-text-primary hover:bg-cobalt/10 transition-colors disabled:opacity-50"
    >
      {t('takeSuggestedDeadline', { date: formatDisplayDate(generated.suggestedDeadline, locale) })}
    </button>
  ) : null

  const recheckDefinedness = async (draft: GeneratedPrediction) => {
    dispatch({ type: 'recheckStarted' })
    const result = await recheckClaimDefinedness({ userInput, claimText: draft.claimText, resolutionRules: draft.resolutionRules })
    // Fails open, like the check itself.
    dispatch({ type: 'recheckFinished', claimText: draft.claimText, resolutionRules: draft.resolutionRules, definedness: result.ok ? result.data : null })
  }

  const definedness = unclearDefinedness(generated)
  const stricterRules = weakerRules(generated)
  const blockedBy = publishBlock(state)

  // The question sits near the top and Publish at the bottom, so a blocked Publish leads
  // back to it instead of greying out with no reason in sight (#2584).
  const choiceRef = useRef<HTMLDivElement>(null)
  const showChoice = () => {
    choiceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    choiceRef.current?.querySelector('button')?.focus({ preventScroll: true })
  }

  useEffect(() => {
    if (!published.current) return
    published.current = false
    cancelPendingRequests()
    dispatch({ type: 'publishedPageShown' })
    // Mount/reveal only.
  }, [])

  const handleSkipSourcesAndRetry = () => {
    dispatch({ type: 'skipSourcesRetry' })
    void handleGenerate({ input: userInput, skipSources: true })
  }

  const handleRegenerateFromEdit = () => {
    if (editForm?.claimText) {
      dispatch({ type: 'rewriteRequested', claimText: editForm.claimText })
      void handleGenerate({ input: editForm.claimText, skipSources })
    }
  }

  const handleGuessChances = async () => {
    if (!generated) return
    guessAbort.current?.abort()
    const controller = new AbortController()
    guessAbort.current = controller
    dispatch({ type: 'guessStarted' })

    const result = await guessChances(generated, controller.signal)
    // Cancelled: an answer that had already arrived must not land either.
    if (controller.signal.aborted) return
    if (result.ok) {
      // Lands on the draft under review only if it still has the claim the guess was asked about.
      dispatch({ type: 'guessSucceeded', claimText: generated.claimText, probability: result.data.probability, reasoning: result.data.reasoning })
    } else {
      log.error({ err: result.error }, 'Guess chances error')
      dispatch({ type: 'errorShown', message: t('guessError') })
    }
    if (guessAbort.current === controller) {
      guessAbort.current = null
      dispatch({ type: 'guessSettled' })
    }
  }

  // A refused create/publish shows the route's error in the author's language (#1787);
  // a failed request rethrows what it threw, whose message is shown as is.
  const publishFailure = (error: PublishError, fallbackKey: 'createFailed' | 'publishFailed') =>
    error.kind === 'request'
      ? error.cause
      : new PublishRefused(
        dateConflictText(error.body, f, locale) ?? localizedValidationError(error.body, t) ?? (error.body.error || t(fallbackKey)),
        error.body.dateConflict?.suggestedDate,
      )

  const handleCreatePrediction = async () => {
    const finalData = isEditing ? editForm : generated
    if (!finalData) return

    const resolveBy = new Date(finalData.resolveByDatetime)
    if (isNaN(resolveBy.getTime()) || resolveBy <= new Date()) {
      dispatch({ type: 'errorShown', message: t('resolutionDateFutureError') })
      return
    }

    dispatch({ type: 'publishStarted' })

    if (definedness) {
      // Published over a claim the judge still calls unclear (#2166) — logged, never blocking.
      void logDefinednessOverride({ userInput, claimText: finalData.claimText, resolutionRules: finalData.resolutionRules, term: definedness.term, fault: definedness.fault })
    }

    try {
      // 1. Create the prediction (as draft)
      const created = await createDraftForecast(finalData, { isPublic, asDaatan: isAdmin && asDaatan })
      if (!created.ok) throw publishFailure(created.error, 'createFailed')
      const prediction = created.data

      // 2. Publish the prediction (DRAFT -> ACTIVE)
      const publishedResult = await publishForecast(prediction.id)
      if (!publishedResult.ok) throw publishFailure(publishedResult.error, 'publishFailed')

      // Success: redirect to the new prediction page. The form resets the next time
      // this page is shown (see `published`), not now — resetting here would flash
      // the empty input step before the navigation lands.
      published.current = true
      router.push(`/forecasts/${prediction.id}?newly_created=true`)
    } catch (err) {
      dispatch({
        type: 'publishFailed',
        message: err instanceof Error ? err.message : t('publishError'),
        suggestedDeadline: err instanceof PublishRefused ? err.suggestedDeadline : null,
      })
    }
  }

  const handleSaveEdit = () => {
    if (editForm) {
      // #2166: decided on the state before the save, which uses up the re-check.
      const recheck = editNeedsDefinednessRecheck(state)
      dispatch({ type: 'editSaved' })
      // The re-check sends only the claim and rules, which the save keeps as edited.
      if (recheck) void recheckDefinedness(editForm)
    }
  }

  // editForm stores a UTC ISO string; DateTimeField takes local "YYYY-MM-DDTHH:MM"
  // (and holds '' after invalid input).
  const resolveByDate = editForm?.resolveByDatetime ? new Date(editForm.resolveByDatetime) : null
  const resolveByInputValue = resolveByDate && !isNaN(resolveByDate.getTime())
    ? toLocalDatetimeInput(resolveByDate)
    : ''

  // Tag management in edit mode
  const tagLimitReached = (editForm?.tags?.length ?? 0) >= MAX_FORECAST_TAGS
  const addTag = () => {
    if (!editForm || !newTag.trim() || tagLimitReached) return
    dispatch({ type: 'editChanged', patch: { tags: normalizeForecastTags([...(editForm.tags || []), newTag]) } })
    setNewTag('')
  }

  const removeTag = (tag: string) => {
    if (editForm) {
      dispatch({ type: 'editChanged', patch: { tags: (editForm.tags || []).filter(t => t !== tag) } })
    }
  }

  // Option management in edit mode
  const handleOptionChange = (index: number, value: string) => {
    if (!editForm) return
    const newOptions = [...(editForm.options || [])]
    newOptions[index] = value
    dispatch({ type: 'editChanged', patch: { options: newOptions } })
  }

  const addOption = () => {
    if (!editForm) return
    if ((editForm.options || []).length < 10) {
      dispatch({ type: 'editChanged', patch: { options: [...(editForm.options || []), ''] } })
    }
  }

  const removeOption = (index: number) => {
    if (!editForm) return
    const newOptions = (editForm.options || []).filter((_, i) => i !== index)
    dispatch({ type: 'editChanged', patch: { options: newOptions } })
  }

  // Five honest progress rows. The search + found rows drop out for the
  // source-free path (skipSources), which goes check → analyze → finalize.
  type StepperRow = { n: number; Icon: LucideIcon; label: string; detail?: string | null; pulse?: boolean }
  const stepperRows: StepperRow[] = [
    { n: 1, Icon: ShieldCheck, label: t('checkingStep') },
    ...(!skipSources
      ? [
          { n: 2, Icon: Search, label: t('searchingStep') },
          {
            n: 3,
            Icon: Newspaper,
            label: t('foundStep'),
            detail: articlesFound > 0 ? (sourcesSummary || t('sourcesFound', { count: articlesFound })) : null,
          },
        ]
      : []),
    { n: 4, Icon: FileText, label: t('aiAnalysisStep'), detail: phase === 4 ? ANALYZING_MESSAGES[analyzingMsgIdx] : null, pulse: true },
    { n: 5, Icon: Sparkles, label: t('finalizeStep') },
  ]

  return (
    <div className="space-y-6">
      {/* Input Step */}
      {step === 'input' && (
        <div className="bg-navy-700 border border-navy-600 rounded-3xl p-6 sm:p-8 shadow-xs">
          <label htmlFor="prediction-input" className="block text-sm font-bold text-text-secondary mb-3">
            {t('inputLabel')}
          </label>
          <textarea
            id="prediction-input"
            value={userInput}
            onChange={(e) => handleUserInputChange(e.target.value)}
            placeholder={t('inputPlaceholder')}
            className="w-full px-4 py-3 bg-navy-800 text-white placeholder:text-text-subtle border border-navy-600 rounded-xl focus:outline-hidden focus:ring-2 focus:ring-cobalt focus:border-transparent resize-none"
            rows={3}
            maxLength={1000} // Increased for URLs
          />
          <div className="flex justify-between items-center mt-2">
            <span className="text-xs text-gray-500">{t('charCount', { count: userInput.length })}</span>
            {/https?:\/\/[^\s]+/i.test(userInput) && (
              <span className="text-xs text-blue-600 font-medium">{t('urlDetected')}</span>
            )}
          </div>

          <label className="flex items-center gap-3 mt-4 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={skipSources}
              onChange={(e) => dispatch({ type: 'skipSourcesChanged', value: e.target.checked })}
              className="w-4 h-4 rounded-sm border-navy-500 bg-navy-800 accent-cobalt"
            />
            <span className="text-sm text-text-secondary">
              {t('skipSources')}
              <span className="block text-xs text-gray-500 font-normal">{t('skipSourcesHint')}</span>
            </span>
          </label>

          {error && (
            <div className="mt-4 bg-red-900/20 border border-red-800/50 text-red-400 px-4 py-3 rounded-xl text-sm flex items-start gap-2">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <Button
            onClick={() => { dispatch({ type: 'definednessRecheckReset' }); void handleGenerate() }}
            disabled={!userInput.trim() || userInput.length < 5}
            fullWidth
            size="xl"
            leftIcon={<Sparkles className="w-5 h-5" />}
            className="mt-6"
          >
            {t('generate')}
          </Button>

          <div className="mt-8 pt-6 border-t border-navy-600">
            <p className="text-sm font-bold text-text-secondary mb-3">{t('examplesLabel')}</p>
            <div className="space-y-2">
              {examples.map((example, i) => (
                <button
                  key={i}
                  onClick={() => dispatch({ type: 'inputChanged', value: example })}
                  className="block w-full text-left px-4 py-2 text-sm text-gray-400 hover:bg-navy-800 rounded-lg transition-colors truncate"
                >
                  • {example}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Progress Steps */}
      {(['checking', 'searching', 'analyzing', 'generating'] as Step[]).includes(step) && (
        <div className="bg-navy-700 border border-navy-600 rounded-3xl p-8 shadow-xs">
          <div className="max-w-md mx-auto">
            <div className="flex items-center justify-center mb-6">
              <Loader2 className="w-12 h-12 text-blue-600 animate-spin" />
            </div>

            <div className="space-y-4">
              {stepperRows.map((row) => {
                const state = phase > row.n ? 'done' : phase === row.n ? 'active' : 'pending'
                const Icon = row.Icon
                return (
                  <div
                    key={row.n}
                    className={`flex items-center gap-3 ${
                      state === 'active' ? 'text-blue-600' : state === 'done' ? 'text-green-600' : 'text-gray-500'
                    }`}
                  >
                    <Icon className="w-5 h-5" />
                    <div className="flex-1">
                      <span className="font-medium">{row.label}</span>
                      {row.detail && (row.pulse
                        ? <p className="text-xs text-gray-400 mt-0.5 animate-pulse">{row.detail}</p>
                        : <span className="ml-2 text-sm text-gray-400">({row.detail})</span>
                      )}
                    </div>
                    {state === 'done' && <span className="text-green-600 text-sm">✓</span>}
                  </div>
                )
              })}
            </div>

            {/* Current status message + elapsed timer */}
            <div className="mt-5 flex items-center justify-between text-xs text-gray-500">
              <span className="italic">{progressMessage}</span>
              {elapsedSeconds > 2 && (
                <span className="tabular-nums">{elapsedSeconds}s</span>
              )}
            </div>

            {predictionPreview && (
              <div className="mt-6 p-4 bg-cobalt/10 border border-cobalt/30 rounded-xl">
                <p className="text-sm font-bold text-blue-900 mb-2">{t('previewLabel')}</p>
                <p className="text-sm text-cobalt-light">{predictionPreview.claim}</p>
                <p className="text-xs text-blue-600 mt-1">
                  {t('resolvesOn', { date: new Date(predictionPreview.resolveBy).toLocaleDateString(intlLocale(locale)) })}
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Error Step */}
      {step === 'error' && (
        <div className="bg-navy-700 border border-navy-600 rounded-3xl p-8 shadow-xs">
          <div className="max-w-md mx-auto text-center">
            <div className="flex items-center justify-center mb-4">
              <div className="w-16 h-16 bg-red-100 rounded-full flex items-center justify-center">
                <AlertCircle className="w-8 h-8 text-red-600" />
              </div>
            </div>
            <h3 className="text-lg font-bold text-white mb-2">{t('errorTitle')}</h3>
            <p className="text-gray-300 mb-4">{error}</p>
            {noArticlesDetails && (
              <div className="text-left text-sm bg-navy-800 border border-navy-600 rounded-lg p-4 mb-4 space-y-2">
                <div>
                  <span className="text-gray-400">{t('searchedFor')}: </span>
                  <span className="text-white font-mono wrap-break-word">{noArticlesDetails.searchedFor}</span>
                </div>
                <div className="text-gray-300">{t('whatToTryNextHeader')}</div>
                <ul className="list-disc list-inside text-gray-300 space-y-1">
                  <li>{t('hintRephrase')}</li>
                  {noArticlesDetails.isNonLatin && <li>{t('hintTryEnglish')}</li>}
                  {noArticlesDetails.isUrl && <li>{t('hintUrlFailed')}</li>}
                  <li>{t('hintBeMoreSpecific')}</li>
                </ul>
              </div>
            )}
            <div className="flex flex-col sm:flex-row gap-3 justify-center">
              <button
                onClick={handleTryAgain}
                className="bg-blue-600 text-white px-6 py-3 rounded-xl font-bold hover:bg-blue-700 transition-colors"
              >
                {t('tryAgain')}
              </button>
              {noArticlesDetails && (
                <button
                  onClick={handleSkipSourcesAndRetry}
                  className="bg-navy-600 text-white px-6 py-3 rounded-xl font-bold hover:bg-navy-500 transition-colors border border-navy-500"
                >
                  {t('skipSourcesAndRetry')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Review Step */}
      {step === 'review' && generated && (
        <div className="bg-navy-700 border border-navy-600 rounded-3xl p-6 sm:p-8 shadow-xs space-y-6">
          <div className="flex justify-between items-start border-b border-navy-600 pb-4">
            <div>
              <h2 className="text-xl font-bold text-white mb-1">{t('reviewTitle')}</h2>
              <p className="text-sm text-gray-300">
                {t('reviewSubtitle')}
              </p>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              {/* Start over is also at the bottom, below the fold on a desktop review —
                  Andrey looked for it up here (daatan#2195). */}
              <button
                onClick={handleTryAgain}
                disabled={isPublishing}
                className="flex items-center gap-2 px-3 py-2 text-sm text-gray-400 rounded-lg hover:text-gray-200 hover:bg-navy-600 transition-colors disabled:opacity-50 disabled:pointer-events-none"
              >
                <ArrowLeft className="w-4 h-4" />
                {t('startOver')}
              </button>
              {isEditing ? (
                // Deliberately low-key: Save Changes below is the primary action. Rewrite sends
                // the claim back to the AI, which can undo the author's own fixes (#2135).
                <button
                  onClick={handleRegenerateFromEdit}
                  className="flex items-center gap-2 px-3 py-2 text-sm text-gray-400 rounded-lg hover:text-gray-200 hover:bg-navy-600 transition-colors"
                  title={t('rewriteWithAiTooltip')}
                >
                  <Sparkles className="w-4 h-4" />
                  {t('rewriteWithAi')}
                </button>
              ) : (
                <>
                  <button
                    onClick={() => { dispatch({ type: 'definednessRecheckReset' }); void handleGenerate() }}
                    className="p-2 text-gray-500 hover:text-blue-600 hover:bg-cobalt/10 rounded-lg transition-colors"
                    title={t('regenerate')}
                  >
                    <RotateCcw className="w-5 h-5" />
                  </button>
                  <button
                    onClick={() => dispatch({ type: 'editStarted' })}
                    className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-blue-600 bg-cobalt/10 rounded-lg hover:bg-blue-100 transition-colors"
                  >
                    <Edit2 className="w-4 h-4" />
                    {t('edit')}
                  </button>
                </>
              )}
            </div>
          </div>

          {originalLang && (
            <div className="flex items-start gap-2 rounded-xl border border-blue-500/30 bg-cobalt/10 px-4 py-3 text-sm text-blue-300">
              <Sparkles className="w-4 h-4 mt-0.5 shrink-0" />
              <span>
                {t('reviewInOriginal', {
                  language: new Intl.DisplayNames([locale], { type: 'language' }).of(originalLang) || originalLang,
                })}
              </span>
            </div>
          )}

          <div className="space-y-6">
            {/* Claim */}
            <div>
              <h3 className="text-sm font-bold text-text-secondary mb-2">{t('forecastClaim')}</h3>
              {isEditing ? (
                <textarea
                  dir="auto"
                  aria-label="Claim text"
                  value={editForm?.claimText}
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => dispatch({ type: 'editChanged', patch: { claimText: e.target.value } })}
                  className="w-full p-3 rounded-lg border border-navy-600 bg-navy-800 text-white focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                  rows={3}
                />
              ) : (
                <p className="text-lg text-white" dir="auto">{generated.claimText}</p>
              )}
            </div>

            {!isEditing && (
              <SimilarForecastsWarning claimText={generated.claimText} tags={generated.tags} />
            )}

            {!isEditing && (definedness || isRechecking) && (
              <div ref={choiceRef}>
                <WarningBanner icon={<AlertCircle className="w-4 h-4" />} title={isRechecking ? t('definednessRechecking') : definedness?.fault === 'compound' ? t('compoundTitle') : t('definednessTitle')}>
                  {definedness && !isRechecking && (
                    <div className="space-y-2">
                      <p className="text-sm text-text-secondary" dir="auto">{definedness.question}</p>
                      {(!definednessRechecked || definedness.fault === 'compound') && (
                        <>
                          <div className="flex flex-col gap-2">
                            {definedness.options.map(option => (
                              <button
                                key={option}
                                type="button"
                                dir="auto"
                                onClick={() => handlePickDefinednessOption(option)}
                                className="text-start text-sm px-3 py-2 rounded-lg border border-cobalt/40 text-text-primary hover:bg-cobalt/10 focus:outline-hidden focus:ring-2 focus:ring-cobalt transition-colors"
                              >
                                {option}
                              </button>
                            ))}
                          </div>
                          <button
                            type="button"
                            onClick={() => dispatch({ type: 'editStarted' })}
                            className="text-xs text-blue-500 hover:underline"
                          >
                            {t('definednessEditMyself')}
                          </button>
                        </>
                      )}
                      <p className="text-xs text-gray-500">
                        {definedness.fault === 'compound'
                          ? t('compoundHint')
                          : definednessRechecked ? t('definednessStillUnclearHint') : definedness.enforced ? t('definednessBlockedHint') : t('definednessAdvisoryHint')}
                      </p>
                    </div>
                  )}
                </WarningBanner>
              </div>
            )}

            {!isEditing && generated.ungroundedYears && generated.ungroundedYears.length > 0 && (
              <WarningBanner
                icon={<AlertCircle className="w-4 h-4" />}
                title={t('dateWarningTitle', { years: generated.ungroundedYears.join(', ') })}
              >
                <p className="text-xs text-gray-500">{t('dateWarningHint')}</p>
              </WarningBanner>
            )}

            {!isEditing && otherYear && (
              <WarningBanner
                icon={<AlertCircle className="w-4 h-4" />}
                title={t('assumedYearTitle', { date: formatDisplayDate(generated.resolveByDatetime, locale) })}
              >
                <p className="text-xs text-gray-500">{t('assumedYearHint')}</p>
                <button
                  type="button"
                  onClick={handleTakeOtherYear}
                  className="text-start text-sm px-3 py-2 rounded-lg border border-cobalt/40 text-text-primary hover:bg-cobalt/10 transition-colors"
                >
                  {t('assumedYearSwitch', { month: otherYear })}
                </button>
              </WarningBanner>
            )}

            {!isEditing && !otherYear && generated.dateBasis === 'assumed'
              && !generated.isDefaultHorizonDate && (
              <WarningBanner
                icon={<AlertCircle className="w-4 h-4" />}
                title={t('dateBasisWarningTitle')}
              >
                <p className="text-xs text-gray-500">{t('dateBasisWarningHint')}</p>
              </WarningBanner>
            )}

            {!isEditing && generated.groundedDate?.fired
              && generated.groundedDate.status === 'found' && generated.groundedDate.adopted && (
              <WarningBanner
                icon={<AlertCircle className="w-4 h-4" />}
                title={t('groundedDateNoticeTitle', {
                  event: generated.groundedDate.event,
                  date: formatDisplayDate(`${generated.groundedDate.date}T23:59:59Z`),
                })}
              >
                <p className="text-xs text-gray-500">{t('groundedDateNoticeHint')}</p>
              </WarningBanner>
            )}

            {!isEditing && generated.claimDeadlineMismatch && (
              <WarningBanner
                icon={<AlertCircle className="w-4 h-4" />}
                title={t('claimDeadlineMismatchWarningTitle', { date: formatDisplayDate(generated.claimDeadlineMismatch) })}
              >
                <p className="text-xs text-gray-500">{t('claimDeadlineMismatchWarningHint')}</p>
                {!generated.rulesDeadlineMismatch && takeDeadlineButton}
              </WarningBanner>
            )}

            {!isEditing && generated.rulesDeadlineMismatch && (
              <WarningBanner
                icon={<AlertCircle className="w-4 h-4" />}
                title={t('rulesDeadlineMismatchWarningTitle', { date: formatDisplayDate(generated.rulesDeadlineMismatch) })}
              >
                <p className="text-xs text-gray-500">{t('rulesDeadlineMismatchWarningHint')}</p>
                {takeDeadlineButton}
              </WarningBanner>
            )}

            {/* Resolution Date */}
            <div>
              <h3 className="text-sm font-bold text-text-secondary mb-2">{t('resolutionDate')}</h3>
              {isEditing ? (
                <DateTimeField
                  value={resolveByInputValue}
                  onChange={(value) => {
                    dispatch({ type: 'editChanged', patch: { resolveByDatetime: value ? new Date(value).toISOString() : '' } })
                  }}
                  defaultTime="23:59"
                  min={toLocalDatetimeInput(new Date()).slice(0, 10)}
                  invalid={!!(resolveByDate && resolveByDate <= new Date())}
                />
              ) : (
                <p className="text-white">
                  {new Date(generated.resolveByDatetime).toLocaleString(intlLocale(locale), { month: 'long', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })}
                </p>
              )}
            </div>

            {/* Tags */}
            <div>
              <h3 className="text-sm font-bold text-text-secondary mb-2">{t('tags')}</h3>
              <div className="flex flex-wrap gap-2">
                {(isEditing ? editForm?.tags : generated.tags)?.map((tag: string, i: number) => (
                  <span key={i} className="inline-flex items-center gap-1 px-3 py-1 bg-navy-700 text-text-secondary rounded-full text-sm">
                    {tag}
                    {isEditing && (
                      <button onClick={() => removeTag(tag)} aria-label={`Remove tag ${tag}`} className="hover:text-red-500">
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </span>
                ))}
                {isEditing && tagLimitReached && (
                  <p className="text-xs text-text-secondary self-center" role="status">
                    {t('tagLimitReached', { max: MAX_FORECAST_TAGS })}
                  </p>
                )}
                {isEditing && !tagLimitReached && (
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={newTag}
                      onChange={e => setNewTag(e.target.value)}
                      onKeyDown={e => e.key === 'Enter' && addTag()}
                      placeholder={t('addTagPlaceholder')}
                      aria-label={t('addTagPlaceholder')}
                      className="px-3 py-1 rounded-full text-sm w-32 border border-navy-600 bg-navy-800 text-white focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                    />
                    <button onClick={addTag} aria-label="Add tag" className="p-1 text-blue-600 hover:bg-cobalt/10 rounded-full">
                      <Plus className="w-4 h-4" />
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Outcome Type & Options */}
            <div>
              <h3 className="text-sm font-bold text-text-secondary mb-2">{t('outcomeType')}</h3>
              <div className="flex items-center gap-2 mb-3">
                {generated.outcomeType === 'MULTIPLE_CHOICE' ? (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-purple-100 text-purple-700 rounded-full text-sm font-medium">
                    <List className="w-4 h-4" />
                    {t('multipleChoice')}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-blue-100 text-cobalt-light rounded-full text-sm font-medium">
                    {t('binary')}
                  </span>
                )}
              </div>
              {((isEditing ? editForm?.outcomeType : generated.outcomeType) === 'MULTIPLE_CHOICE') && (
                <div>
                  <h4 className="text-sm font-medium text-gray-300 mb-2">{t('options')}</h4>
                  {isEditing ? (
                    <div className="space-y-2">
                      {(editForm?.options || []).map((option: string, index: number) => (
                        <div key={index} className="flex gap-2">
                          <span className="flex items-center justify-center w-8 text-sm text-gray-400">
                            {index + 1}.
                          </span>
                          <input
                            type="text"
                            value={option}
                            onChange={(e) => handleOptionChange(index, e.target.value)}
                            placeholder={t('optionPlaceholder', { n: index + 1 })}
                            aria-label={t('optionPlaceholder', { n: index + 1 })}
                            className="flex-1 px-3 py-2 rounded-lg text-sm border border-navy-600 bg-navy-800 text-white focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                            maxLength={500}
                          />
                          {(editForm?.options || []).length > 2 && (
                            <button
                              type="button"
                              onClick={() => removeOption(index)}
                              className="p-2 text-gray-400 hover:text-red-500 transition-colors"
                              aria-label={t('removeOptionLabel', { n: index + 1 })}
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      ))}
                      {(editForm?.options || []).length < 10 && (
                        <button
                          type="button"
                          onClick={addOption}
                          className="flex items-center gap-1.5 text-blue-600 hover:text-cobalt-light text-sm mt-1"
                        >
                          <Plus className="w-4 h-4" />
                          {t('addOption')}
                        </button>
                      )}
                    </div>
                  ) : (
                    <ol className="space-y-1.5">
                      {(generated.options || []).map((option, index) => (
                        <li key={index} className="flex items-center gap-2 text-mist">
                          <span className="flex items-center justify-center w-6 h-6 bg-navy-700 text-gray-500 rounded-full text-xs font-medium">
                            {index + 1}
                          </span>
                          {option}
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              )}
            </div>

            {/* Context */}
            <div>
              <h3 className="text-sm font-bold text-text-secondary mb-2">{t('context')}</h3>
              {isEditing ? (
                <textarea
                  dir="auto"
                  aria-label="Context"
                  value={editForm?.detailsText}
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => dispatch({ type: 'editChanged', patch: { detailsText: e.target.value } })}
                  className="w-full p-3 rounded-lg border border-navy-600 bg-navy-800 text-white focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                  rows={4}
                />
              ) : (
                <p className="text-text-secondary" dir="auto">{generated.detailsText}</p>
              )}
            </div>

            {/* Resolution Rules */}
            <div>
              <h3 className="text-sm font-bold text-text-secondary mb-2">{t('resolutionRules')}</h3>
              {!isEditing && generated.rulesDirection?.direction === 'inverted' && (
                <WarningBanner icon={<AlertCircle className="w-4 h-4" />} title={t('rulesDirectionWarningTitle')}>
                  <p className="text-xs text-gray-500">{t('rulesDirectionWarningHint')}</p>
                </WarningBanner>
              )}
              {!isEditing && stricterRules && (
                <WarningBanner icon={<AlertCircle className="w-4 h-4" />} title={t('rulesStrengthTitle')}>
                  <div className="space-y-2">
                    <p className="text-sm text-text-secondary" dir="auto">{t('rulesStrengthYesTrigger', { trigger: stricterRules.yesTrigger })}</p>
                    {stricterRules.fixedRules && (
                      <>
                        <p className="text-xs text-gray-500">{t('rulesStrengthProposal')}</p>
                        <p className="text-sm text-text-primary italic" dir="auto">{stricterRules.fixedRules}</p>
                        <button
                          type="button"
                          onClick={() => dispatch({ type: 'stricterRulesApplied' })}
                          className="text-start text-sm px-3 py-2 rounded-lg border border-cobalt/40 text-text-primary hover:bg-cobalt/10 transition-colors"
                        >
                          {t('rulesStrengthUseStricter')}
                        </button>
                      </>
                    )}
                    <p className="text-xs text-gray-500">{t('rulesStrengthHint')}</p>
                  </div>
                </WarningBanner>
              )}
              {isEditing ? (
                <textarea
                  dir="auto"
                  aria-label="Resolution rules"
                  value={editForm?.resolutionRules}
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => dispatch({ type: 'editChanged', patch: { resolutionRules: e.target.value } })}
                  className="w-full p-3 rounded-lg border border-navy-600 bg-navy-800 text-white focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                  rows={2}
                />
              ) : (
                <p className="text-text-secondary italic" dir="auto">{generated.resolutionRules}</p>
              )}
            </div>

            {/* AI Probability Suggestion */}
            {!isEditing && (
              <div className="p-4 bg-purple-900/20 border border-purple-500/30 rounded-2xl">
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-bold text-purple-300 flex items-center gap-2">
                    <Sparkles className="w-4 h-4" />
                    {t('aiProbabilityGuess')}
                  </h3>
                  {generated.probabilitySuggestion == null && (
                    <Button
                      onClick={handleGuessChances}
                      loading={isGuessing}
                      size="sm"
                      variant="outline"
                      className="text-xs py-1 h-auto"
                    >
                      {t('guessChances')}
                    </Button>
                  )}
                </div>
                {generated.probabilitySuggestion != null ? (
                  <div className="space-y-2">
                    <div className="flex items-center gap-3">
                      <div className="text-3xl font-black text-purple-300">
                        {generated.probabilitySuggestion}%
                      </div>
                      <div className="text-sm text-text-secondary leading-tight">
                        {generated.probabilityReasoning}
                      </div>
                    </div>
                    <button
                      onClick={handleGuessChances}
                      className="text-[10px] uppercase tracking-wider font-bold text-purple-400 hover:text-purple-300 transition-colors"
                    >
                      {t('recalculate')}
                    </button>
                  </div>
                ) : !isGuessing && (
                  /* No number: either not asked yet (the hint), or the model
                     abstained on a claim too vague to estimate (#1657). The model's
                     reasoning is free text in whatever register it chose ("not enough
                     information"), so the heading is ours and fixed (daatan#1806); the
                     reasoning stays underneath as what is missing, which is what the
                     drafter needs. */
                  generated.probabilityReasoning ? (
                    <div className="space-y-1" data-testid="guess-abstained">
                      <p className="text-xs font-semibold text-purple-300">{t('guessAbstainTitle')}</p>
                      <p className="text-xs text-text-secondary" dir="auto">
                        {t('guessAbstainMissing')} {generated.probabilityReasoning}
                      </p>
                    </div>
                  ) : (
                    <p className="text-xs text-text-secondary">{t('probabilityHint')}</p>
                  )
                )}
              </div>
            )}

            {!generated.market && marketSuggestion && (
              <MarketSuggestionCard
                match={marketSuggestion}
                onLink={linkSuggestedMarket}
                onDismiss={() => dispatch({ type: 'marketDismissed' })}
              />
            )}

            {/* Linked market */}
            {generated.market && (
              <div>
                <h3 className="text-sm font-bold text-text-secondary mb-2">{t('marketLinked')}</h3>
                <a
                  href={generated.market.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between gap-4 p-4 border border-emerald-500/30 bg-emerald-500/10 rounded-xl hover:border-emerald-400 transition-colors"
                >
                  <div className="min-w-0">
                    <p className="font-medium text-white mb-1 wrap-break-word" dir="auto">{generated.market.question}</p>
                    <p className="text-sm text-gray-500 inline-flex items-center gap-1">
                      {generated.market.providerLabel}
                      <ExternalLink className="w-3 h-3" />
                    </p>
                  </div>
                  {generated.market.probability != null && (
                    <div className="text-2xl font-black text-emerald-400 shrink-0">
                      {generated.market.probability}%
                    </div>
                  )}
                </a>
                <p className="mt-2 flex items-start gap-1.5 text-xs text-gray-400">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-px" />
                  <span>{t('marketNotIdentical', { provider: generated.market.providerLabel })}</span>
                </p>
              </div>
            )}

            {/* News Anchor */}
            {generated.newsAnchor ? (
              <div>
                <h3 className="text-sm font-bold text-text-secondary mb-2">{t('newsAnchor')}</h3>
                <a
                  href={generated.newsAnchor.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block p-4 border border-navy-600 rounded-xl hover:border-blue-300 hover:bg-cobalt/10 transition-colors"
                >
                  <p className="font-medium text-white mb-1">{generated.newsAnchor.title}</p>
                  {generated.newsAnchor.source && (
                    <p className="text-sm text-gray-500">{generated.newsAnchor.source}</p>
                  )}
                </a>
              </div>
            ) : generated.market ? null : (
              <div>
                <h3 className="text-sm font-bold text-text-secondary mb-2">{t('sourceLabel')}</h3>
                <div className="p-4 border border-purple-500/30 bg-purple-500/10 rounded-xl">
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-purple-400 px-2 py-0.5 bg-purple-500/20 rounded-full mb-1">{t('personal')}</span>
                  <p className="text-sm text-gray-400">{t('personalHint')}</p>
                </div>
              </div>
            )}
          </div>

          <div className="pt-6 border-t border-navy-600 space-y-3">
            {/* Visibility toggle */}
            {!isEditing && (
              <button
                type="button"
                onClick={() => setIsPublic(v => !v)}
                className={`w-full flex items-center justify-between px-4 py-3 rounded-xl border text-sm font-medium transition-colors ${
                  isPublic
                    ? 'bg-teal/10 text-teal border-green-200 hover:bg-green-100'
                    : 'bg-navy-800 text-gray-400 border-navy-600 hover:bg-navy-700'
                }`}
              >
                <span>{isPublic ? t('visibilityPublic') : t('visibilityUnlisted')}</span>
                {isPublic ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
              </button>
            )}
            {!isEditing && isAdmin && <PublishAsDaatanToggle checked={asDaatan} onChange={setAsDaatan} />}

            {!isEditing && generated?.probabilitySuggestion == null && (
              <p className="text-xs text-amber-500 -mt-2">{t('noAiEstimateWarning')}</p>
            )}

            {/* Publish failures were only rendered on the input/error steps, so a
                rejected publish left the review screen unchanged (#1787). */}
            {error && !isEditing && (
              <div role="alert" className="bg-red-900/20 border border-red-800/50 text-red-400 px-4 py-3 rounded-xl text-sm flex items-start gap-2">
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                <div className="space-y-2">
                  <p>{error}</p>
                  {!generated?.claimDeadlineMismatch && !generated?.rulesDeadlineMismatch && takeDeadlineButton}
                </div>
              </div>
            )}

            <div className="flex gap-3">
              {isEditing ? (
                <>
                  <Button
                    onClick={handleSaveEdit}
                    fullWidth
                    size="xl"
                    className="bg-green-600 hover:bg-green-700"
                  >
                    {t('saveChanges')}
                  </Button>
                  <Button
                    onClick={() => dispatch({ type: 'editCancelled' })}
                    variant="outline"
                    size="xl"
                  >
                    {t('cancel')}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    onClick={blockedBy === 'choose' ? showChoice : handleCreatePrediction}
                    loading={isPublishing}
                    disabled={blockedBy === 'rechecking' || blockedBy === 'guessing'}
                    fullWidth
                    size="xl"
                    leftIcon={blockedBy === 'choose' ? <AlertCircle className="w-5 h-5" /> : <Sparkles className="w-5 h-5" />}
                  >
                    {isPublishing
                      ? t('publishingProgress')
                      : blockedBy
                        ? t(PUBLISH_BLOCK_LABEL_KEYS[blockedBy])
                        : definedness && definednessRechecked && definedness.fault !== 'compound' ? t('definednessPublishAnyway') : t('confirmPublish')}
                  </Button>
                  <Button
                    onClick={handleTryAgain}
                    disabled={isPublishing}
                    variant="outline"
                    size="xl"
                    leftIcon={<ArrowLeft className="w-5 h-5" />}
                  >
                    {t('startOver')}
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
