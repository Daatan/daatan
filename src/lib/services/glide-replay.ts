import { glideBand, quotePoolWrite, type GlideDirection } from '@/lib/services/evidence-glide'
import { DAY_MS } from '@/lib/time'

/**
 * Replay of the published-number math on exported rows (daatan#2538): recompute what
 * `quotePoolWrite` publishes for each row and compare it with the number that was stored.
 * The point is to see, before a change to `evidence-glide.ts` ships, which forecasts it
 * moves and by how much. No prisma or server imports: `scripts/replay-glide.ts` feeds it a
 * file.
 */


/** One exported row. Dates are ISO strings; `scripts/replay-glide-export.sql` writes them. */
export interface ReplayRow {
  id: string
  slug?: string | null
  /** The instant the number was computed at (the row's `at`; its insert time on rows that
   *  predate that key, which can be a moment later and move a rounding by a point). */
  at: string
  direction: GlideDirection
  claimDeadline: string
  /** The window start stored with the row; absent when it was computed without one. */
  claimStart?: string | null
  resolveByDatetime: string
  tauLeadDays?: number | null
  /** The raw pool estimate, 0-100. */
  pool: number
  /** The pool's weighted mean evidence age in days; null when it had no dated row. */
  evidenceAgeDays: number | null
  /** The pool's own band, when the export has it. */
  ciLow?: number | null
  ciHigh?: number | null
  /** The number on the page before this write: what a held write keeps. */
  standing?: number | null
  /** The number that was published, to compare with. */
  published?: number | null
  /** `tEff` as stored with the row, to tell an edited forecast from a changed formula. */
  storedTEff?: string | null
}

export type ReplayVerdict =
  /** The recomputed number equals the stored one. */
  | 'same'
  /** It differs, and the forecast's dates are the ones the row was written with. */
  | 'differs'
  /** It differs, and the forecast's deadline or lead time was edited after the write. */
  | 'forecast-edited'
  /** The row has no stored number: the replay only prices it. */
  | 'no-stored-number'
  /** A held write with no standing number in the export: nothing to recompute. */
  | 'held-no-standing'

export interface ReplayResult {
  id: string
  slug: string | null
  /** The moment the row was priced at: its own `at`, or the replay's `now`. */
  pricedAt: string
  pool: number
  evidenceAgeDays: number | null
  /** What the math publishes; null only for `held-no-standing`. */
  recomputed: number | null
  band: { aiCiLow: number | null; aiCiHigh: number | null } | null
  /** The glide fraction, null when the row was not glided. */
  c: number | null
  cause: 'glide' | 'pin' | 'pin-provisional' | 'held' | 'raw-pool'
  stored: number | null
  /** recomputed - stored. */
  delta: number | null
  verdict: ReplayVerdict
}

export interface ReplayOptions {
  /**
   * Price every row at this moment instead of its own write time, as if the pool had not
   * changed since. The evidence age grows by the time elapsed. That is an approximation:
   * the Oracul reweights rows as they age, so the true mean age grows a little differently.
   */
  now?: Date
}

/** tEff values written by the same inputs agree to the millisecond; allow for rounding. */
const TEFF_TOLERANCE_MS = 1000

