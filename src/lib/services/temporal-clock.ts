import { Prisma, ClaimDirection, ClaimArchetype } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import {
  saveClockSnapshot,
  getHeldPinProbability,
  getLatestPoolNumber,
  latestEvidenceAssertsSettlement,
} from '@/lib/services/context'
import { recomputeFromPool, type PoolRecompute } from '@/lib/services/evidence-pool'
import {
  GLIDE_ENGINE_VERSION,
  glideMeta,
  PIN_LOW,
  PIN_HIGH,
  glideBand,
  glideFromEvidenceAge,
  glideValue,
  type EvidenceGlideResult,
} from '@/lib/services/evidence-glide'
import { MATERIAL_CHANGE_PTS, stanceToPercent } from '@/lib/services/oracle-snapshot'
import { classifyAndStoreTemporal } from '@/lib/services/temporal-classifier'
import { DEADLINE_AGREEMENT_TOLERANCE_MS } from '@/lib/utils/deadline-divergence'
import {
  notifyDeadlineApproaching,
  notifyDeadlinePassedQuietly,
  notifyPendingPastDeadline,
  notifyProvisionalImpossibility,
  notifyDeadlineDivergence,
  notifyRequoteSummary,
  notifySettledDrift,
  notifyUnlatchedPin,
} from '@/lib/services/telegram'

const log = createLogger('temporal-clock')

export const TEMPORAL_ENGINE_VERSION = GLIDE_ENGINE_VERSION

// The glide itself lives in evidence-glide.ts, which `recordEstimate` imports too
// (daatan#2525). Re-exported for this module's existing importers.
export { PIN_LOW, PIN_HIGH, glideBand, glideValue }

// DEADLINE_AGREEMENT_TOLERANCE_MS re-exported below for existing importers
// (temporal-clock.math.test.ts) — the canonical definition now lives in
// deadline-divergence.ts so a client component can share it without pulling
// in this module's server-only deps (daatan#1234).
export { DEADLINE_AGREEMENT_TOLERANCE_MS }

const SELF_HEAL_BATCH_SIZE = 5

/** Pool recomputes in flight at once during a requote run. */
const REQUOTE_CONCURRENCY = 3
/** No new candidate starts this long after the run began. The request is allowed 120 s
 *  (nginx `proxy_read_timeout`, the workflow's curl); a recompute already in flight may
 *  take POOL_RECOMPUTE_TIMEOUT_MS more, and the sweeps run after that. */
const REQUOTE_BUDGET_MS = 75_000

/** Consecutive failed recomputes after which a run stops calling the Oracul. */
const REQUOTE_MAX_FAILED_IN_A_ROW = 3

