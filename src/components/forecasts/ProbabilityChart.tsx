'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  Brush,
  ReferenceArea,
} from 'recharts'
// Canonical community-probability lives in @/lib/forecast-math so the feed card
// and this chart agree.
import { communityProbability } from '@/lib/forecast-math'
import { intlLocale } from '@/lib/utils/date'
import { ArticleDotsView, ExpandChartButton, type AiLinePoint } from '@/components/forecasts/ArticleDotsView'
import { DAY_MS } from '@/lib/time'

type ChartSnapshot = {
  createdAt: string
  externalProbability?: number | null
  /** 'evidence' (default) | 'clock' — clock rows are the daily glide requote;
   *  they draw the AI line's movement but get a hollow dot, not a filled one. */
  kind?: string
}

type ChartCommitment = {
  createdAt: string
  cuCommitted: number
  binaryChoice?: boolean | null
  option?: { id: string } | null
}

type ChartOption = {
  id: string
  text: string
}

type ChartMarketPoint = {
  createdAt: string
  probability: number
}

/** One AI-panel member's estimate history (docs/LASSO.md §8). A hidden, opt-in
 *  source: rendered only when the viewer enabled it in Settings, as dashed lines
 *  distinct from the solid Oracul `ai` line, which it never touches. */
type ChartPanelMember = {
  model: string
  /** 'ungrounded' or 'grounded-indexer' — twins share a model string, so the mode is
   *  part of the series key (docs/LASSO.md §9a). */
  mode: string
  label: string
  color: string
  isControl: boolean
  points: { createdAt: string; probability: number }[]
}

type Props = {
  commitments: ChartCommitment[]
  snapshots: ChartSnapshot[]
  outcomeType: 'BINARY' | 'MULTIPLE_CHOICE' | 'NUMERIC_THRESHOLD'
  options: ChartOption[]
  /** Linked external-market price history, oldest first, already polarity-adjusted
   *  by the caller (see marketDisplayProbability). Drives the "Market" line. */
  marketSnapshots?: ChartMarketPoint[]
  /** Legend name for the market line, e.g. "Polymarket, inverted". */
  marketLabel?: string
  /** daatan#2069: the reader-language "related, not the same question" hint, with the
   *  market's own question — on hover over the market legend entry and under the chart. */
  marketHint?: string
  marketUrl?: string
  /** Extra note under the market hint, e.g. the deadline-mismatch line (daatan#2141). */
  marketNote?: ReactNode
  /** Per-member AI-panel series. Only rendered when `showAiPanel` is true. */
  panelSeries?: ChartPanelMember[]
  /** The viewer opted into the AI panel in Settings. Off by default. */
  showAiPanel?: boolean
  /** Enables the expanded "every article" view (daatan#2300), which fetches its dots by this id.
   *  Omitted → the chart has no expanded view. */
  forecastId?: string
}

const OPTION_COLORS = ['#3B82F6', '#10B981', '#8B5CF6', '#F59E0B', '#EF4444', '#06B6D4']

/** Renders a dot only at a real market-price change (see `marketChanged`), so a
 *  re-synced-but-unchanged price doesn't draw a redundant marker on the flat
 *  stretch between changes. */
function MarketDot({ cx, cy, payload }: { cx?: number; cy?: number; payload?: { marketChanged?: boolean } }) {
  if (cx == null || cy == null || !payload?.marketChanged) return null
  return <circle className="market-price-dot" cx={cx} cy={cy} r={3} fill="#F472B6" stroke="none" />
}

/** Marks only real AI snapshot events (not carried step values): evidence runs
 *  get a filled dot, clock (glide) requotes a hollow one — arithmetic movement
 *  is visible on the line but doesn't masquerade as a news event. */
export function AiDot({ cx, cy, payload }: { cx?: number; cy?: number; payload?: { aiEvent?: string | null } }) {
  if (cx == null || cy == null || !payload?.aiEvent) return null
  if (payload.aiEvent === 'clock') {
    return <circle className="ai-clock-dot" cx={cx} cy={cy} r={2.5} fill="#1A202C" stroke="#FBBF24" strokeWidth={1.5} />
  }
  return <circle className="ai-evidence-dot" cx={cx} cy={cy} r={3} fill="#FBBF24" stroke="none" />
}

