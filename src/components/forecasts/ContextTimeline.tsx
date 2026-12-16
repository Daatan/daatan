'use client'

import { useEffect, useState, useRef } from 'react'
import Link from 'next/link'
import { FileText, RefreshCw, Loader2, ChevronDown, ChevronUp, ExternalLink } from 'lucide-react'
import { toast } from 'react-hot-toast'
import { useLocale, useTranslations } from 'next-intl'
import { createClientLogger } from '@/lib/client-logger'
import { toError } from '@/lib/utils/error'
import { formatDisplayDateTime } from '@/lib/utils/date'
import { truncateAtSentence } from '@/lib/utils/truncate-text'
import { useCapabilities } from '@/components/CapabilitiesProvider'
import { SourceLinks, settlingSources } from '@/components/forecasts/SourceLinks'
import { sourcePagePath } from '@/lib/utils/source-page'
import { isLatchHold } from './latch-hold'

const log = createClientLogger('ContextTimeline')

// externalReasoning is stored as English provenance text. The fixed markers the server
// writes get a `context.reasoning.*` translation; free-text LLM reasoning renders as stored.
const REASONING_KEYS: Record<string, string> = {
  'TruthMachine Oracle (news-indexer match)': 'newsIndexerMatch',
  'TruthMachine Oracle (calibrated multi-source estimate)': 'calibrated',
  'TruthMachine Oracle (admin re-publish from pool)': 'adminRepublish',
  'TruthMachine Oracle (active-forecast backfill)': 'activeBackfill',
  'Initial estimate at forecast creation': 'initialEstimate',
  'Insufficient evidence — the gathered coverage does not bear on this claim': 'insufficientEvidence',
  'Insufficient evidence — recent coverage does not bear on this claim': 'insufficientRecent',
}

function reasoningLabel(reasoning: string, t: (key: string) => string): string {
  const key = REASONING_KEYS[reasoning]
  return key ? t(`reasoning.${key}`) : reasoning
}

// Mobile's default preview aims for roughly one sentence — just enough for a
// quick read before "See more" — so the forecasting/commitment area is
// reachable sooner on a small screen. Desktop stays generous.
const MOBILE_PREVIEW_MAX_CHARS = 100
const DESKTOP_PREVIEW_MAX_CHARS = 420

type Source = {
  title: string
  url: string
  source?: string | null
  publishedDate?: string | null
}

/** A source domain with how many distinct articles in this update came from it. */
type GroupedSource = { source: string; url: string; count: number }

/** Domain label for a source — its `source` field, else the URL host (sans www). */
function sourceDomain(src: Source): string {
  if (src.source) return src.source
  try {
    return new URL(src.url).hostname.replace(/^www\./, '')
  } catch {
    return src.title || src.url
  }
}

/**
 * Collapse an update's raw source list into one entry per domain, deduping
 * identical article URLs. Avoids the wall of repeated "aljazeera.com /
 * middleeasteye.net" chips when an update cites many articles from a few sources.
 */
export function groupSources(sources: Source[]): GroupedSource[] {
  const byDomain = new Map<string, { source: string; url: string; urls: Set<string> }>()
  for (const s of sources) {
    if (!s?.url) continue
    const key = sourceDomain(s)
    const existing = byDomain.get(key)
    if (existing) existing.urls.add(s.url)
    else byDomain.set(key, { source: key, url: s.url, urls: new Set([s.url]) })
  }
  return Array.from(byDomain.values()).map(e => ({
    source: e.source,
    url: e.url,
    count: e.urls.size,
  }))
}

/** Single source entry within an Oracul forecast snapshot (camelCase variant used in UI). */
type OracleSnapshotSource = {
  sourceId: string
  sourceName: string
  url: string
  /** [-1, 1] — negative favours NO, positive favours YES. */
  stance: number
  /** [0, 1] — how confident this source is. */
  certainty: number
  /** Leaderboard credibility weight; ~1.0 is neutral. */
  credibilityWeight: number
  claims: string[]
  /** This source reported the outcome as already decided — it supports the settlement pin. */
  settled?: boolean | null
}

/** Full Oracul payload persisted alongside a context snapshot when the Oracul path is taken. */
type OracleSnapshot = {
  /** Probability percent [0, 100] — converted from the Oracul's raw stance mean. */
  mean: number
  /** Spread, on the same percent scale as `mean`/`ciLow`/`ciHigh`. */
  std: number
  ciLow: number
  ciHigh: number
  articlesUsed: number
  /** Settlement pin (#1250): the Oracul read the question as already decided and
   *  REPLACED the pooled estimate with a pinned constant — a different epistemic
   *  regime, not a confident average. Surfaced in the UI, never restyled away. */
  settled?: boolean
  sources: OracleSnapshotSource[]
}