export function replayRow(row: ReplayRow, opts: ReplayOptions = {}): ReplayResult {
  const at = new Date(row.at)
  const now = opts.now ?? at
  const elapsedDays = Math.max(0, (now.getTime() - at.getTime()) / DAY_MS)
  const evidenceAgeDays = row.evidenceAgeDays === null ? null : row.evidenceAgeDays + elapsedDays
  const stored = row.published ?? null
  const base = {
    id: row.id,
    slug: row.slug ?? null,
    pricedAt: now.toISOString(),
    pool: row.pool,
    evidenceAgeDays,
    stored,
  }

  if (evidenceAgeDays === null && (row.standing ?? null) === null && stored !== null) {
    // A held write keeps the standing number. Without it the stored number cannot be
    // recomputed; treating the pool as the answer would report a false difference.
    return { ...base, recomputed: null, band: null, c: null, cause: 'held', delta: null, verdict: 'held-no-standing' }
  }

  const quote = quotePoolWrite(
    {
      claimDirection: row.direction,
      claimDeadline: new Date(row.claimDeadline),
      claimStart: row.claimStart ? new Date(row.claimStart) : null,
      resolveByDatetime: new Date(row.resolveByDatetime),
      tauLeadDays: row.tauLeadDays ?? null,
      confidence: row.standing ?? null,
    },
    row.pool,
    evidenceAgeDays,
    now,
  )
  const recomputed = quote.published
  const cause: ReplayResult['cause'] = quote.glide !== null ? quote.glide.cause : quote.held ? 'held' : 'raw-pool'
  const band =
    quote.glide !== null && recomputed !== null
      ? glideBand({ ciLow: row.ciLow ?? null, ciHigh: row.ciHigh ?? null }, quote.glide.c, row.direction, recomputed)
      : null
  const delta = recomputed !== null && stored !== null ? recomputed - stored : null

  let verdict: ReplayVerdict
  if (stored === null) verdict = 'no-stored-number'
  else if (delta === 0) verdict = 'same'
  else if (
    quote.glide !== null &&
    row.storedTEff != null &&
    Math.abs(new Date(row.storedTEff).getTime() - quote.glide.tEff.getTime()) > TEFF_TOLERANCE_MS
  )
    verdict = 'forecast-edited'
  else verdict = 'differs'

  return { ...base, recomputed, band, c: quote.glide?.c ?? null, cause, delta, verdict }
}

export interface ReplaySummary {
  rows: number
  byVerdict: Record<ReplayVerdict, number>
  byCause: Record<ReplayResult['cause'], number>
  /** Over rows with both numbers. */
  compared: number
  lower: number
  higher: number
  meanDelta: number | null
  maxAbsDelta: number | null
  /** |delta| of at least 10 points. */
  movedTenOrMore: number
}

export function summarizeReplay(results: ReplayResult[]): ReplaySummary {
  const byVerdict: ReplaySummary['byVerdict'] = {
    same: 0,
    differs: 0,
    'forecast-edited': 0,
    'no-stored-number': 0,
    'held-no-standing': 0,
  }
  const byCause: ReplaySummary['byCause'] = { glide: 0, pin: 0, 'pin-provisional': 0, held: 0, 'raw-pool': 0 }
  const deltas: number[] = []
  for (const r of results) {
    byVerdict[r.verdict]++
    byCause[r.cause]++
    if (r.delta !== null) deltas.push(r.delta)
  }
  return {
    rows: results.length,
    byVerdict,
    byCause,
    compared: deltas.length,
    lower: deltas.filter((d) => d < 0).length,
    higher: deltas.filter((d) => d > 0).length,
    meanDelta: deltas.length ? deltas.reduce((a, b) => a + b, 0) / deltas.length : null,
    maxAbsDelta: deltas.length ? Math.max(...deltas.map(Math.abs)) : null,
    movedTenOrMore: deltas.filter((d) => Math.abs(d) >= 10).length,
  }
}

/**
 * Parse an export: one JSON object per line. Blank lines and psql's own framing (a line
 * that does not start with `{`) are skipped, so the output of `psql -At` can be fed as is.
 * A line that starts with `{` and does not parse, or lacks a required field, is an error:
 * a silently dropped row would make the summary look cleaner than the data.
 */
export function parseReplayExport(text: string): ReplayRow[] {
  const rows: ReplayRow[] = []
  text.split('\n').forEach((line, i) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    let row: ReplayRow
    try {
      row = JSON.parse(trimmed) as ReplayRow
    } catch {
      throw new Error(`line ${i + 1}: not valid JSON`)
    }
    for (const key of ['id', 'at', 'direction', 'claimDeadline', 'resolveByDatetime'] as const) {
      if (typeof row[key] !== 'string') throw new Error(`line ${i + 1}: missing "${key}"`)
    }
    if (row.direction !== 'ARRIVAL' && row.direction !== 'SURVIVAL') throw new Error(`line ${i + 1}: direction "${row.direction}"`)
    if (typeof row.pool !== 'number') throw new Error(`line ${i + 1}: missing "pool"`)
    if (row.evidenceAgeDays === undefined) throw new Error(`line ${i + 1}: missing "evidenceAgeDays" (null when the pool had no dated row)`)
    for (const key of ['at', 'claimDeadline', 'resolveByDatetime'] as const) {
      if (Number.isNaN(new Date(row[key]).getTime())) throw new Error(`line ${i + 1}: "${key}" is not a date`)
    }
    rows.push(row)
  })
  return rows
}