// Axis ticks show the date; the tooltip header adds the time so events on the
// same day (which previously collapsed to one ambiguous label) are distinct.
const fmtDate = (ts: number, locale: string) =>
  new Date(ts).toLocaleDateString(intlLocale(locale), { month: 'short', day: 'numeric' })
const fmtDateTime = (ts: number, locale: string) =>
  new Date(ts).toLocaleString(intlLocale(locale), {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
// On a tight (last-day) window the date alone repeats on every tick, so show the hour instead.
const fmtHour = (ts: number, locale: string) =>
  new Date(ts).toLocaleTimeString(intlLocale(locale), { hour: 'numeric' })

/** A plain click on the plot opens the expanded view, but only once this long has passed
 *  without a second click — a double-click keeps meaning "reset zoom". */
export const EXPAND_CLICK_DELAY_MS = 300
type RangeKey = '24h' | '7d' | 'all'
const RANGES: { key: RangeKey; span: number }[] = [
  { key: '24h', span: DAY_MS },
  { key: '7d', span: 7 * DAY_MS },
  { key: 'all', span: Infinity },
]

/**
 * Map a [lo, hi] timestamp window (e.g. a drag selection) onto inclusive brush
 * indices into a time-ascending `tsList`. Returns null when the window is too
 * narrow to be a deliberate zoom (fewer than two points) so a stray click is
 * treated as a no-op rather than collapsing the chart.
 */
export function tsWindowToIndices(
  tsList: number[],
  lo: number,
  hi: number,
): { s: number; e: number } | null {
  if (lo > hi) [lo, hi] = [hi, lo]
  let s = tsList.findIndex(t => t >= lo)
  if (s < 0) s = 0
  let e = -1
  for (let i = tsList.length - 1; i >= 0; i--) {
    if (tsList[i] <= hi) { e = i; break }
  }
  if (e < 0) e = tsList.length - 1
  return e - s >= 1 ? { s, e } : null
}

/**
 * Carry a market's price forward across a merged timeline as a step function
 * (one entry per `ts`), flagging only the points where the price is a genuine
 * change from the prior point. A market re-synced every cron tick re-confirms
 * the same price far more often than it actually moves, so without this flag
 * every tick would draw its own chart dot.
 */
export function buildMarketSeries(
  sortedMarket: { createdAt: string; probability: number }[],
  tsList: number[],
): { market: number | null; marketChanged: boolean }[] {
  let prev: number | null = null
  return tsList.map(ts => {
    const upTo = sortedMarket.filter(m => new Date(m.createdAt).getTime() <= ts)
    const latest = upTo.length > 0 ? upTo[upTo.length - 1].probability : null
    const marketChanged = latest != null && latest !== prev
    prev = latest ?? prev
    return { market: latest, marketChanged }
  })
}

/** Sanitised, collision-free dataKey for a member's step series on the merged data.
 *  Keyed by (model, mode): a grounded twin and its sibling are two lines. */
export function panelKey(model: string, mode: string): string {
  return 'panel_' + `${model}_${mode}`.replace(/[^a-zA-Z0-9]/g, '_')
}

/** Carry each member's estimate forward as a step function across the merged timeline,
 *  exactly as the Oracul `ai` line does — an unchanged input yields an unchanged number
 *  (temperature 0), so a flat stretch between real updates is correct, not missing data. */
export function buildPanelSeries(
  members: ChartPanelMember[],
  tsList: number[],
): Record<string, (number | null)[]> {
  const out: Record<string, (number | null)[]> = {}
  for (const m of members) {
    const sorted = [...m.points].sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    )
    out[panelKey(m.model, m.mode)] = tsList.map((ts) => {
      const upTo = sorted.filter((p) => new Date(p.createdAt).getTime() <= ts)
      return upTo.length > 0 ? upTo[upTo.length - 1].probability : null
    })
  }
  return out
}

export default function ProbabilityChart({
  commitments,
  snapshots,
  outcomeType,
  options,
  marketSnapshots = [],
  marketLabel = 'Polymarket',
  marketHint,
  marketUrl,
  marketNote,
  panelSeries = [],
  showAiPanel = false,
  forecastId,
}: Props) {
  const t = useTranslations('forecast')
  const tDots = useTranslations('articleDots')
  const locale = useLocale()
  // `picked` is the user's explicit range choice; null → use the data-driven default.
  // `brush` tracks manual brush dragging, so presets and fine control coexist.
  const [picked, setPicked] = useState<RangeKey | null>(null)
  const [brush, setBrush] = useState<{ s: number; e: number } | null>(null)
  // Drag-to-zoom: the two timestamps under the pointer while a selection is in
  // progress. Both null when not dragging; they drive the live ReferenceArea.
  const [dragStart, setDragStart] = useState<number | null>(null)
  const [dragEnd, setDragEnd] = useState<number | null>(null)

  // Hover-triggered tooltips have no built-in close affordance — on touch devices
  // especially, a tapped-open tooltip has no "mouse leave" to hide it again. Any
  // click/tap outside the card force-closes it (via Tooltip's `active` override);
  // moving or tapping back inside re-arms normal hover behavior.
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const [tooltipDismissed, setTooltipDismissed] = useState(false)

  // The expanded "every article" view (daatan#2300). Opened by the header button or a plain
  // click on the plot; focus returns to the button when it closes.
  const [expanded, setExpanded] = useState(false)
  const expandRef = useRef<HTMLButtonElement | null>(null)
  const expandTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelPendingExpand = () => {
    if (expandTimer.current) clearTimeout(expandTimer.current)
    expandTimer.current = null
  }
  useEffect(() => {
    const timer = expandTimer
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [])
  useEffect(() => {
    const handleOutside = (e: Event) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setTooltipDismissed(true)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('touchstart', handleOutside)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('touchstart', handleOutside)
    }
  }, [])

  // The market YES price is a binary probability, so we only plot it on binary
  // forecasts. When a linked market has history we render the chart even with
  // <3 commitments, so the market line shows before the community moves.
  const showMarket = outcomeType === 'BINARY' && marketSnapshots.length > 0
  // Likewise render once there are ≥2 AI (Oracul) updates, so a forecast with an
  // estimate trend shows the chart even before the community has moved. Two points
  // is the minimum that draws a line (a single estimate is just a dot).
  const aiPointCount = snapshots.filter(s => s.externalProbability != null).length
  const showAiHistory = aiPointCount >= 2
  // A viewer who opted into the panel gets the chart as soon as the panel has any point,
  // even on a forecast with no commitments/Oracul/market yet.
  const hasPanelData = showAiPanel && panelSeries.some(m => m.points.length > 0)
  const shouldRender =
    outcomeType !== 'NUMERIC_THRESHOLD' &&
    !(commitments.length < 3 && !showMarket && !showAiHistory && !hasPanelData)
  // A dot's height is the article's P(YES), so the view only exists on binary claims, and only
  // once there is an Oracul line to draw it over.
  const canExpand = forecastId != null && outcomeType === 'BINARY' && aiPointCount > 0

  // Members are drawn only when the viewer opted in AND at least one has a point.
  const panelMembers = showAiPanel ? panelSeries.filter(m => m.points.length > 0) : []

  // `commitments`/`snapshots`/`marketSnapshots`/`panelSeries` get a fresh array
  // reference on every parent re-render (e.g. the post-mount refetch in
  // ForecastDetailClient) even when their contents haven't changed. Recharts resets
  // its internal Brush window whenever the `data` array we hand it gets a new
  // reference, snapping the zoomed-in view back to "all time" while the preset
  // button still shows the old range as selected. Memoizing on a content signature
  // (not the array references) keeps `data` — and the Brush window — stable across
  // those no-op re-renders.
  const dataSignature = JSON.stringify([
    commitments.map(c => [c.createdAt, c.cuCommitted, c.binaryChoice, c.option?.id ?? null]),
    snapshots.map(s => [s.createdAt, s.externalProbability ?? null, s.kind ?? null]),
    marketSnapshots.map(m => [m.createdAt, m.probability]),
    panelMembers.map(m => [m.model, m.mode, m.points.map(p => [p.createdAt, p.probability])]),
    outcomeType,
    options.map(o => o.id),
  ])

  const data = useMemo(() => {
    if (!shouldRender) return []

    const sortedCommits = [...commitments].sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    )

    const sortedSnaps = snapshots
      .filter(s => s.externalProbability != null)
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())

    const sortedMarket = [...marketSnapshots].sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    )

    const panelTs = panelMembers.flatMap(m => m.points.map(p => new Date(p.createdAt).getTime()))

    // One data point per event (commitment, Oracul run, market snapshot, or panel run), sorted chronologically
    const allTs = [
      ...sortedCommits.map(c => new Date(c.createdAt).getTime()),
      ...sortedSnaps.map(s => new Date(s.createdAt).getTime()),
      ...sortedMarket.map(m => new Date(m.createdAt).getTime()),
      ...panelTs,
    ].sort((a, b) => a - b)
    const uniqueTs = [...new Set(allTs)]
    const marketSeries = buildMarketSeries(sortedMarket, uniqueTs)
    const panelStep = buildPanelSeries(panelMembers, uniqueTs)

    return uniqueTs.map((ts, i) => {
      const upToCommits = sortedCommits.filter(c => new Date(c.createdAt).getTime() <= ts)
      const upToSnaps = sortedSnaps.filter(s => new Date(s.createdAt).getTime() <= ts)
      // Carry AI estimate forward as a step function
      const latestAi = upToSnaps.length > 0 ? upToSnaps[upToSnaps.length - 1].externalProbability : null

      const { market: latestMarket, marketChanged } = marketSeries[i]

      // The snapshot exactly at this timestamp (if any) — drives the AiDot so
      // markers appear at real AI events only, styled by evidence vs clock.
      const snapAt = sortedSnaps.filter(s => new Date(s.createdAt).getTime() === ts).pop()

      const point: Record<string, number | string | boolean | null> = {
        ts,
        ai: latestAi ?? null,
        aiEvent: snapAt ? (snapAt.kind === 'clock' ? 'clock' : 'evidence') : null,
        market: latestMarket,
        marketChanged,
      }

      for (const m of panelMembers) {
        point[panelKey(m.model, m.mode)] = panelStep[panelKey(m.model, m.mode)][i]
      }

      if (outcomeType === 'BINARY') {
        const community = communityProbability(upToCommits)
        if (community != null) point.community = community
      } else {
        // MULTIPLE_CHOICE: rolling share per option
        for (const opt of options) {
          const count = upToCommits.filter(c => c.option?.id === opt.id).length
          point[opt.id] = upToCommits.length > 0 ? Math.round((count / upToCommits.length) * 100) : null
        }
      }

      return point
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataSignature, shouldRender])

  if (!shouldRender) return null

  // A line with few data points draws a barely-visible (or zero-length) segment,
  // so a sparse forecast — e.g. two same-day Oracul estimates, or a lone market
  // snapshot — would read as an empty chart. Render point markers while the series
  // is sparse so each value is legible; drop them once the trend is dense.
  const showDots = data.length <= 5
  // The AI series carries its last value forward as a step function, so a single
  // Oracul estimate dated AFTER all commitments yields one non-null point at the
  // right edge — with no segment to draw and dots off (because the commitments
  // made `data` dense), it's invisible. Decide dots by how many real points the
  // series has, so a lone estimate always shows as a marker.
  const showAiDots = aiPointCount <= 5

  // Range presets drive the brush window (which zooms the chart). Default to the
  // tightest preset that still shows ≥2 points, so the chart opens on recent
  // activity without going blank; the brush stays underneath for fine control.
  const showPresets = data.length > 2
  const maxTs = data.length ? (data[data.length - 1].ts as number) : 0
  const minTs = data.length ? (data[0].ts as number) : 0
  const pointsWithin = (span: number) => data.filter(d => (d.ts as number) >= maxTs - span).length
  const defaultRange: RangeKey =
    maxTs - minTs <= DAY_MS ? 'all'
    : pointsWithin(DAY_MS) >= 2 ? '24h'
    : pointsWithin(7 * DAY_MS) >= 2 ? '7d'
    : 'all'
  const range = picked ?? defaultRange
  const rangeSpan = RANGES.find(r => r.key === range)!.span
  const presetStart =
    range === 'all' ? 0 : Math.max(0, data.findIndex(d => (d.ts as number) >= maxTs - rangeSpan))
  const brushStart = brush ? brush.s : presetStart
  const brushEnd = brush ? brush.e : data.length - 1

  // Drag-to-zoom over the plot. recharts hands each mouse event the x value under
  // the pointer as `activeLabel` (our `ts`). We track the drag span as a live
  // ReferenceArea, then on release map it to brush indices so it zooms exactly
  // like the brush/preset path. Double-click clears back to the default window.
  const onDragStart = (s: { activeLabel?: number | string } | null) => {
    setTooltipDismissed(false)
    if (typeof s?.activeLabel === 'number') { setDragStart(s.activeLabel); setDragEnd(s.activeLabel) }
  }
  const onDragMove = (s: { activeLabel?: number | string } | null) => {
    setTooltipDismissed(false)
    if (dragStart != null && typeof s?.activeLabel === 'number') setDragEnd(s.activeLabel)
  }
  const onDragEnd = () => {
    if (dragStart != null && dragEnd != null && dragStart !== dragEnd) {
      const window = tsWindowToIndices(data.map(d => d.ts as number), dragStart, dragEnd)
      if (window) setBrush(window)
    } else if (dragStart != null && canExpand) {
      // A press and release on the same point is a click: open the expanded view, unless a
      // second click turns it into the double-click that resets zoom.
      cancelPendingExpand()
      expandTimer.current = setTimeout(() => {
        expandTimer.current = null
        setExpanded(true)
      }, EXPAND_CLICK_DELAY_MS)
    }
    setDragStart(null); setDragEnd(null)
  }
  const resetZoom = () => { cancelPendingExpand(); setBrush(null); setPicked(null); setDragStart(null); setDragEnd(null) }
  const closeExpanded = () => { setExpanded(false); expandRef.current?.focus() }
  const aiLine: AiLinePoint[] = canExpand
    ? snapshots
        .filter(s => s.externalProbability != null)
        .map(s => ({ t: new Date(s.createdAt).getTime(), p: s.externalProbability as number }))
    : []

  return (
    <div ref={wrapperRef} className="mb-8 bg-navy-700 border border-navy-600 rounded-xl p-4 sm:p-6">
      <div className="flex items-center justify-between gap-3 mb-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-bold text-gray-400 uppercase tracking-widest">
            {t('probabilityOverTime')}
          </h3>
          {canExpand && <ExpandChartButton ref={expandRef} onClick={() => setExpanded(true)} />}
        </div>
        {showPresets && (
          <div className="flex items-center gap-1">
            {RANGES.map(r => (
              <button
                key={r.key}
                onClick={() => { setPicked(r.key); setBrush(null) }}
                className={`px-2 py-0.5 text-[11px] font-medium rounded-md transition-colors ${
                  range === r.key ? 'bg-cobalt-hover text-white' : 'text-gray-500 hover:text-gray-300'
                }`}
              >
                {r.key === 'all' ? tDots('rangeAll') : r.key}
              </button>
            ))}
          </div>
        )}
      </div>
      <ResponsiveContainer width="100%" height={240} className="select-none">
        <LineChart
          data={data}
          margin={{ top: 5, right: 16, left: 0, bottom: 5 }}
          onMouseDown={onDragStart}
          onMouseMove={onDragMove}
          onMouseUp={onDragEnd}
          onMouseLeave={() => { setDragStart(null); setDragEnd(null) }}
          onDoubleClick={resetZoom}
          style={{ cursor: 'crosshair' }}
        >
          <CartesianGrid strokeDasharray="3 3" stroke="#2D3748" />
          <XAxis
            dataKey="ts"
            type="number"
            scale="time"
            domain={['dataMin', 'dataMax']}
            tickFormatter={(ts: number) => (range === '24h' ? fmtHour : fmtDate)(ts, locale)}
            tick={{ fill: '#718096', fontSize: 11 }}
            tickLine={false}
            axisLine={false}
          />
          <YAxis
            domain={[0, 100]}
            tick={{ fill: '#718096', fontSize: 11 }}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v: number) => `${v}%`}
            width={36}
          />
          <Tooltip
            active={tooltipDismissed ? false : undefined}
            contentStyle={{
              backgroundColor: '#1A202C',
              border: '1px solid #2D3748',
              borderRadius: '8px',
              fontSize: 12,
            }}
            labelStyle={{ color: '#A0AEC0' }}
            labelFormatter={(ts) => (typeof ts === 'number' ? fmtDateTime(ts, locale) : ts)}
            formatter={(value, name) => [typeof value === 'number' ? `${Math.round(value)}%` : value, name as string]}
          />
          <Legend
            wrapperStyle={{ fontSize: 11, color: '#A0AEC0', paddingTop: '8px' }}
            formatter={(value: string) =>
              showMarket && value === marketLabel ? (
                <span
                  title={marketHint}
                  className="cursor-help underline decoration-dotted underline-offset-2"
                  data-testid="market-legend"
                >
                  {value}
                </span>
              ) : (
                value
              )
            }
          />

          {dragStart != null && dragEnd != null && dragStart !== dragEnd && (
            <ReferenceArea
              x1={Math.min(dragStart, dragEnd)}
              x2={Math.max(dragStart, dragEnd)}
              strokeOpacity={0.3}
              fill="#63B3ED"
              fillOpacity={0.15}
            />
          )}

          {outcomeType === 'BINARY' && (
            <Line
              type="monotone"
              dataKey="community"
              name={t('legendCommunity')}
              stroke="#A0AEC0"
              strokeWidth={2}
              dot={showDots}
              connectNulls
            />
          )}

          {outcomeType === 'MULTIPLE_CHOICE' && options.map((opt, i) => (
            <Line
              key={opt.id}
              type="monotone"
              dataKey={opt.id}
              name={opt.text}
              stroke={OPTION_COLORS[i % OPTION_COLORS.length]}
              strokeWidth={2}
              dot={showDots}
              connectNulls
            />
          ))}

          {aiPointCount > 0 && (
            <Line
              type="stepAfter"
              dataKey="ai"
              name={t('legendAiOracul')}
              stroke="#FBBF24"
              strokeWidth={2}
              strokeDasharray="4 2"
              dot={showAiDots ? <AiDot /> : false}
              connectNulls
            />
          )}

          {showMarket && (
            <Line
              type="stepAfter"
              dataKey="market"
              name={marketLabel}
              stroke="#F472B6"
              strokeWidth={2}
              dot={<MarketDot />}
              connectNulls
            />
          )}

          {/* AI-panel member lines (docs/LASSO.md §8): thinner, finer-dashed and
              semi-transparent so they read as a secondary, experimental source and never
              compete with the Oracul line. */}
          {panelMembers.map(m => (
            <Line
              key={`${m.model}:${m.mode}`}
              type="stepAfter"
              dataKey={panelKey(m.model, m.mode)}
              name={m.label}
              stroke={m.color}
              strokeOpacity={0.75}
              strokeWidth={1.5}
              strokeDasharray="2 3"
              dot={false}
              connectNulls
            />
          ))}

          {showPresets && (
            <Brush
              dataKey="ts"
              height={20}
              stroke="#4A5568"
              fill="#1A202C"
              travellerWidth={8}
              startIndex={brushStart}
              endIndex={brushEnd}
              onChange={(r: { startIndex?: number; endIndex?: number }) => {
                if (r.startIndex != null && r.endIndex != null) setBrush({ s: r.startIndex, e: r.endIndex })
              }}
              tickFormatter={(ts: number) => fmtDate(ts, locale)}
            />
          )}
        </LineChart>
      </ResponsiveContainer>
      {showMarket && (
        <p className="mt-1 px-1 text-[11px] text-gray-500" data-testid="market-not-identical">
          <span className="text-pink-400">●</span>{' '}
          {marketUrl ? (
            <a href={marketUrl} target="_blank" rel="noopener noreferrer" className="hover:text-gray-300 underline decoration-dotted">
              {marketLabel}
            </a>
          ) : marketLabel}
          {': '}
          {marketHint}
        </p>
      )}
      {showMarket && marketNote}
      {showPresets && (
        <div className="flex items-center justify-between mt-1 px-1 text-[10px] text-gray-500">
          <span>{tDots('zoomHint')}</span>
          {brush && (
            <button onClick={resetZoom} className="text-gray-500 hover:text-gray-300 font-medium">
              Reset zoom
            </button>
          )}
        </div>
      )}
      {expanded && canExpand && forecastId && (
        <ArticleDotsView forecastId={forecastId} aiLine={aiLine} onClose={closeExpanded} />
      )}
    </div>
  )
}
