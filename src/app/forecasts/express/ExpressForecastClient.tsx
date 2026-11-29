'use client'

import { useState, useEffect, useRef, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import { Sparkles, Search, FileText, Loader2, AlertCircle, Edit2, RotateCcw, ArrowLeft, X, Plus, List, Trash2, Eye, EyeOff, ShieldCheck, Newspaper, ExternalLink, Info, type LucideIcon } from 'lucide-react'
import { useTranslations, useLocale } from 'next-intl'
import { Button } from '@/components/ui/Button'
import { DateTimeField } from '@/components/ui/DateTimeField'
import { SimilarForecastsWarning } from '@/components/forecasts/SimilarForecastsWarning'
import { WarningBanner } from '@/components/ui/WarningBanner'
import { MarketSuggestionCard, type MarketMatch } from '@/components/forecasts/MarketSuggestionCard'
import { useCapabilities } from '@/components/CapabilitiesProvider'
import { createClientLogger } from '@/lib/client-logger'
import { toLocalDatetimeInput, formatDisplayDate, intlLocale } from '@/lib/utils/date'
import { findClaimTextDeadlineMismatch } from '@/lib/utils/extractDatesFromText'
import { MAX_FORECAST_TAGS, normalizeForecastTags } from '@/lib/forecast-tags'
import type { DateBasis, GroundedDateOutcome } from '@/lib/llm/expressPrediction'
import { PublishAsDaatanToggle } from '@/components/forecasts/PublishAsDaatanToggle'

const log = createClientLogger('ExpressForecast')

interface ExpressForecastClientProps {
  userId: string
  /** Shows the admin-only "publish as Daatan" option (#2301); the API enforces it too. */
  isAdmin?: boolean
  initialInput?: string
  onInputChange?: (val: string) => void
}

export interface GeneratedPrediction {
  claimText: string
  resolveByDatetime: string
  detailsText: string
  tags: string[]
  resolutionRules: string
  outcomeType: 'BINARY' | 'MULTIPLE_CHOICE'
  options: string[]
  probabilitySuggestion: number | null
  probabilityReasoning: string
  newsAnchor: {
    url: string
    title: string
    snippet: string
    source?: string
  } | null
  additionalLinks: Array<{
    url: string
    title: string
  }>
  externalMarketId?: string | null
  market?: {
    provider: string
    providerLabel: string
    question: string
    url: string
    probability: number | null
  } | null
  ungroundedYears?: string[]
  dateBasis?: DateBasis
  // Whether resolveByDatetime is the server's own rule 3/3a default (end-of-year
  // or +5-year horizon), computed server-side in expressPrediction.ts — the
  // +5-year calendar math is timezone-sensitive, so it must not be recomputed here.
  isDefaultHorizonDate?: boolean
  // #1706 option 2: set when the resolution date came from the web-grounded event-date
  // lookup. The lookup names the event it dated, and that is what the author has to
  // check — it can date a real event that isn't the one this forecast hinges on.
  groundedDate?: GroundedDateOutcome
  // #1706 proposal 5: ISO date extracted from claimText that disagrees with
  // resolveByDatetime (POST /api/forecasts' #1404 cross-check, run here too so
  // it surfaces on the review screen instead of only at publish time). Null when
  // the claim has no explicit date phrase or it agrees with resolveByDatetime.
  claimDeadlineMismatch?: string | null
  // #1813: 'inverted' when the server could not make the rules resolve YES on the
  // claim being true. Inverted rules it could fix arrive already fixed.
  rulesDirection?: { direction: string } | null
  // #2166: 'unclear' when a deciding term has two common readings or the rules contradict
  // the claim. The author picks a corrected claim (re-drafted from it) or edits by hand
  // (re-checked once). `enforced` = publishing stays blocked until then.
  definedness?: {
    verdict: 'ok' | 'unclear' | 'error'
    enforced: boolean
    term: string
    question: string
    options: string[]
  } | null
  localized?: {
    language: string
    claimText: string
    detailsText: string
    resolutionRules: string
    options: string[]
  } | null
}

type Step = 'input' | 'checking' | 'searching' | 'analyzing' | 'generating' | 'review' | 'error'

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

export default function ExpressForecastClient({
  userId,
  isAdmin = false,
  initialInput = '',
  onInputChange
}: ExpressForecastClientProps) {
  const t = useTranslations('expressForecast')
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
  const [userInput, setUserInput] = useState(initialInput)
  const [analyzingMsgIdx, setAnalyzingMsgIdx] = useState(0)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const startTimeRef = useRef<number | null>(null)

  const handleUserInputChange = (val: string) => {
    setUserInput(val)
    onInputChange?.(val)
  }
  const [step, setStep] = useState<Step>('input')
  // 1..5 honest progress phase for the stepper (0 = idle):
  // 1 check · 2 search · 3 found · 4 analyze+draft · 5 finalize
  const [phase, setPhase] = useState(0)
  const [error, setError] = useState('')
  const [generated, setGenerated] = useState<GeneratedPrediction | null>(null)
  // daatan#2069: a high-similarity market offered on the review screen when the
  // input didn't already link one (a pasted market URL links it directly).
  const { externalMarkets } = useCapabilities()
  const [marketSuggestion, setMarketSuggestion] = useState<MarketMatch | null>(null)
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
  const [progressMessage, setProgressMessage] = useState('')
  const [articlesFound, setArticlesFound] = useState(0)
  const [sourcesSummary, setSourcesSummary] = useState('')
  const [predictionPreview, setPredictionPreview] = useState<{ claim: string; resolveBy: string } | null>(null)

  const [skipSources, setSkipSources] = useState(false)
  const [noArticlesDetails, setNoArticlesDetails] = useState<{
    searchedFor: string
    isUrl: boolean
    isNonLatin: boolean
  } | null>(null)
  const [isEditing, setIsEditing] = useState(false)
  // Non-null when the user typed in a non-English language: the preview/edit is shown in
  // that language; the English canonical is re-derived on create (createForecast).
  const [originalLang, setOriginalLang] = useState<string | null>(null)
  const [isPublishing, setIsPublishing] = useState(false)
  // #2166: the one re-check the author gets — a picked option or a hand edit. After it, a
  // claim that is still unclear can be published anyway (the override is logged).
  const [definednessRechecked, setDefinednessRechecked] = useState(false)
  const [isRechecking, setIsRechecking] = useState(false)
  const [isGuessing, setIsGuessing] = useState(false)
  const [isPublic, setIsPublic] = useState(true)
  const [asDaatan, setAsDaatan] = useState(false)
  const [editForm, setEditForm] = useState<GeneratedPrediction | null>(null)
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

  const handleGenerate = async (inputOverride?: string) => {
    const input = inputOverride ?? userInput
    if (!input.trim() || input.length < 5) {
      setError(t('minCharError'))
      return
    }

    // URL detection for UI feedback — a link pasted anywhere (even alongside
    // text) is honored as the news anchor server-side, so flag it here too.
    const isUrl = /https?:\/\/[^\s]+/i.test(input)

    setError('')
    setStep('checking')
    setPhase(1)
    setProgressMessage(t('checkingMsg'))
    setArticlesFound(0)
    setSourcesSummary('')
    setPredictionPreview(null)

    try {
      const response = await fetch('/api/forecasts/express/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userInput: input, skipSources }),
      })

      if (!response.ok) {
        throw new Error(t('failedGenerate'))
      }

      const reader = response.body?.getReader()
      const decoder = new TextDecoder()

      if (!reader) {
        throw new Error(t('failedGenerate'))
      }

      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        const chunk = decoder.decode(value)
        const lines = chunk.split('\n').filter(line => line.trim())

        for (const line of lines) {
          try {
            const data = JSON.parse(line)

            if (data.stage === 'checking') {
              setStep('checking')
              setPhase(1)
              setProgressMessage(data.data?.message || t('checkingMsg'))
            } else if (data.stage === 'searching') {
              setStep('searching')
              setPhase(2)
              setProgressMessage(data.data?.message || t('searchingMsg'))
            } else if (data.stage === 'found_articles') {
              setArticlesFound(data.data?.count || 0)
              setSourcesSummary(data.data?.sources || '')
              setProgressMessage(data.data?.message || t('foundSources', { count: data.data?.count ?? 0 }))
              setStep('analyzing')
              setPhase(3)
            } else if (data.stage === 'analyzing') {
              setStep('analyzing')
              setPhase(4)
              setProgressMessage(data.data?.message || t('analyzingMsg'))
            } else if (data.stage === 'prediction_formed') {
              setStep('generating')
              setPhase(5)
              setProgressMessage(data.data?.message || t('predictionFormed'))
              if (data.data?.preview) {
                setPredictionPreview(data.data.preview)
              }
            } else if (data.stage === 'finalizing') {
              setPhase(5)
              setProgressMessage(data.data?.message || t('finalizingMsg'))
            } else if (data.stage === 'complete') {
              // Non-Latin input → show/edit the preview in the author's language; the
              // English fields stay under the hood (createForecast re-derives them).
              const loc = data.data.localized
              const display = loc
                ? { ...data.data, claimText: loc.claimText, detailsText: loc.detailsText, resolutionRules: loc.resolutionRules, options: loc.options }
                : data.data
              setOriginalLang(loc?.language ?? null)
              setGenerated(display)
              setEditForm(display) // Initialize edit form
              setStep('review')
              if (externalMarkets && !data.data.externalMarketId) {
                // English claim, not the localized one — markets are matched in English.
                void fetchMarketSuggestion(data.data.claimText, data.data.resolveByDatetime)
              }
            } else if (data.stage === 'error') {
              if (data.error === 'NO_ARTICLES_FOUND') {
                setError(data.message || t('noArticlesFound'))
                if (data.details) setNoArticlesDetails(data.details)
              } else if (data.error === 'OFFENSIVE_INPUT') {
                setError(data.message)
              } else if (data.message?.startsWith('OFFENSIVE_INPUT:')) {
                const aiReason = data.message.split('OFFENSIVE_INPUT:')[1].trim()
                setError(t('moderationPrefix', { reason: aiReason }))
              } else {
                setError(data.message || t('failedGenerate'))
              }
              setStep('error')
            }
          } catch (e) {
            log.error({ err: e }, 'Failed to parse stream data')
          }
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('somethingWrong'))
      setStep('error')
    }
  }

  const fetchMarketSuggestion = async (claimText: string, resolveBy: string | undefined) => {
    const requestId = ++suggestionRequest.current
    try {
      const deadline = resolveBy && !Number.isNaN(new Date(resolveBy).getTime())
        ? new Date(resolveBy).toISOString()
        : undefined
      const res = await fetch('/api/forecasts/suggest-market', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ claimText, ...(deadline ? { deadline } : {}) }),
      })
      if (!res.ok) return
      const data = await res.json()
      if (data.match && requestId === suggestionRequest.current) setMarketSuggestion(data.match)
    } catch {
      // best-effort — a missing suggestion never blocks creation
    }
  }

  const linkSuggestedMarket = () => {
    if (!marketSuggestion) return
    const linked = {
      externalMarketId: marketSuggestion.externalMarketId,
      market: {
        provider: marketSuggestion.provider,
        providerLabel: marketSuggestion.providerLabel,
        question: marketSuggestion.question,
        url: marketSuggestion.url,
        probability: marketSuggestion.yesProbability,
      },
    }
    setGenerated(g => (g ? { ...g, ...linked } : g))
    setEditForm(f => (f ? { ...f, ...linked } : f))
    setMarketSuggestion(null)
  }

  const handleTryAgain = () => {
    suggestionRequest.current++
    guessAbort.current?.abort()
    guessAbort.current = null
    setIsGuessing(false)
    setMarketSuggestion(null)
    setStep('input')
    setPhase(0)
    setError('')
    setGenerated(null)
    setEditForm(null)
    setIsEditing(false)
    setOriginalLang(null)
    setProgressMessage('')
    setArticlesFound(0)
    setSourcesSummary('')
    setPredictionPreview(null)
    setNoArticlesDetails(null)
    setDefinednessRechecked(false)
  }

  // #2166: a picked reading is re-drafted through the whole pipeline, so the deadline, rules,
  // estimate and checks all follow it. It uses up the author's one re-check.
  const handlePickDefinednessOption = (option: string) => {
    handleUserInputChange(option)
    setDefinednessRechecked(true)
    setMarketSuggestion(null)
    void handleGenerate(option)
  }

  const recheckDefinedness = async (draft: GeneratedPrediction) => {
    setIsRechecking(true)
    try {
      const res = await fetch('/api/forecasts/express/definedness', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'recheck', userInput, claimText: draft.claimText, resolutionRules: draft.resolutionRules }),
      })
      const data = res.ok ? await res.json() : null
      setGenerated(g => (g ? { ...g, definedness: data?.definedness ?? null } : g))
    } catch {
      // Fails open, like the check itself.
      setGenerated(g => (g ? { ...g, definedness: null } : g))
    } finally {
      setIsRechecking(false)
    }
  }

  const definedness = generated?.definedness?.verdict === 'unclear' ? generated.definedness : null
  const definednessBlocksPublish = !!definedness?.enforced && !definednessRechecked

  useEffect(() => {
    if (!published.current) return
    published.current = false
    handleTryAgain()
    setUserInput('')
    setIsPublishing(false)
    // Mount/reveal only.
  }, [])

  const handleSkipSourcesAndRetry = () => {
    setSkipSources(true)
    setNoArticlesDetails(null)
    setError('')
    handleGenerate()
  }

  const handleRegenerateFromEdit = () => {
    if (editForm?.claimText) {
      setUserInput(editForm.claimText)
      setStep('input')
      setIsEditing(false)
      // Delay to ensure state update before triggering
      setTimeout(() => {
        handleGenerate()
      }, 50)
    }
  }

  const handleGuessChances = async () => {
    if (!generated) return
    guessAbort.current?.abort()
    const controller = new AbortController()
    guessAbort.current = controller
    setIsGuessing(true)
    setError('')

    try {
      const articles = [
        ...(generated.newsAnchor ? [{ title: generated.newsAnchor.title, source: generated.newsAnchor.source || 'News', snippet: generated.newsAnchor.snippet }] : []),
        ...generated.additionalLinks.map(l => ({ title: l.title, source: 'Related', snippet: '' }))
      ]

      const response = await fetch('/api/forecasts/express/guess', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claimText: generated.claimText,
          detailsText: generated.detailsText,
          articles,
          marketProbability: generated.market?.probability ?? undefined,
        }),
        signal: controller.signal,
      })

      if (!response.ok) throw new Error(t('guessError'))
      const result = await response.json()

      // Functional update: the user may have edited fields while the guess ran.
      setGenerated(g => (g ? {
        ...g,
        probabilitySuggestion: result.probability,
        probabilityReasoning: result.reasoning,
      } : g))
    } catch (err) {
      if (controller.signal.aborted) return
      log.error({ err }, 'Guess chances error')
      setError(t('guessError'))
    } finally {
      if (guessAbort.current === controller) {
        guessAbort.current = null
        setIsGuessing(false)
      }
    }
  }

  const handleCreatePrediction = async () => {
    const finalData = isEditing ? editForm : generated
    if (!finalData) return

    const resolveBy = new Date(finalData.resolveByDatetime)
    if (isNaN(resolveBy.getTime()) || resolveBy <= new Date()) {
      setError(t('resolutionDateFutureError'))
      return
    }

    setIsPublishing(true)
    setError('')

    if (definedness) {
      // Published over a claim the judge still calls unclear (#2166) — logged, never blocking.
      void fetch('/api/forecasts/express/definedness', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'override', userInput, claimText: finalData.claimText, resolutionRules: finalData.resolutionRules, term: definedness.term }),
      }).catch(() => {})
    }

    try {
      // 1. Create the prediction (as draft)
      const createResponse = await fetch('/api/forecasts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claimText: finalData.claimText,
          detailsText: finalData.detailsText,
          resolutionRules: finalData.resolutionRules,
          resolveByDatetime: finalData.resolveByDatetime,
          outcomeType: finalData.outcomeType,
          outcomePayload: finalData.outcomeType === 'MULTIPLE_CHOICE' ? { options: finalData.options } : undefined,
          tags: normalizeForecastTags(finalData.tags),
          newsAnchorUrl: finalData.newsAnchor?.url || undefined,
          newsAnchorTitle: finalData.newsAnchor?.title || undefined,
          source: (finalData.newsAnchor || finalData.externalMarketId) ? undefined : 'manual',
          externalMarketId: finalData.externalMarketId || undefined,
          isPublic,
          asDaatan: isAdmin && asDaatan ? true : undefined,
          // A legitimate 0% suggestion is falsy but valid — only null/undefined
          // (no suggestion, or the model abstained per #1657) means "no estimate".
          confidence: finalData.probabilitySuggestion ?? undefined,
        }),
      })

      if (!createResponse.ok) {
        const errData = await createResponse.json()
        throw new Error(localizedValidationError(errData, t) ?? (errData.error || t('createFailed')))
      }

      const prediction = await createResponse.json()

      // 2. Publish the prediction (DRAFT -> ACTIVE)
      const publishResponse = await fetch(`/api/forecasts/${prediction.id}/publish`, {
        method: 'POST',
      })

      if (!publishResponse.ok) {
        const errData = await publishResponse.json()
        throw new Error(localizedValidationError(errData, t) ?? (errData.error || t('publishFailed')))
      }

      // Success: redirect to the new prediction page. The form resets the next time
      // this page is shown (see `published`), not now — resetting here would flash
      // the empty input step before the navigation lands.
      published.current = true
      router.push(`/forecasts/${prediction.id}?newly_created=true`)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('publishError'))
      setIsPublishing(false)
    }
  }

  const handleSaveEdit = () => {
    if (editForm) {
      // A flagged year stays suspect until it's gone from both the claim and the
      // date — an edit that leaves it in place hasn't fixed it. Any year the
      // author types themselves is grounded by definition, so filtering the
      // original flags is enough.
      const ungroundedYears = (generated?.ungroundedYears ?? []).filter(
        y => editForm.claimText.includes(y) || editForm.resolveByDatetime.startsWith(y),
      )
      // A date the author sets by hand is explicit by definition, same reasoning
      // as the ungroundedYears filter above.
      const dateBasis: DateBasis = editForm.resolveByDatetime !== generated?.resolveByDatetime
        ? 'explicit_in_claim'
        : (generated?.dateBasis ?? 'assumed')
      // Recomputed fresh rather than filtered like ungroundedYears above: an edit
      // to either the claim text or the date can newly introduce OR resolve a
      // mismatch, so the flag from generation is stale either way.
      const claimDeadlineMismatch = editForm.resolveByDatetime
        ? findClaimTextDeadlineMismatch(editForm.claimText, new Date(editForm.resolveByDatetime))?.toISOString() ?? null
        : null
      // Once the author moves the date it is no longer the looked-up one.
      const groundedDate = editForm.resolveByDatetime !== generated?.resolveByDatetime
        ? undefined
        : generated?.groundedDate
      // The suggestion was estimated for the generated claim; once the claim
      // changes it answers a different question (#1784). Null = "no estimate":
      // the author can re-guess, or the server-side creation estimate fills it.
      const claimChanged = editForm.claimText !== generated?.claimText
      const probabilitySuggestion = claimChanged ? null : editForm.probabilitySuggestion
      const probabilityReasoning = claimChanged ? '' : editForm.probabilityReasoning
      // The direction verdict was for the generated claim and rules; once the author
      // rewrites either, it no longer applies.
      const rulesDirection = claimChanged || editForm.resolutionRules !== generated?.resolutionRules
        ? null
        : generated?.rulesDirection
      const edited = { ...editForm, ungroundedYears, dateBasis, claimDeadlineMismatch, groundedDate, probabilitySuggestion, probabilityReasoning, rulesDirection }
      setGenerated(edited)
      setIsEditing(false)
      // #2166 escape hatch: an unclear claim the author rewrote is checked once more.
      if (definedness && !definednessRechecked && (claimChanged || editForm.resolutionRules !== generated?.resolutionRules)) {
        setDefinednessRechecked(true)
        void recheckDefinedness(edited)
      }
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
    setEditForm({
      ...editForm,
      tags: normalizeForecastTags([...(editForm.tags || []), newTag]),
    })
    setNewTag('')
  }

  const removeTag = (tag: string) => {
    if (editForm) {
      setEditForm({
        ...editForm,
        tags: (editForm.tags || []).filter(t => t !== tag)
      })
    }
  }

  // Option management in edit mode
  const handleOptionChange = (index: number, value: string) => {
    if (!editForm) return
    const newOptions = [...(editForm.options || [])]
    newOptions[index] = value
    setEditForm({ ...editForm, options: newOptions })
  }

  const addOption = () => {
    if (!editForm) return
    if ((editForm.options || []).length < 10) {
      setEditForm({ ...editForm, options: [...(editForm.options || []), ''] })
    }
  }

  const removeOption = (index: number) => {
    if (!editForm) return
    const newOptions = (editForm.options || []).filter((_, i) => i !== index)
    setEditForm({ ...editForm, options: newOptions })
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
              onChange={(e) => setSkipSources(e.target.checked)}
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
            onClick={() => { setDefinednessRechecked(false); void handleGenerate() }}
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
                  onClick={() => setUserInput(example)}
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
                    onClick={() => { setDefinednessRechecked(false); void handleGenerate() }}
                    className="p-2 text-gray-500 hover:text-blue-600 hover:bg-cobalt/10 rounded-lg transition-colors"
                    title={t('regenerate')}
                  >
                    <RotateCcw className="w-5 h-5" />
                  </button>
                  <button
                    onClick={() => { setIsEditing(true); setEditForm(generated) }}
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
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setEditForm(prev => prev ? ({ ...prev, claimText: e.target.value }) : null)}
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
              <WarningBanner icon={<AlertCircle className="w-4 h-4" />} title={isRechecking ? t('definednessRechecking') : t('definednessTitle')}>
                {definedness && !isRechecking && (
                  <div className="space-y-2">
                    <p className="text-sm text-text-secondary" dir="auto">{definedness.question}</p>
                    {!definednessRechecked && (
                      <>
                        <div className="flex flex-col gap-2">
                          {definedness.options.map(option => (
                            <button
                              key={option}
                              type="button"
                              dir="auto"
                              onClick={() => handlePickDefinednessOption(option)}
                              className="text-start text-sm px-3 py-2 rounded-lg border border-cobalt/40 text-text-primary hover:bg-cobalt/10 transition-colors"
                            >
                              {option}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => { setIsEditing(true); setEditForm(generated) }}
                          className="text-xs text-blue-500 hover:underline"
                        >
                          {t('definednessEditMyself')}
                        </button>
                      </>
                    )}
                    <p className="text-xs text-gray-500">
                      {definednessRechecked ? t('definednessStillUnclearHint') : definedness.enforced ? t('definednessBlockedHint') : t('definednessAdvisoryHint')}
                    </p>
                  </div>
                )}
              </WarningBanner>
            )}

            {!isEditing && generated.ungroundedYears && generated.ungroundedYears.length > 0 && (
              <WarningBanner
                icon={<AlertCircle className="w-4 h-4" />}
                title={t('dateWarningTitle', { years: generated.ungroundedYears.join(', ') })}
              >
                <p className="text-xs text-gray-500">{t('dateWarningHint')}</p>
              </WarningBanner>
            )}

            {!isEditing && generated.dateBasis === 'assumed'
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
              </WarningBanner>
            )}

            {/* Resolution Date */}
            <div>
              <h3 className="text-sm font-bold text-text-secondary mb-2">{t('resolutionDate')}</h3>
              {isEditing ? (
                <DateTimeField
                  value={resolveByInputValue}
                  onChange={(value) => {
                    setEditForm(prev => prev ? ({ ...prev, resolveByDatetime: value ? new Date(value).toISOString() : '' }) : null)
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
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setEditForm(prev => prev ? ({ ...prev, detailsText: e.target.value }) : null)}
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
              {isEditing ? (
                <textarea
                  dir="auto"
                  aria-label="Resolution rules"
                  value={editForm?.resolutionRules}
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setEditForm(prev => prev ? ({ ...prev, resolutionRules: e.target.value }) : null)}
                  className="w-full p-3 rounded-lg border border-navy-600 bg-navy-800 text-white focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                  rows={2}
                />
              ) : (
                <p className="text-text-secondary italic" dir="auto">{generated.resolutionRules}</p>
              )}
            </div>

            {/* AI Probability Suggestion */}
            {!isEditing && (
              <div className="p-4 bg-purple-900/20 border border-purple-100 rounded-2xl">
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-bold text-purple-900 flex items-center gap-2">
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
                      <div className="text-3xl font-black text-purple-600">
                        {generated.probabilitySuggestion}%
                      </div>
                      <div className="text-sm text-purple-800 leading-tight">
                        {generated.probabilityReasoning}
                      </div>
                    </div>
                    <button
                      onClick={handleGuessChances}
                      className="text-[10px] uppercase tracking-wider font-bold text-purple-400 hover:text-purple-600 transition-colors"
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
                      <p className="text-xs font-semibold text-purple-800">{t('guessAbstainTitle')}</p>
                      <p className="text-xs text-purple-600/70" dir="auto">
                        {t('guessAbstainMissing')} {generated.probabilityReasoning}
                      </p>
                    </div>
                  ) : (
                    <p className="text-xs text-purple-600/70">{t('probabilityHint')}</p>
                  )
                )}
              </div>
            )}

            {!generated.market && marketSuggestion && (
              <MarketSuggestionCard
                match={marketSuggestion}
                onLink={linkSuggestedMarket}
                onDismiss={() => setMarketSuggestion(null)}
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
                <span>{error}</span>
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
                    onClick={() => { setIsEditing(false); setEditForm(null) }}
                    variant="outline"
                    size="xl"
                  >
                    {t('cancel')}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    onClick={handleCreatePrediction}
                    loading={isPublishing}
                    // daatan#2195: publishing mid-guess left the phone stuck on this screen.
                    disabled={isGuessing || definednessBlocksPublish || isRechecking}
                    fullWidth
                    size="xl"
                    leftIcon={<Sparkles className="w-5 h-5" />}
                  >
                    {isPublishing
                      ? t('publishingProgress')
                      : isGuessing
                        ? t('waitForGuess')
                        : definedness && definednessRechecked ? t('definednessPublishAnyway') : t('confirmPublish')}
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