export type AiEstimate = {
  /** Null when the run abstained (see `abstained`). */
  probability: number | null
  ciLow?: number
  ciHigh?: number
  /** The Oracul had no evidence bearing on the claim — show "Insufficient evidence". */
  abstained?: boolean
  /** The estimate is a settlement pin, not a pooled average (see OracleSnapshot.settled). */
  settled?: boolean
}

export type Snapshot = {
  id: string
  summary: string
  sources: Source[]
  createdAt: string
  externalProbability?: number | null
  /** The number the page showed after this write. Differs from `externalProbability` on an
   *  open-ended forecast, whose pool is glided by its evidence age (daatan#2525). */
  publishedProbability?: number | null
  /** Write provenance; `glide.ciLow/ciHigh` is the band published with a glided number. */
  meta?: unknown
  externalReasoning?: string | null
  oracleSnapshot?: OracleSnapshot | null
  insufficientData?: boolean
  /** The writer (`EstimateOrigin`); `'creation'` is the draft probability saved with the forecast. */
  origin?: string | null
}

type NewsAnchor = {
  title: string
  url: string
  source?: string | null
}

type Props = {
  predictionId: string
  initialContext?: string | null
  initialContextUpdatedAt?: string | null
  /** Server-prefetched timeline; when present, skips the mount-time fetch and renders snapshots into SSR HTML. */
  initialSnapshots?: Snapshot[]
  /** How many older updates exist besides `initialSnapshots`; they load when the list is opened. */
  previousCount?: number
  canAnalyze: boolean
  newsAnchor?: NewsAnchor | null
  onAiEstimate?: (value: AiEstimate | null) => void
  /** daatan#1718 — mirrors ForecastDetailClient's `commitmentsOpen`: while the
   *  forecast is still ACTIVE and not locked, the settled-pin note below must
   *  stay hidden (same free-points exposure the banner in that component
   *  already gates via #1722). */
  commitmentsOpen: boolean
}

/** Map a snapshot's persisted probability + Oracul CI (if any) into the callback shape. */
export const toAiEstimate = (snap: Snapshot | undefined): AiEstimate | null => {
  if (!snap) return null
  // The latest run abstained — surface "Insufficient evidence", not a stale number.
  if (snap.insufficientData) return { probability: null, abstained: true }
  if (snap.externalProbability == null) return null
  const oracle = snap.oracleSnapshot
  const published = snap.publishedProbability ?? snap.externalProbability
  // The gauge shows the published number. When the write glided or held it, the row's own
  // CI describes the raw pool, not that number: use the band the write published, or none
  // (the gauge then keeps the band it has).
  const band =
    published === snap.externalProbability
      ? { ciLow: oracle?.ciLow, ciHigh: oracle?.ciHigh }
      : publishedBand(snap.meta)
  return {
    probability: published,
    ...band,
    settled: (oracle?.settled ?? false) || isLatchHold(snap.meta),
  }
}

function publishedBand(meta: unknown): { ciLow?: number; ciHigh?: number } {
  const glide = (meta as { glide?: { ciLow?: unknown; ciHigh?: unknown } } | null | undefined)?.glide
  return typeof glide?.ciLow === 'number' && typeof glide?.ciHigh === 'number'
    ? { ciLow: glide.ciLow, ciHigh: glide.ciHigh }
    : {}
}


