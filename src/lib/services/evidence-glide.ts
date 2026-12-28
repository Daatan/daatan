import { isDeadlineDivergent } from '@/lib/utils/deadline-divergence'
import { PIN_HIGH, PIN_LOW } from '@/lib/percent-bounds'
import { DAY_MS } from '@/lib/time'

/**
 * The published number of an open-ended forecast as a function of current state
 * (daatan#2525): `published = glide(pool, c)`, `c = timeLeft / (timeLeft + evidenceAge)`.
 *
 * `pool` is the raw pool estimate and `evidenceAge` the weighted mean age of the rows behind
 * it, both from the same Oracul pool recompute. Every writer calls this one function: an
 * evidence write and the daily tick at the same instant publish the same number. Nothing here
 * reads a stored anchor, so the result can be recomputed from the pool alone.
 *
 * No prisma or server imports: `recordEstimate` and the requote cron both import it.
 */
export const GLIDE_ENGINE_VERSION = 'glide-v2'

// Re-exported for this module's existing importers.
export { PIN_LOW, PIN_HIGH }

/** Keeps the glide continuous as c -> 0: 0 and 1 are degenerate bases for a pure
 *  power-law interpolation (0^c stays 0 for all c>0, only jumping to 1 exactly
 *  at c=0), so a pool of exactly 0%/100% is nudged a hair inside the range. */
const P_EPSILON = 0.001

export type GlideDirection = 'ARRIVAL' | 'SURVIVAL'

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

/** The forecast fields that decide whether its published number glides. */
export interface GlideCandidateFields {
  status: string
  outcomeType: string
  settled: boolean
  claimArchetype: string | null
  claimDirection: string | null
  claimDeadline: Date | null
}

/**
 * Only an open-ended (DIFFUSE) active binary forecast with a direction and a deadline glides.
 * A settled forecast never does: the settlement pin takes precedence. The requote cron's
 * candidate query states the same conditions in SQL.
 */
export function isGlideCandidate<T extends GlideCandidateFields>(
  row: T,
): row is T & { claimDirection: GlideDirection; claimDeadline: Date } {
  return (
    row.status === 'ACTIVE' &&
    row.outcomeType === 'BINARY' &&
    !row.settled &&
    row.claimArchetype === 'DIFFUSE' &&
    (row.claimDirection === 'ARRIVAL' || row.claimDirection === 'SURVIVAL') &&
    row.claimDeadline !== null
  )
}

export interface EvidenceGlideInput {
  /** The raw pool estimate, 0-100. */
  pool: number
  /** Weighted mean age of the pool's dated rows, in days (Oracul `mean_evidence_age_days`). */
  evidenceAgeDays: number
  now: Date
  /** Parsed from claim TEXT — may diverge from resolveByDatetime. */
  claimDeadline: Date
  /** First day of the period the claim text states; null when it states none. */
  claimStart: Date | null
  resolveByDatetime: Date
  tauLeadDays: number
  direction: GlideDirection
}

export interface EvidenceGlideResult {
  /** 0-100, rounded, clamped to [PIN_LOW, PIN_HIGH]. */
  p: number
  /** The glide fraction used: 1 = the raw pool, 0 = at or past the horizon. */
  c: number
  cause: 'glide' | 'pin' | 'pin-provisional'
  /** horizon - tauLeadDays. */
  tEff: Date
  /** The deadline actually glided toward (the later date, on divergence). */
  horizon: Date
  /** claimDeadline and resolveByDatetime disagree beyond tolerance. */
  divergent: boolean
  /** now >= the LITERAL claimDeadline (independent of tauLeadDays/divergence). */
  deadlinePassed: boolean
  /** The window start the fraction was computed with; null when the claim states none. */
  claimStart: Date | null
}