function shuffled<T>(items: T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

/** #1185 sweep: leave same-day human resolutions alone before alerting. */
const PENDING_DEADLINE_GRACE_MS = 12 * 3600_000

/** Fraction of publishedAt → claimDeadline after which the heads-up fires (daatan#1854). */
const HEADS_UP_FRACTION = 0.9
/** Shorter intervals are skipped: 90% of a 2-day forecast is reached almost at publish. */
const HEADS_UP_MIN_INTERVAL_MS = 3 * 86_400_000

/** How far a latched forecast's published probability may sit from the value its
 *  settlement pin published before the pair stops telling one story (daatan#1490).
 *  Below 10pt the number and the badge still agree in substance — a pin at 97 next
 *  to 92 reads as the same claim. At 10pt and beyond the page asserts an accomplished
 *  fact beside a number that visibly no longer does, and one of the two is wrong.
 *  Measured against the population that motivated the issue: the drifts were 5, 12,
 *  15, 22, 28, 32 and (post-A6) 42, so this catches every case except the 5. */
const SETTLED_DRIFT_PTS = 10

export interface RequoteSummary {
  examined: number
  glided: number
  pinned: number
  provisionalPins: number
  unchanged: number
  /** No pool estimate to glide: nothing usable pooled, the pool abstained, or the Oracul
   *  is not configured. */
  skippedNoPool: number
  /** The pool recompute call failed (timeout, non-2xx). The published number stands and
   *  the next run retries. */
  skippedPoolUnavailable: number
  /** The pool has no dated row, so there is no evidence age to glide by. */
  skippedNoEvidenceAge: number
  /** The horizon has passed and the evidence is newer than it: the clock has nothing to say. */
  skippedPastHorizon: number
  /** Candidates whose pool asserts settlement while `Prediction.settled` is false
   *  — the latch gap of daatan#1498. Not a normal skip: it is an invariant violation
   *  the clock declines to act on, and the only place anything looks for it. */
  skippedUnlatchedPin: number
  /** Candidates not reached before the run's time budget ran out. The next run starts
   *  with a different order, so the same forecasts are not left out every day. */
  deferred: number
  selfHealed: number
  divergenceAlerts: number
  deadlineAlerts: number
  provisionalAlerts: number
  pendingDeadlineAlerts: number
  /** "Approaching deadline" heads-ups sent this run (daatan#1854). */
  headsUpAlerts: number
  /** Latched forecasts whose published number has drifted off their settlement
   *  pin far enough to be re-verified rather than believed (daatan#1490). */
  settledDriftAlerts: number
  /** The mirror: forecasts whose latest evidence asserts settlement while the latch
   *  is false (daatan#1498). Nothing else looks for this state — #1490's sweep
   *  selects on the latch, so it structurally cannot see them. */
  unlatchedPinAlerts: number
  /** Latched ACTIVE forecasts found outside Awaiting Resolution with no human dismissal,
   *  and put back. `recordEstimate` now keeps them there; this repairs rows written
   *  before it did, and any later path that clears the flag without a dismissal. */
  latchedRequeued: number
  errors: number
  /** Candidates whose settlement pin is blocked by settled votes in both directions
   *  (retro#1223). One wrong vote is enough, and nothing clears it without a person: the
   *  daily summary lists them so someone looks at the minority vote. */
  settlementConflicts: { id: string; slug: string | null; claimText: string }[]
  /** Candidates with settled votes that are too old or too weak to pin (daatan#2596), so the
   *  clock keeps moving the number. Each is listed once, and again when a new settled vote
   *  arrives. */
  agedPins: { id: string; slug: string | null; claimText: string }[]
  deltas: number[]
  /** Dry run only: what each candidate would publish, beside what it shows now. */
  preview: { id: string; slug: string | null; from: number | null; to: number; pool: number; c: number }[]
}

function emptySummary(): RequoteSummary {
  return {
    examined: 0,
    glided: 0,
    pinned: 0,
    provisionalPins: 0,
    unchanged: 0,
    skippedNoPool: 0,
    skippedPoolUnavailable: 0,
    skippedNoEvidenceAge: 0,
    skippedPastHorizon: 0,
    skippedUnlatchedPin: 0,
    deferred: 0,
    selfHealed: 0,
    divergenceAlerts: 0,
    deadlineAlerts: 0,
    provisionalAlerts: 0,
    pendingDeadlineAlerts: 0,
    headsUpAlerts: 0,
    settledDriftAlerts: 0,
    unlatchedPinAlerts: 0,
    latchedRequeued: 0,
    errors: 0,
    settlementConflicts: [],
    agedPins: [],
    deltas: [],
    preview: [],
  }
}

interface RequoteCandidate {
  id: string
  slug: string | null
  claimText: string
  confidence: number | null
  /** Stored band. Read ONLY to detect the pre-fix corrupted state — never glided
   *  from; the band is glided from the pool CI via glideBand (daatan#1489). */
  aiCiLow: number | null
  aiCiHigh: number | null
  claimDeadline: Date | null
  claimStart: Date | null
  claimDirection: ClaimDirection | null
  claimArchetype: ClaimArchetype | null
  tauLeadDays: number | null
  resolveByDatetime: Date
  createdAt: Date
  deadlinePassedAlertAt: Date | null
  teffProvisionalAlertAt: Date | null
  divergenceAlertAt: Date | null
  agedPinAlertAt: Date | null
}

/** claimArchetype is added per-call from the allowlist (see runRequote) — v1
 *  only ever prices DIFFUSE; scheduled/threshold/none never glide. */
export const CANDIDATE_WHERE = {
  status: 'ACTIVE',
  outcomeType: 'BINARY',
  settled: false, // settlement pin takes precedence — the clock never touches a settled forecast
  claimDirection: { in: [ClaimDirection.ARRIVAL, ClaimDirection.SURVIVAL] },
  claimDeadline: { not: null },
} satisfies Prisma.PredictionWhereInput

async function selfHeal(limit: number): Promise<number> {
  const unclassified = await prisma.prediction.findMany({
    where: { status: 'ACTIVE', classifierVersion: null },
    select: { id: true, claimText: true, resolveByDatetime: true, outcomeType: true },
    take: limit,
  })
  let healed = 0
  for (const p of unclassified) {
    try {
      await classifyAndStoreTemporal(p)
      healed++
    } catch (err) {
      log.warn({ predictionId: p.id, err }, 'requote self-heal classification failed')
    }
  }
  return healed
}

/** Fire when never alerted, or when the last alert predates the CURRENT
 *  deadline — reclassifying to a later date re-arms once that date passes
 *  too, instead of a plain NULL check permanently silencing the forecast. */
function dueForAlert(alertAt: Date | null, deadline: Date): boolean {
  return alertAt === null || alertAt.getTime() < deadline.getTime()
}

/** retro's suppression reason for a pin blocked by valid settled votes in both directions. */
const SETTLEMENT_CONFLICT_REASON = 'settlement_conflict'
/** retro's suppression reason for settled votes whose combined weight, recency included, is
 *  below what a pin needs. */
const SETTLEMENT_FLOOR_REASON = 'settlement_quality_floor'

/** Never listed, or a settled vote was added since. A daily repeat of the same votes would
 *  only teach people to skip the line. */
function agedPinIsNews(c: RequoteCandidate, pool: PoolRecompute): boolean {
  const last = c.agedPinAlertAt
  return last === null || pool.usableArticles.some((a) => a.settled === true && a.addedAt.getTime() > last.getTime())
}

/** Why a candidate's published number was left alone this run. */
type RequoteSkip = 'no-pool' | 'pool-unavailable' | 'no-evidence-age' | 'past-horizon' | 'unlatched-pin'

interface RequoteQuote {
  result: EvidenceGlideResult
  /** The raw pool estimate the glide started from, percent. */
  pool: number
  evidenceAgeDays: number
  band: { aiCiLow: number | null; aiCiHigh: number | null }
}

/**
 * One candidate's number for today: recompute its pool (compute-only, no search and no
 * model call) and glide it by the pool's evidence age, with the same function an evidence
 * write uses (daatan#2525). Reads only; the caller writes.
 *
 * A pool that asserts settlement on a candidate is the latch gap of daatan#1498: the
 * candidate query already filters `settled: false`, so the latch is missing, and gliding
 * would decay a settlement pin as if it were an estimate. Declining leaves the published
 * number where it is; the ordinary push path latches it.
 */
async function quoteCandidate(
  c: RequoteCandidate,
  now: Date,
  summary: Pick<RequoteSummary, 'settlementConflicts' | 'agedPins'>,
): Promise<RequoteQuote | RequoteSkip> {
  const direction = c.claimDirection as 'ARRIVAL' | 'SURVIVAL'
  const pool = await recomputeFromPool(
    c.id,
    c.claimDirection,
    c.claimDeadline,
    c.createdAt,
    c.claimArchetype,
    c.claimText,
    { shadowContext: false },
  )
  if (pool === null) return 'no-pool'
  if ('kind' in pool) return 'pool-unavailable'
  if (pool.insufficientData) return 'no-pool'
  // Noted before any skip below: a blocked pin matters whether or not today's number moves.
  if (pool.settlementSuppressionReason === SETTLEMENT_CONFLICT_REASON) {
    summary.settlementConflicts.push({ id: c.id, slug: c.slug, claimText: c.claimText })
  }
  if (pool.settlementSuppressionReason === SETTLEMENT_FLOOR_REASON && agedPinIsNews(c, pool)) {
    summary.agedPins.push({ id: c.id, slug: c.slug, claimText: c.claimText })
  }
  if (pool.settled) {
    log.warn(
      { predictionId: c.id, slug: c.slug },
      'requote skipped: pool asserts settlement but Prediction.settled is false (daatan#1498)',
    )
    return 'unlatched-pin'
  }
  if (pool.meanEvidenceAgeDays === null) return 'no-evidence-age'

  const poolPercent = stanceToPercent(pool.mean)
  const result = glideFromEvidenceAge({
    pool: poolPercent,
    evidenceAgeDays: pool.meanEvidenceAgeDays,
    now,
    claimDeadline: c.claimDeadline!,
    claimStart: c.claimStart,
    resolveByDatetime: c.resolveByDatetime,
    tauLeadDays: c.tauLeadDays ?? 0,
    direction,
  })
  if (result === null) return 'past-horizon'
  return {
    result,
    pool: poolPercent,
    evidenceAgeDays: pool.meanEvidenceAgeDays,
    band: glideBand(
      { ciLow: stanceToPercent(pool.ciLow), ciHigh: stanceToPercent(pool.ciHigh) },
      result.c,
      direction,
      result.p,
    ),
  }
}

function countSkip(skip: RequoteSkip, summary: RequoteSummary): void {
  if (skip === 'no-pool') summary.skippedNoPool++
  else if (skip === 'pool-unavailable') summary.skippedPoolUnavailable++
  else if (skip === 'no-evidence-age') summary.skippedNoEvidenceAge++
  else if (skip === 'past-horizon') summary.skippedPastHorizon++
  else summary.skippedUnlatchedPin++
}

async function processCandidate(c: RequoteCandidate, now: Date, summary: RequoteSummary): Promise<void> {
  const deadlinePassed = c.claimDeadline !== null && c.claimDeadline.getTime() <= now.getTime()

  // Single-shot literal-deadline alert applies even without a number to publish —
  // an unfired glide shouldn't also mean a silent, unresolvable deadline.
  if (deadlinePassed && dueForAlert(c.deadlinePassedAlertAt, c.claimDeadline!)) {
    notifyDeadlinePassedQuietly(
      { id: c.id, claimText: c.claimText, slug: c.slug },
      c.claimDirection === ClaimDirection.ARRIVAL ? 'arrival' : 'survival',
      c.claimDeadline!,
    )
    await prisma.prediction.update({ where: { id: c.id }, data: { deadlinePassedAlertAt: now } })
    summary.deadlineAlerts++
  }

  const quote = await quoteCandidate(c, now, summary)
  if (typeof quote === 'string') {
    countSkip(quote, summary)
    return
  }
  const { result } = quote

  if (result.divergent && dueForAlert(c.divergenceAlertAt, c.claimDeadline!)) {
    notifyDeadlineDivergence({ id: c.id, claimText: c.claimText, slug: c.slug }, c.claimDeadline!, c.resolveByDatetime)
    await prisma.prediction.update({ where: { id: c.id }, data: { divergenceAlertAt: now } })
    summary.divergenceAlerts++
  }

  if (result.cause === 'pin-provisional' && dueForAlert(c.teffProvisionalAlertAt, c.claimDeadline!)) {
    notifyProvisionalImpossibility({ id: c.id, claimText: c.claimText, slug: c.slug }, result.tEff, c.claimDeadline!, c.tauLeadDays ?? 0)
    await prisma.prediction.update({ where: { id: c.id }, data: { teffProvisionalAlertAt: now } })
    summary.provisionalAlerts++
  }

  // An abstained forecast has null confidence, so `?? result.p` below makes delta exactly
  // 0 and the material-change test swallows the write. That fallback is right for what it
  // was written for — don't churn a first-run row that has no prior — and exactly wrong
  // for a pin: the impossibility pin outranks abstention in the publish-time precedence
  // (system-model §6.2) precisely because "we have no evidence" is not a reason to withhold
  // "this can no longer happen". Scoped to pins: a glide over a null-confidence row still
  // has no prior to be material against, and letting it through would churn every tick.
  // (daatan#1265)
  const isPin = result.cause === 'pin' || result.cause === 'pin-provisional'
  const hasNoPrior = c.confidence === null
  const prevConfidence = c.confidence ?? result.p
  const delta = Math.abs(result.p - prevConfidence)
  // daatan#1489 self-heal: a row whose stored point sits outside its stored band is
  // carrying a band compounded by the pre-fix glide. Its point is typically stable, so
  // the material-change gate would skip it forever and the nonsense band would never be
  // rewritten. Let exactly one write through; glideBand then restores low <= p <= high,
  // so this stops firing on the next tick.
  const bandCorrupt =
    c.confidence !== null &&
    c.aiCiLow !== null &&
    c.aiCiHigh !== null &&
    (c.confidence < c.aiCiLow || c.confidence > c.aiCiHigh)
  if (delta < MATERIAL_CHANGE_PTS && !(isPin && hasNoPrior) && !bandCorrupt) {
    summary.unchanged++
    return
  }

  await saveClockSnapshot({
    predictionId: c.id,
    probability: result.p,
    ...quote.band,
    // The same shape an evidence write stores (daatan#2538), band included.
    meta: glideMeta({
      glide: result,
      pool: quote.pool,
      evidenceAgeDays: quote.evidenceAgeDays,
      direction: c.claimDirection,
      now,
      band: quote.band,
    }),
  })

  // Only a row with a prior has a delta. Pushing the 0 that `?? result.p` manufactures for
  // a null-confidence pin would drag deltaP50/deltaMax toward zero with a number that
  // describes nothing (daatan#1265).
  if (!hasNoPrior) summary.deltas.push(delta)
  if (result.cause === 'pin') summary.pinned++
  else if (result.cause === 'pin-provisional') summary.provisionalPins++
  else summary.glided++
}

/**
 * The moment the heads-up is due for a forecast, or null when it never is (interval
 * shorter than HEADS_UP_MIN_INTERVAL_MS, or deadline not after publish).
 */
export function headsUpThreshold(publishedAt: Date, deadline: Date): Date | null {
  const span = deadline.getTime() - publishedAt.getTime()
  if (span < HEADS_UP_MIN_INTERVAL_MS) return null
  return new Date(publishedAt.getTime() + span * HEADS_UP_FRACTION)
}

/**
 * daatan#1854: a date-based heads-up so admins hear about a forecast BEFORE its
 * deadline, not only at it (`notifyDeadlinePassedQuietly`). Population-wide and
 * independent of the archetype allowlist, like the sweep above. Skips forecasts that
 * are already latched or in Awaiting Resolution — the settled alert and the band own
 * those. Single-shot: stamped on send; re-arms only when a later deadline pushes the
 * 90% point past the stamp.
 */
async function alertApproachingDeadline(now: Date, summary: RequoteSummary): Promise<void> {
  const candidates = await prisma.prediction.findMany({
    where: {
      status: 'ACTIVE',
      resolvedAt: null,
      settled: false,
      awaitingAiResolution: false,
      publishedAt: { not: null },
      claimDeadline: { gt: now },
    },
    select: {
      id: true,
      slug: true,
      claimText: true,
      confidence: true,
      publishedAt: true,
      claimDeadline: true,
      deadlineHeadsUpAlertAt: true,
    },
  })

  for (const p of candidates ?? []) {
    try {
      const threshold = headsUpThreshold(p.publishedAt!, p.claimDeadline!)
      if (threshold === null || now.getTime() < threshold.getTime()) continue
      if (p.deadlineHeadsUpAlertAt && p.deadlineHeadsUpAlertAt.getTime() >= threshold.getTime()) continue
      notifyDeadlineApproaching(
        { id: p.id, claimText: p.claimText, slug: p.slug },
        p.confidence,
        p.claimDeadline!,
        now,
      )
      await prisma.prediction.update({ where: { id: p.id }, data: { deadlineHeadsUpAlertAt: now } })
      summary.headsUpAlerts++
    } catch (err) {
      summary.errors++
      log.warn({ predictionId: p.id, err }, 'deadline heads-up alert failed')
    }
  }
}

/**
 * #1185: a PENDING pred outside the awaiting-AI probability band has no
 * automated resolution path and no human alert — the deadline alert above
 * only covers ACTIVE candidates, and the ACTIVE→PENDING transition happens
 * lazily from the forecasts list API, so a pred can leave ACTIVE before the
 * sweep ever alerted on it. Alert-only: surface it on the clean channel and
 * stamp deadlinePassedAlertAt; resolution semantics stay untouched.
 * Deliberately independent of the archetype allowlist — coupling a safety
 * alert to unrelated gating is exactly how #1185 happened.
 */
async function alertPendingPastDeadline(now: Date, summary: RequoteSummary): Promise<void> {
  const stuck = await prisma.prediction.findMany({
    where: {
      status: 'PENDING',
      resolvedAt: null,
      claimDeadline: { lt: new Date(now.getTime() - PENDING_DEADLINE_GRACE_MS) },
      deadlinePassedAlertAt: null,
    },
    select: { id: true, slug: true, claimText: true, claimDeadline: true },
  })

  for (const p of stuck) {
    try {
      notifyPendingPastDeadline({ id: p.id, claimText: p.claimText, slug: p.slug }, p.claimDeadline!)
      await prisma.prediction.update({ where: { id: p.id }, data: { deadlinePassedAlertAt: now } })
      summary.pendingDeadlineAlerts++
    } catch (err) {
      summary.errors++
      log.warn({ predictionId: p.id, err }, 'pending-deadline alert failed')
    }
  }
}

/**
 * daatan#1490. `settled` is the strongest claim the system makes about a forecast,
 * and it is sticky: the writers only ever set it true, and the single admin
 * one-click is the only way back. The probability underneath it is not sticky — it
 * keeps being re-derived from evidence — so the two drift apart, and all seven
 * latched ACTIVE forecasts were pinned at 97 while showing 55–97.
 *
 * Of the three options on the issue this implements (2): drift forces
 * re-verification. Not (1), auto-clear — that removes the badge and leaves a
 * forecast that was once settled looking identical to one that never was, deciding
 * nothing. Not (3), let the pin hold the probability — the A6 remediation moved two
 * of these *further* from their pins onto numbers that reproduce their own pools to
 * within 0.4pp, so on this population the pin is the stale artefact and freezing the
 * number to it would publish what the evidence contradicts.
 *
 * daatan#2558 (2026-12-14) took (3) after all, on newer numbers: since the share bar
 * (daatan#1525) 14 of 14 latched forecasts resolved on the pin's side, while unpinned
 * recomputes took correct pins off 97 or 3 eight times in 30 days. The published number
 * is now held at the pin, and this sweep watches the pool under it instead.
 *
 * Re-verification here means the queue a human actually works from: the forecast
 * goes back into Awaiting Resolution (`/api/forecasts?awaitingAiResolution`) and
 * pages once. That flag used to be recomputed on every estimate write from the
 * current number alone, so a latched forecast silently dropped OUT of the queue as it
 * drifted — which is exactly how these seven became invisible — and the next write
 * after this sweep dropped it again. `recordEstimate` now holds a latched forecast in
 * the queue, and `requeueStrandedLatches` repairs rows that lost the flag.
 */
async function reverifyDriftedSettled(now: Date, summary: RequoteSummary): Promise<void> {
  // Guarded against the column not being there yet. blue-green-deploy.sh Phase 5 runs
  // `prisma migrate deploy` before the swap and aborts on failure, so ordinarily the
  // column lands ahead of this code — but the cron also runs against environments that
  // were not deployed that way (a restored DB, a hand-rolled container), and there an
  // unguarded throw would take the whole requote down with it. Degrades to one counted
  // error per run, which shows up in the summary rather than passing for a clean run.
  let latched: { id: string; slug: string | null; claimText: string; confidence: number | null; settledDriftAlertAt: Date | null; awaitingDismissedAt: Date | null }[]
  try {
    latched = await prisma.prediction.findMany({
      where: { status: 'ACTIVE', settled: true, confidence: { not: null } },
      select: { id: true, slug: true, claimText: true, confidence: true, settledDriftAlertAt: true, awaitingDismissedAt: true },
    })
  } catch (err) {
    summary.errors++
    log.warn({ err }, 'settled-drift sweep query failed — is the #1490 migration applied?')
    return
  }

  for (const p of latched) {
    try {
      // A latched forecast is held at its pin (daatan#2558), so the published number no
      // longer drifts. What can still walk away is the evidence pool underneath it, and
      // that is the signal for a human to look: resolve, or clear a false latch.
      const [pin, pool] = await Promise.all([getHeldPinProbability(p.id), getLatestPoolNumber(p.id)])
      // No snapshot carries the pin (pre-#1053 latch, or a backfilled one). Nothing
      // to compare against, and inventing a baseline from the current number would
      // define the drift away.
      if (pin === null || pool === null) continue

      const drift = Math.abs(pin - pool)
      if (drift < SETTLED_DRIFT_PTS) {
        // Re-arm: the gap closed, so a later re-crossing pages again.
        if (p.settledDriftAlertAt !== null) {
          await prisma.prediction.update({ where: { id: p.id }, data: { settledDriftAlertAt: null } })
        }
        continue
      }
      if (p.settledDriftAlertAt !== null) continue // already firing, already queued
      // A human dismissed this one (daatan#1659); recordEstimate forgets the
      // dismissal once the number moves, and the sweep re-checks daily.
      if (p.awaitingDismissedAt) continue

      await prisma.prediction.update({
        where: { id: p.id },
        data: { awaitingAiResolution: true, settledDriftAlertAt: now },
      })
      notifySettledDrift({ id: p.id, claimText: p.claimText, slug: p.slug }, pin, pool)
      summary.settledDriftAlerts++
    } catch (err) {
      summary.errors++
      log.warn({ predictionId: p.id, err }, 'settled-drift re-verification failed')
    }
  }
}

/**
 * A latched forecast belongs in Awaiting Resolution until a human resolves it, clears
 * the latch or dismisses it. `recordEstimate` used to re-derive the flag from the bare
 * number on every write, so a latch whose number moved inside the band dropped out of
 * the queue on the next requote — and the drift sweep above, having stamped its alert
 * once, never put it back. This restores the invariant for any row that lost it. A
 * single conditional UPDATE, so it is idempotent and quiet once the population is clean.
 */
async function requeueStrandedLatches(summary: RequoteSummary): Promise<void> {
  try {
    const { count } = await prisma.prediction.updateMany({
      where: { status: 'ACTIVE', settled: true, awaitingAiResolution: false, awaitingDismissedAt: null },
      data: { awaitingAiResolution: true },
    })
    summary.latchedRequeued = count
    if (count > 0) log.warn({ count }, 'latched forecasts were outside Awaiting Resolution — re-queued')
  } catch (err) {
    summary.errors++
    log.warn({ err }, 'stranded-latch requeue failed')
  }
}

/**
 * The mirror sweep (daatan#1498): the evidence asserts settlement, the latch is false.
 *
 * `reverifyDriftedSettled` above asks "is a latched forecast still worth believing".
 * This asks the opposite and structurally harder question — nothing else can, because
 * every other consumer of settlement selects on `Prediction.settled`, which is exactly
 * the field that is wrong here. So the state is invisible by construction: no settled
 * badge, still a glide candidate, absent from the drift sweep, and the published number
 * sits inside its own band so the #1489 check passes it too. One forecast spent 3.6 days
 * publishing 97 against a pool of 62 in precisely this state, and it took a manual
 * population-wide recompute to find it.
 *
 * It does NOT set the latch. Auto-latching is the obvious move and it is wrong twice
 * over: re-aggregating the pool of the forecast that motivated the issue returned
 * `settled: false`, so the assertion is usually the transient and latching would pin a
 * false positive behind a manual-only release; and where the latch was cleared on
 * purpose, re-latching would silently overrule the operator. Fresh evidence decides —
 * this only makes sure a human is looking, via the same Awaiting Resolution queue #1490
 * uses.
 */
async function alertUnlatchedPins(now: Date, summary: RequoteSummary): Promise<void> {
  // Narrowed by relation first (~24 rows population-wide) so the per-candidate currency
  // check runs over a handful, not over every ACTIVE forecast. Guarded for the same
  // reason as the sweep above.
  let candidates: { id: string; slug: string | null; claimText: string; unlatchedPinAlertAt: Date | null; awaitingDismissedAt: Date | null }[]
  try {
    candidates = await prisma.prediction.findMany({
      where: {
        status: 'ACTIVE',
        settled: false,
        contextSnapshots: {
          some: {
            kind: { not: 'clock' },
            insufficientData: false,
            // The second branch is a pin that was not published for weak backing
            // (retro#1198): its row is not `oracleSettled`, and a human should still look.
            OR: [{ oracleSettled: true }, { meta: { path: ['weakPin', 'probability'], gte: 0 } }],
          },
        },
      },
      select: { id: true, slug: true, claimText: true, unlatchedPinAlertAt: true, awaitingDismissedAt: true },
    })
  } catch (err) {
    summary.errors++
    log.warn({ err }, 'unlatched-pin sweep query failed — is the #1498 migration applied?')
    return
  }

  for (const p of candidates) {
    try {
      // Having asserted settlement at some point is not the anomaly — most of these
      // have published unsettled numbers since and simply moved on. The anomaly is the
      // assertion being the forecast's current position.
      const asserted = await latestEvidenceAssertsSettlement(p.id)
      if (asserted === null) {
        // Re-arm: the evidence stopped asserting it, so a recurrence pages again.
        if (p.unlatchedPinAlertAt !== null) {
          await prisma.prediction.update({ where: { id: p.id }, data: { unlatchedPinAlertAt: null } })
        }
        continue
      }
      if (p.unlatchedPinAlertAt !== null) continue // already firing, already queued
      if (p.awaitingDismissedAt) continue // human dismissed (daatan#1659)

      await prisma.prediction.update({
        where: { id: p.id },
        data: { awaitingAiResolution: true, unlatchedPinAlertAt: now },
      })
      notifyUnlatchedPin({ id: p.id, claimText: p.claimText, slug: p.slug }, asserted.probability, asserted.assertedAt)
      summary.unlatchedPinAlerts++
    } catch (err) {
      summary.errors++
      log.warn({ predictionId: p.id, err }, 'unlatched-pin alert failed')
    }
  }
}

export interface RunRequoteOptions {
  /** Lowercase archetype names allowed to glide this run (e.g. ['diffuse']). Empty = no-op. */
  archetypes: string[]
  now?: Date
  /** Compute and report, write nothing, send no alerts. */
  dryRun?: boolean
}

/**
 * Daily production driver (retro docs/TEMPORAL_MODEL_PLAN.md #4 Stage 0): the
 * component that makes P(t) actually move on a quiet day. Per candidate it makes one
 * compute-only Oracul pool recompute (no search, no LLM) and glides the result. The only
 * model calls are the bounded self-heal pass that classifies any ACTIVE forecast still
 * missing metadata.
 */
export async function runRequote(opts: RunRequoteOptions): Promise<RequoteSummary> {
  const deadlineMs = Date.now() + REQUOTE_BUDGET_MS
  const now = opts.now ?? new Date()
  const summary = emptySummary()

  if (opts.archetypes.length === 0) {
    // Both sweeps are population-wide and have nothing to do with archetypes, so an
    // empty allowlist disables the glide and nothing else.
    if (!opts.dryRun) {
      await alertPendingPastDeadline(now, summary)
      await reverifyDriftedSettled(now, summary)
      await alertUnlatchedPins(now, summary)
      await alertApproachingDeadline(now, summary)
      await requeueStrandedLatches(summary)
    }
    return summary
  }

  if (!opts.dryRun) {
    summary.selfHealed = await selfHeal(SELF_HEAL_BATCH_SIZE)
  }

  const allowed = opts.archetypes.map((a) => a.toUpperCase())
  const where: Prisma.PredictionWhereInput = {
    ...CANDIDATE_WHERE,
    claimArchetype: { in: allowed.filter((a) => a === 'DIFFUSE') as ClaimArchetype[] },
  }

  const candidates = await prisma.prediction.findMany({
    where,
    select: {
      id: true,
      slug: true,
      claimText: true,
      confidence: true,
      aiCiLow: true,
      aiCiHigh: true,
      claimDeadline: true,
      claimStart: true,
      claimDirection: true,
      claimArchetype: true,
      tauLeadDays: true,
      resolveByDatetime: true,
      createdAt: true,
      deadlinePassedAlertAt: true,
      teffProvisionalAlertAt: true,
      divergenceAlertAt: true,
      agedPinAlertAt: true,
    },
  })

  summary.examined = candidates.length

  // Each candidate costs one pool recompute, and the request behind this run has a fixed
  // time limit (nginx `proxy_read_timeout`, the workflow's curl). So a few run at a time, and
  // no new one starts once the budget is spent. The order is shuffled so that a run cut
  // short does not leave out the same forecasts every day.
  // Several failed recomputes in a row mean the Oracul is down or refusing calls, and the
  // live article pushes use the same endpoint. The run stops calling it and defers the rest.
  const queue = shuffled(candidates)
  let failedInARow = 0
  const worker = async (): Promise<void> => {
    for (let c = queue.shift(); c !== undefined; c = queue.shift()) {
      if (Date.now() >= deadlineMs || failedInARow >= REQUOTE_MAX_FAILED_IN_A_ROW) {
        summary.deferred++
        continue
      }
      const unavailableBefore = summary.skippedPoolUnavailable
      try {
        if (opts.dryRun) {
          // Preview only: run the math, skip every write/alert side effect.
          const quote = await quoteCandidate(c, now, summary)
          if (typeof quote === 'string') {
            countSkip(quote, summary)
            continue
          }
          const { result } = quote
          summary.deltas.push(Math.abs(result.p - (c.confidence ?? result.p)))
          summary.preview.push({ id: c.id, slug: c.slug, from: c.confidence, to: result.p, pool: quote.pool, c: result.c })
          if (result.cause === 'pin') summary.pinned++
          else if (result.cause === 'pin-provisional') summary.provisionalPins++
          else summary.glided++
        } else {
          await processCandidate(c, now, summary)
        }
      } catch (err) {
        summary.errors++
        log.warn({ predictionId: c.id, err }, 'requote candidate failed')
      }
      failedInARow = summary.skippedPoolUnavailable > unavailableBefore ? failedInARow + 1 : 0
    }
  }
  await Promise.all(Array.from({ length: REQUOTE_CONCURRENCY }, worker))

  if (!opts.dryRun) {
    await alertPendingPastDeadline(now, summary)
    await reverifyDriftedSettled(now, summary)
    await alertUnlatchedPins(now, summary)
    await alertApproachingDeadline(now, summary)
    await requeueStrandedLatches(summary)
  }

  const moved = summary.glided + summary.pinned + summary.provisionalPins
  log.info(
    {
      examined: summary.examined,
      glided: summary.glided,
      pinned: summary.pinned,
      provisionalPins: summary.provisionalPins,
      unchanged: summary.unchanged,
      skippedNoPool: summary.skippedNoPool,
      skippedPoolUnavailable: summary.skippedPoolUnavailable,
      skippedNoEvidenceAge: summary.skippedNoEvidenceAge,
      skippedPastHorizon: summary.skippedPastHorizon,
      skippedUnlatchedPin: summary.skippedUnlatchedPin,
      deferred: summary.deferred,
      selfHealed: summary.selfHealed,
      pendingDeadlineAlerts: summary.pendingDeadlineAlerts,
      headsUpAlerts: summary.headsUpAlerts,
      settledDriftAlerts: summary.settledDriftAlerts,
      unlatchedPinAlerts: summary.unlatchedPinAlerts,
      latchedRequeued: summary.latchedRequeued,
      errors: summary.errors,
      settlementConflicts: summary.settlementConflicts.length,
      agedPins: summary.agedPins.length,
      deltaP50: median(summary.deltas),
      deltaMax: summary.deltas.length ? Math.max(...summary.deltas) : 0,
    },
    'requote.done',
  )

  // `unlatchedPins` also arms the summary: a run that only skipped invariant
  // violations moved nothing, and staying silent about it is how daatan#1498 went
  // unnoticed from July to a manual sweep in August. The same goes for forecasts the
  // run could not price: their numbers stand, and a quiet day must not hide that.
  const notPriced = summary.skippedPoolUnavailable + summary.deferred + summary.errors
  const conflicts = summary.settlementConflicts.length
  const agedPins = summary.agedPins.length
  if (!opts.dryRun && (moved > 0 || summary.skippedUnlatchedPin > 0 || notPriced > 0 || conflicts > 0 || agedPins > 0)) {
    notifyRequoteSummary({
      glided: summary.glided,
      pinned: summary.pinned,
      maxDeltaPts: summary.deltas.length ? Math.max(...summary.deltas) : 0,
      divergences: summary.divergenceAlerts,
      unlatchedPins: summary.skippedUnlatchedPin,
      poolUnavailable: summary.skippedPoolUnavailable,
      deferred: summary.deferred,
      errors: summary.errors,
      settlementConflicts: summary.settlementConflicts,
      agedPins: summary.agedPins,
    })
    if (agedPins > 0) {
      await prisma.prediction.updateMany({
        where: { id: { in: summary.agedPins.map((p) => p.id) } },
        data: { agedPinAlertAt: now },
      })
    }
  }

  return summary
}

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