export default function ContextTimeline({
  predictionId,
  initialContext,
  initialContextUpdatedAt,
  initialSnapshots,
  previousCount = 0,
  canAnalyze,
  newsAnchor,
  onAiEstimate,
  commitmentsOpen,
}: Props) {
  const hasInitialSnapshots = initialSnapshots != null
  const [currentContext, setCurrentContext] = useState(initialContext || null)
  const [contextUpdatedAt, setContextUpdatedAt] = useState(initialContextUpdatedAt || null)
  const [snapshots, setSnapshots] = useState<Snapshot[]>(initialSnapshots ?? [])
  const [isAnalyzing, setIsAnalyzing] = useState(false)
  const [analyzeStep, setAnalyzeStep] = useState<'searching' | 'analyzing' | 'estimating' | null>(null)
  const stepTimers = useRef<ReturnType<typeof setTimeout>[]>([])
  const [isExpanded, setIsExpanded] = useState(false)
  const [isTimelineOpen, setIsTimelineOpen] = useState(false)
  const [previousLoad, setPreviousLoad] = useState<'todo' | 'loading' | 'failed' | 'done'>(previousCount > 0 ? 'todo' : 'done')
  const [hasFetched, setHasFetched] = useState(hasInitialSnapshots)
  const { aiResearch } = useCapabilities()
  const t = useTranslations('context')
  const tCommon = useTranslations('common')
  const locale = useLocale()

  const TIMING_KEY = 'daatan:context-timings'
  const TIMING_TTL_MS = 7 * 24 * 60 * 60 * 1000
  const DEFAULT_TIMINGS = { searchMs: 10_000, llmMs: 12_000, oracleMs: 8_000 }

  function loadTimings() {
    try {
      const raw = localStorage.getItem(TIMING_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        return {
          searchMs: parsed.searchMs ?? DEFAULT_TIMINGS.searchMs,
          llmMs: parsed.llmMs ?? DEFAULT_TIMINGS.llmMs,
          oracleMs: parsed.oracleMs ?? DEFAULT_TIMINGS.oracleMs,
        }
      }
    } catch { /* ignore */ }
    return DEFAULT_TIMINGS
  }

  function saveTimings(timings: { searchMs: number; llmMs: number; oracleMs: number }) {
    try {
      localStorage.setItem(TIMING_KEY, JSON.stringify({ ...timings, savedAt: Date.now() }))
    } catch { /* storage full or private mode */ }
  }

  // Fetch timeline on mount. Deliberately does NOT call onAiEstimate: on first
  // paint the gauge reads the prediction's funnel-maintained cache
  // (confidence/aiCiLow/aiCiHigh — includes the daily clock requote), which the
  // latest *evidence* snapshot here would shadow with a staler value. The
  // callback fires only from a fresh in-page analyze run (below).
  useEffect(() => {
    // Server already prefetched the timeline for SEO — skip the redundant fetch.
    if (hasInitialSnapshots) return
    const fetchTimeline = async () => {
      try {
        const res = await fetch(`/api/forecasts/${predictionId}/context`)
        if (res.ok) {
          const data = await res.json()
          setCurrentContext(data.currentContext)
          setContextUpdatedAt(data.contextUpdatedAt)
          setSnapshots(data.snapshots || [])
        }
      } catch (err) {
        log.error({ err }, 'Failed to fetch context timeline')
      } finally {
        setHasFetched(true)
      }
    }
    fetchTimeline()
  }, [predictionId, hasInitialSnapshots])

  // Seed localStorage from server averages when data is absent or stale
  useEffect(() => {
    const seedFromServer = async () => {
      try {
        const raw = localStorage.getItem(TIMING_KEY)
        const parsed = raw ? JSON.parse(raw) : null
        const isStale = !parsed?.savedAt || Date.now() - parsed.savedAt > TIMING_TTL_MS
        if (!isStale) return
        const res = await fetch('/api/meta/timings')
        if (!res.ok) return
        const data = await res.json()
        if (data.hasData) saveTimings(data.timings)
      } catch { /* non-critical */ }
    }
    seedFromServer()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleAnalyze = async () => {
    const timings = loadTimings()
    setIsAnalyzing(true)
    setAnalyzeStep('searching')
    toast.loading(t('stepSearching'), { id: 'analyze' })

    // Timer: searching → analyzing (search phase estimate; transitions to 'estimating'
    // are driven by the real 'summary' SSE event once the LLM finishes)
    stepTimers.current = [
      setTimeout(() => {
        setAnalyzeStep('analyzing')
        toast.loading(t('stepAnalyzing'), { id: 'analyze' })
      }, timings.searchMs),
    ]

    try {
      const res = await fetch(`/api/forecasts/${predictionId}/context`, {
        method: 'POST',
      })
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}))
        throw new Error(errorData.error || `${t('failed')} (${res.status})`)
      }

      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop()!

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          const msg = JSON.parse(line.slice(6)) as { type: string } & Record<string, unknown>

          if (msg.type === 'summary') {
            setCurrentContext(msg.newContext as string)
            setContextUpdatedAt(msg.contextUpdatedAt as string)
            setIsExpanded(true)
            setAnalyzeStep('estimating')
            toast.loading(t('stepEstimating'), { id: 'analyze' })
          } else if (msg.type === 'done') {
            if (msg.timings) {
              const tr = msg.timings as { searchMs: number; llmMs: number; oracleMs: number }
              saveTimings({ searchMs: tr.searchMs, llmMs: tr.llmMs, oracleMs: tr.oracleMs })
            }
            const timeline = (msg.timeline as Snapshot[]) || []
            setSnapshots(timeline)
            setPreviousLoad('done')
            onAiEstimate?.(toAiEstimate(timeline[0]))
            toast.success(t('updated'), { id: 'analyze', duration: 3000 })
          } else if (msg.type === 'error') {
            throw new Error((msg.message as string) || t('failed'))
          }
        }
      }
    } catch (e) {
      log.error({ err: e }, 'Failed to analyze context')
      toast.error(toError(e).message || t('failed'), { id: 'analyze' })
    } finally {
      stepTimers.current.forEach(clearTimeout)
      stepTimers.current = []
      setIsAnalyzing(false)
      setAnalyzeStep(null)
    }
  }

  const loadPrevious = async () => {
    const newest = snapshots[0]
    if (!newest) return
    setPreviousLoad('loading')
    try {
      const res = await fetch(`/api/forecasts/${predictionId}/context/previous?before=${encodeURIComponent(newest.id)}`)
      if (!res.ok) throw new Error(`previous updates ${res.status}`)
      const { snapshots: older } = (await res.json()) as { snapshots: Snapshot[] }
      // An analyze run that finished meanwhile brought the whole timeline: keep that one.
      setSnapshots((current) => (current.length === 1 && current[0].id === newest.id ? [newest, ...older] : current))
      setPreviousLoad('done')
    } catch (err) {
      log.error({ err }, 'Failed to fetch previous updates')
      setPreviousLoad((current) => (current === 'done' ? current : 'failed'))
    }
  }

  const togglePrevious = () => {
    if (!isTimelineOpen && (previousLoad === 'todo' || previousLoad === 'failed')) void loadPrevious()
    setIsTimelineOpen(!isTimelineOpen)
  }

  // UTC-stable so snapshot timestamps render in the SSR HTML without a hydration
  // mismatch (the timeline is prefetched for SEO).
  const formatDate = (dateStr: string) => formatDisplayDateTime(dateStr, locale)

  const previousSnapshots = snapshots.slice(1)
  const previousTotal = previousLoad === 'done' ? previousSnapshots.length : previousCount

  // Sentence-boundary previews, computed per breakpoint so mobile can be more
  // aggressive than desktop about how much shows before "See more".
  const mobilePreview = truncateAtSentence(currentContext ?? '', MOBILE_PREVIEW_MAX_CHARS)
  const desktopPreview = truncateAtSentence(currentContext ?? '', DESKTOP_PREVIEW_MAX_CHARS)
  const mobileCollapsed = !isExpanded && mobilePreview.isTruncated
  const desktopCollapsed = !isExpanded && desktopPreview.isTruncated

  // Don't render section at all if no context and user can't analyze
  if (!currentContext && !canAnalyze && hasFetched) {
    return null
  }

  return (
    <div className="mb-5 xl:mb-8">
      <div className="w-full flex items-center justify-between mb-2 xl:mb-3">
        <h2 className="text-lg font-semibold text-white flex items-center gap-2">
          <FileText className="w-5 h-5" />
          {t('title')}
        </h2>
        {canAnalyze && aiResearch && (
          <button
            type="button"
            onClick={handleAnalyze}
            disabled={isAnalyzing}
            aria-disabled={isAnalyzing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-blue-600 bg-cobalt/10 hover:bg-blue-100 rounded-md transition-colors aria-disabled:opacity-50 aria-disabled:pointer-events-none"
          >
            <Loader2 className={`w-4 h-4 ${isAnalyzing ? 'animate-spin' : 'hidden'}`} aria-hidden="true" />
            {!isAnalyzing && <RefreshCw className="w-4 h-4" aria-hidden="true" />}
            {isAnalyzing && analyzeStep
              ? t(`step${analyzeStep.charAt(0).toUpperCase()}${analyzeStep.slice(1)}` as 'stepSearching' | 'stepAnalyzing' | 'stepEstimating')
              : t('analyze')}
          </button>
        )}
      </div>

      {/* Context card — always in the DOM (crawlable); the collapsed preview and
          the full text/AI summary/estimate/reasoning/Oracul sources both render,
          with CSS `hidden` picking which one shows, so everything stays part of
          the SSR HTML for SEO even while visually collapsed. */}
      {currentContext && (
        <div id={`context-panel-${predictionId}`} className="p-3 xl:p-4 border border-navy-600 rounded-xl bg-navy-700 shadow-xs">
          {mobilePreview.isTruncated && (
            <p className={`text-gray-300 whitespace-pre-wrap leading-relaxed xl:hidden ${mobileCollapsed ? 'block' : 'hidden'}`}>
              {mobilePreview.preview}…
            </p>
          )}
          {desktopPreview.isTruncated && (
            <p className={`text-gray-300 whitespace-pre-wrap leading-relaxed hidden ${desktopCollapsed ? 'xl:block' : 'xl:hidden'}`}>
              {desktopPreview.preview}…
            </p>
          )}
          <p className={`text-gray-300 whitespace-pre-wrap leading-relaxed ${mobileCollapsed ? 'hidden' : 'block'} ${desktopCollapsed ? 'xl:hidden' : 'xl:block'}`}>
            {currentContext}
          </p>

          {mobilePreview.isTruncated && (
            <button
              type="button"
              onClick={() => setIsExpanded((v) => !v)}
              aria-expanded={isExpanded}
              aria-controls={`context-panel-${predictionId}`}
              className="xl:hidden mt-2 text-sm font-medium text-blue-400 hover:text-blue-300 transition-colors"
            >
              {isExpanded ? t('seeLess') : t('seeMore')}
            </button>
          )}
          {desktopPreview.isTruncated && (
            <button
              type="button"
              onClick={() => setIsExpanded((v) => !v)}
              aria-expanded={isExpanded}
              aria-controls={`context-panel-${predictionId}`}
              className="hidden xl:inline-block mt-2 text-sm font-medium text-blue-400 hover:text-blue-300 transition-colors"
            >
              {isExpanded ? t('seeLess') : t('seeMore')}
            </button>
          )}

          {/* Last-updated, source attribution, and the AI estimate breakdown ride
              along with the full text — they reveal together via "See more"
              (or immediately, when the text was never long enough to collapse). */}
          <div className={`${mobileCollapsed ? 'hidden' : 'block'} ${desktopCollapsed ? 'xl:hidden' : 'xl:block'}`}>
            {contextUpdatedAt && (
              <p className="text-xs text-gray-400 mt-2" suppressHydrationWarning>
                {t('lastUpdated')}: {formatDate(contextUpdatedAt)}
              </p>
            )}
            {/* News anchor */}
            {newsAnchor && (
              <div className="mt-3 pt-3 border-t border-navy-600">
                <p className="text-xs font-medium text-gray-400 uppercase tracking-wide mb-1">{t('basedOn')}</p>
                <a
                  href={newsAnchor.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs text-blue-600 hover:text-cobalt-light hover:underline"
                >
                  {newsAnchor.source || newsAnchor.title}
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            )}
            {/* AI probability estimate.
                Source badge ("Oracul" vs "LLM estimate") makes the provenance
                of the number explicit: when the Oracul is unreachable / has no
                usable predictions, daatan silently falls back to the legacy
                LLM `guessChances` path which returns only a point estimate.
                Without the badge the user sees a single number with no CI and
                has no way to know which path produced it. */}
            {snapshots[0]?.externalProbability != null && (() => {
              const latest = snapshots[0]
              const oracle = latest.oracleSnapshot ?? null
              const isOracle = oracle != null
              const held = isLatchHold(latest.meta)
              return (
                <div className="mt-3 pt-3 border-t border-navy-600">
                  <div className="flex items-center gap-2 mb-1">
                    <p className="text-xs font-medium text-gray-400 uppercase tracking-wide">{t('evidenceEstimate')}</p>
                    <span
                      className={
                        isOracle
                          ? 'text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded-sm bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                          : 'text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded-sm bg-gray-500/15 text-gray-400 border border-gray-500/30'
                      }
                      title={
                        isOracle ? t('oracleBadgeHint') : t('llmBadgeHint')
                      }
                    >
                      {isOracle ? t('oracleBadge') : t('llmBadge')}
                    </span>
                    {(oracle?.settled || held) && (
                      <span
                        className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded-sm bg-amber-500/15 text-amber-300 border border-amber-500/30"
                        title={t('settledHint')}
                      >
                        {t('settledBadge')}
                      </span>
                    )}
                  </div>
                  <p className="text-2xl font-black text-amber-400">
                    {latest.externalProbability}%
                    {oracle && oracle.ciHigh > oracle.ciLow && (
                      <span className="ml-2 text-xs font-normal text-gray-400">
                        {Math.round(oracle.ciLow)}–{Math.round(oracle.ciHigh)}%
                      </span>
                    )}
                  </p>
                  {latest.publishedProbability != null && latest.publishedProbability !== latest.externalProbability && (
                    <p className="text-xs text-gray-400 mt-1" data-testid="published-after-time">
                      {t(held ? 'publishedHeldAtPin' : 'publishedAfterTime', { value: latest.publishedProbability })}
                    </p>
                  )}
                  {/* daatan#1718: narrows the same way ForecastDetailClient's
                      settled-pin-notice does (#1722) — naming settling sources
                      while the forecast is still open to commitments is the
                      free-points tell this issue describes. */}
                  {oracle?.settled && !commitmentsOpen && (() => {
                    const settlers = settlingSources(oracle)
                    return (
                      <p className="text-xs text-amber-300/90 mt-1 leading-relaxed" data-testid="settled-pin-note">
                        {t('settledNote')}
                        {settlers.length > 0 && (
                          <> {t.rich('settledNoteSources', { names: () => <SourceLinks sources={settlers} /> })}</>
                        )}
                      </p>
                    )
                  })()}
                  {latest.externalReasoning && (
                    <p className="text-xs text-gray-400 mt-1 leading-relaxed">
                      {reasoningLabel(latest.externalReasoning, t)}
                      {oracle && ` · ${t('articlesUsed', { count: oracle.articlesUsed })}`}
                    </p>
                  )}
                </div>
              )
            })()}
          </div>
        </div>
      )}

      {/* Previous updates toggle — rides along with the rest of the expanded state */}
      {previousTotal > 0 && (
        <div className={`mt-4 ${mobileCollapsed ? 'hidden' : 'block'} ${desktopCollapsed ? 'xl:hidden' : 'xl:block'}`}>
          <button
            type="button"
            onClick={togglePrevious}
            aria-expanded={isTimelineOpen}
            className="inline-flex items-center gap-1.5 text-sm text-gray-500 hover:text-text-secondary transition-colors"
          >
            {isTimelineOpen ? (
              <ChevronUp className="w-4 h-4" />
            ) : (
              <ChevronDown className="w-4 h-4" />
            )}
            {previousTotal === 1
              ? t('previousUpdates', { count: 1 })
              : t('previousUpdatesPlural', { count: previousTotal })}
          </button>

          {isTimelineOpen && previousLoad === 'loading' && (
            <p role="status" className="mt-3 text-xs text-gray-400">{tCommon('loading')}</p>
          )}
          {isTimelineOpen && previousLoad === 'failed' && (
            <p role="alert" className="mt-3 text-xs text-gray-400">{tCommon('error')}</p>
          )}

          {/* Collapsible timeline */}
          {isTimelineOpen && previousLoad === 'done' && (
            <div className="mt-3 ml-2 border-l-2 border-navy-600 pl-4 space-y-4">
              {previousSnapshots.map((snap) => (
                <div key={snap.id} className="relative">
                  {/* Timeline dot */}
                  <div className="absolute left-[-1.3rem] top-1 w-2.5 h-2.5 rounded-full bg-gray-300 border-2 border-white" />
                  <div className="text-xs text-gray-400 mb-1" suppressHydrationWarning>
                    {formatDate(snap.createdAt)}
                  </div>
                  <p className="text-sm text-gray-300 leading-relaxed">{snap.summary}</p>
                  {/* Sources — grouped by domain, deduped, with a per-source count */}
                  {(() => {
                    const grouped = groupSources((snap.sources as Source[]) ?? [])
                    if (grouped.length === 0) return null
                    return (
                      <div className="mt-1 flex flex-wrap gap-2">
                        {grouped.map((g, i) => {
                          // The name opens the source's page (#2298); the icon keeps opening the article.
                          const label = `${g.source}${g.count > 1 ? ` (${g.count})` : ''}`
                          const page = sourcePagePath(null, g.url)
                          return (
                            <span key={i} className="inline-flex items-center gap-0.5 text-xs text-blue-500">
                              {page ? (
                                <Link href={page} className="hover:text-cobalt-light hover:underline">
                                  {label}
                                </Link>
                              ) : (
                                label
                              )}
                              <a
                                href={g.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                title={g.url}
                                aria-label={g.url}
                                className="hover:text-cobalt-light"
                              >
                                <ExternalLink className="w-2.5 h-2.5" />
                              </a>
                            </span>
                          )
                        })}
                      </div>
                    )
                  })()}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