/**
 * The constant-hazard glide (retro docs/TEMPORAL_MODEL_PLAN.md #3.3): 1-(1-pool)^c for
 * arrival, pool^c for survival. With time left, c = timeLeft / (timeLeft + evidenceAge):
 * fresh evidence publishes the pool nearly as is, and old evidence has already spent
 * part of the window it described. At the horizon c reaches 0, which is the pin.
 *
 * A claim about a later period ("in January 2027") has a `claimStart`. Time before it says
 * nothing about the claim, so only the evidence age inside the window counts: c stays 1 until
 * the window opens (daatan#2695).
 *
 * Returns null when the clock has nothing to say: the horizon has passed and the evidence
 * is, on average, newer than it. That pool already describes the world after the horizon,
 * so decaying it toward the pin would be wrong, and the caller leaves the published number
 * standing. (The anchor-based glide skipped the same case as "tEff at or before the anchor".)
 */
export function glideFromEvidenceAge(input: EvidenceGlideInput): EvidenceGlideResult | null {
  const { pool, now, claimDeadline, claimStart, resolveByDatetime, tauLeadDays, direction } = input
  const ageMs = Math.max(0, input.evidenceAgeDays) * DAY_MS

  const deadlinePassed = claimDeadline.getTime() <= now.getTime()
  const divergent = isDeadlineDivergent(claimDeadline, resolveByDatetime, now)
  const horizon = divergent
    ? new Date(Math.max(claimDeadline.getTime(), resolveByDatetime.getTime()))
    : claimDeadline
  const tEff = new Date(horizon.getTime() - tauLeadDays * DAY_MS)

  const leftMs = tEff.getTime() - now.getTime()
  const atOrPastHorizon = leftMs <= 0
  if (atOrPastHorizon && now.getTime() - ageMs >= tEff.getTime()) return null

  const windowMs = claimStart ? Math.max(0, now.getTime() - claimStart.getTime()) : Infinity
  const c = atOrPastHorizon ? 0 : leftMs / (leftMs + Math.min(ageMs, windowMs))
  const p = clamp(glideValue(pool, c, direction), PIN_LOW, PIN_HIGH)

  const cause: EvidenceGlideResult['cause'] = !atOrPastHorizon
    ? 'glide'
    : divergent
      ? 'glide' // reached the (safer, later) horizon, but disagreement is unresolved — never a hard pin
      : deadlinePassed
        ? 'pin'
        : 'pin-provisional' // tau_lead pushed tEff before the literal deadline

  return { p, c, cause, tEff, horizon, divergent, deadlinePassed, claimStart }
}

/** What an evidence write on a glide candidate publishes. */
export interface PoolWriteQuote {
  /** The glide applied to the pool; null when the write publishes the raw pool or is held. */
  glide: EvidenceGlideResult | null
  /** The standing number stays: the pool has no dated row to glide by. */
  held: boolean
  /** The number on the page after the write. */
  published: number | null
}

/**
 * The number an evidence write publishes for a glide candidate, given its pool.
 *
 * - The pool has an evidence age and the clock has a number: the glided pool.
 * - The horizon has passed and the evidence is newer than it: the raw pool. That pool
 *   describes the world after the horizon, and it is the only thing that still can.
 * - The pool has no dated row: the standing number stays (the raw pool if there is none),
 *   because an undated pool cannot say how much of the window it has already spent.
 */
export function quotePoolWrite(
  target: {
    claimDirection: GlideDirection
    claimDeadline: Date
    claimStart: Date | null
    resolveByDatetime: Date
    tauLeadDays: number | null
    confidence: number | null
  },
  pool: number,
  evidenceAgeDays: number | null,
  now: Date,
): PoolWriteQuote {
  if (evidenceAgeDays === null) {
    const held = target.confidence !== null
    return { glide: null, held, published: held ? target.confidence : pool }
  }
  const glide = glideFromEvidenceAge({
    pool,
    evidenceAgeDays,
    now,
    claimDeadline: target.claimDeadline,
    claimStart: target.claimStart,
    resolveByDatetime: target.resolveByDatetime,
    tauLeadDays: target.tauLeadDays ?? 0,
    direction: target.claimDirection,
  })
  return { glide, held: false, published: glide !== null ? glide.p : pool }
}

/** The glide applied to one value, 0-100 in and out. Also used on a CI bound so the band
 *  stays coherent with the point estimate (and collapses to the point value at the pin). */
/**
 * How a published number was derived from the pool, as stored on its snapshot under
 * `meta.glide`. One shape for every writer (daatan#2538): an evidence write and the daily
 * requote record the same keys, so a replay or a query reads one place.
 *
 * `held` rows have no `c`, `tEff` or band: nothing was computed, the standing number stayed.
 * Requote rows written before this shape kept the same keys flat in `meta`, without a band.
 */
// A type alias, not an interface: Prisma's JSON input type needs the implicit index signature.
export type GlideMeta = {
  engineVersion: string
  cause: EvidenceGlideResult['cause'] | 'held'
  /** The pool's number the glide started from. */
  pool: number
  evidenceAgeDays: number | null
  /** ARRIVAL or SURVIVAL on every glided row; the writers pass what the forecast holds. */
  direction: string | null | undefined
  /** The instant the number was computed at; the row's createdAt is the insert time. */
  at: string
  c?: number
  tEff?: string
  /** The window start `c` was computed with; absent when the claim states none. */
  claimStart?: string
  /** The band published with the number; the row's own CI describes the raw pool. */
  ciLow?: number | null
  ciHigh?: number | null
}

export function glideMeta(input: {
  glide: EvidenceGlideResult | null
  pool: number
  evidenceAgeDays: number | null
  direction: string | null | undefined
  now: Date
  band?: { aiCiLow: number | null; aiCiHigh: number | null }
}): { glide: GlideMeta } {
  const base = {
    engineVersion: GLIDE_ENGINE_VERSION,
    pool: input.pool,
    evidenceAgeDays: input.evidenceAgeDays,
    direction: input.direction,
    at: input.now.toISOString(),
  }
  if (input.glide === null) return { glide: { ...base, cause: 'held' } }
  return {
    glide: {
      ...base,
      cause: input.glide.cause,
      c: input.glide.c,
      tEff: input.glide.tEff.toISOString(),
      ...(input.glide.claimStart ? { claimStart: input.glide.claimStart.toISOString() } : {}),
      ...(input.band ? { ciLow: input.band.aiCiLow, ciHigh: input.band.aiCiHigh } : {}),
    },
  }
}

export function glideValue(v: number, c: number, direction: GlideDirection): number {
  const frac = clamp(v / 100, P_EPSILON, 1 - P_EPSILON)
  const result = direction === 'ARRIVAL' ? 1 - Math.pow(1 - frac, c) : Math.pow(frac, c)
  return Math.round(clamp(result * 100, 0, 100))
}

/**
 * The band for a published number: the pool's CI glided with the same `c` as the point.
 *
 * `glideValue` is strictly increasing in v, so gliding both bounds and the point on one `c`
 * preserves low <= p <= high by construction (daatan#1489). The final clamp is only needed
 * because the point clamps to [PIN_LOW, PIN_HIGH] while the bounds clamp to [0, 100]: at
 * full decay an ARRIVAL point floors at PIN_LOW while its bounds keep going to 0.
 */
export function glideBand(
  pool: { ciLow: number | null; ciHigh: number | null },
  c: number,
  direction: GlideDirection,
  p: number,
): { aiCiLow: number | null; aiCiHigh: number | null } {
  const low = pool.ciLow !== null ? glideValue(pool.ciLow, c, direction) : null
  const high = pool.ciHigh !== null ? glideValue(pool.ciHigh, c, direction) : null
  return {
    aiCiLow: low === null ? null : Math.min(low, p),
    aiCiHigh: high === null ? null : Math.max(high, p),
  }
}
