import { Prisma, type ContextSnapshot } from '@prisma/client'
import { prisma, type TransactionClient } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { notifyHighConfidence, notifySettled } from '@/lib/services/telegram'
import {
  glideMeta as buildGlideMeta,
  glideBand,
  isGlideCandidate,
  quotePoolWrite,
  type EvidenceGlideResult,
  type GlideMeta,
} from '@/lib/services/evidence-glide'
import { EVIDENCE_ANCHOR_PTS, snapshotPoolRows, type SnapshotPoolRow } from '@/lib/services/oracle-snapshot'
import { MAX_ARTICLE_DOTS, type ArticleDotRow } from '@/lib/article-dots'

const log = createLogger('context-service')

/** AI-estimate level (0–100) at or above which a crossing fires a Telegram alert. Chosen by
 *  hand (2026-07-02) after a forecast sat at 82 for two weeks past its outcome; not measured. */
const HIGH_CONFIDENCE_THRESHOLD = 80

/** Symmetric band outside which a forecast is added to the "Awaiting Resolution"
 *  tab (alongside deadline-passed PENDING ones) without touching `status` — an
 *  ACTIVE forecast stays ACTIVE, so staking stays open and the news-indexer keeps
 *  re-evaluating it. Level-based, not sticky: recomputed on every confidence
 *  write, so it clears the moment a later read lands back inside the band.
 *  10 and 90 were chosen by hand (2026-07-09), not measured. */
const AWAITING_AI_RESOLUTION_LOW = 10
const AWAITING_AI_RESOLUTION_HIGH = 90

/** Settling votes a settlement pin must carry in its snapshot pool before the
 *  band or the crossing alert treats it as real (daatan#1248). Mirrors the
 *  Oracul's own `settlement_min_sources`, re-checked on our side of the wire
 *  because a pin's confidence is a *constant* (~97), not a level: it clears any
 *  level band by construction, whether it stands on two syndicated echoes or on
 *  a certified outcome. Counted from the persisted pool rows, so a pin arriving
 *  without its snapshot fails closed for band/alert purposes (the sticky
 *  `Prediction.settled` latch is untouched — that lane is notification-only by
 *  design, see #1301). */
const MIN_SETTLING_SOURCES = 2

/** The other half of the bar (daatan#1525). A bare count is confounded with pool
 *  size: measured on prod, `settling = 2` covers both 2-of-2 (unanimous) and
 *  2-of-97 (2% agreement), and the count floor rises with the pool, so raising the
 *  integer mostly rejects SMALL pools — including the unanimous ones, which are the
 *  strongest evidence the pipeline produces. Requiring a share instead rejects
 *  2-of-97 and keeps 2-of-2; the count floor above is what stops a pure share test
 *  clearing on a 1-of-1 pool. Integer arithmetic on purpose — `settling * 4 >= total`
 *  is `settling / total >= 0.25` without the float. */
const MIN_SETTLING_SHARE_DENOM = 4

/** The large-pool branch of the bar (daatan#2121). The share above divides by the WHOLE
 *  pool, and on a long-running forecast that pool is mostly articles written before the
 *  event — so it became unreachable however many outlets reported the outcome (13 settling
 *  of 499 on the Netanyahu-first-tasked forecast, 9 outlets; bar = 125). Over the 30 days
 *  to 2026-11-08 it rejected pins on 6 forecasts and every one agreed with the outcome
 *  (4/4 later human-resolved the same way); all 6 reach this many distinct outlets at the
 *  first pin or within the hour. Distinct outlets, not rows, so syndicated echoes of one
 *  wire story — the concern #1248 raised — still count once. */
const MIN_SETTLING_OUTLETS = 4

/** Rows of the persisted Oracul pool that carried a settlement-grade vote. */
function settlingSourceCount(oracleSnapshot: unknown): number {
  return (snapshotPoolRows(oracleSnapshot) ?? []).filter((s) => s.settled === true).length
}

/** The outlet a persisted pool row came from: `outletName`, else `sourceName`. The one
 *  reading of a row's outlet for both the latch bar and the settled alert — they used to
 *  read different keys, and the alert's (`source`) is not a key the pool rows carry
 *  (`EnrichedOracleSource`), so it never fired on prod. */
function poolRowOutlet(row: SnapshotPoolRow): string | null {
  const name = row.outletName?.trim() ? row.outletName : row.sourceName
  return name?.trim() ? name.trim() : null
}

/** Distinct outlets among the settling rows. A row with no outlet/source identity is not
 *  counted — fails closed rather than letting anonymous rows each pose as an outlet. */
function settlingOutletCount(oracleSnapshot: unknown): number {
  const outlets = new Set<string>()
  for (const s of snapshotPoolRows(oracleSnapshot) ?? []) {
    if (s.settled !== true) continue
    const name = poolRowOutlet(s)
    if (name) outlets.add(name.toLowerCase())
  }
  return outlets.size
}

/** Pool rows behind an estimate, settling or not — the denominator of the share. */
function sourceCount(oracleSnapshot: unknown): number {
  return snapshotPoolRows(oracleSnapshot)?.length ?? 0
}

/**
 * Does this snapshot's pool actually back the Oracul's settlement claim?
 *
 * One predicate for all three consumers — latch, band and crossing alert — because
 * they used to disagree (daatan#1525). The latch, which excludes a forecast from the
 * temporal clock's glide candidates, shows a settled badge and can only be undone by
 * a human, had NO bar at all, while the two lighter consumers both applied
 * MIN_SETTLING_SOURCES. 195 assertions carrying fewer than two settling votes were
 * written on prod (107 with zero) — every one of them free to latch while the alert
 * that would have reported it was suppressed as too weak.
 *
 * Fails closed on a pin that arrives without its snapshot: no pool, no backing.
 * Exported for tests.
 */
export function settlementBacking(oracleSnapshot: unknown): { settling: number; total: number; outlets: number; backed: boolean } {
  const settling = settlingSourceCount(oracleSnapshot)
  const total = sourceCount(oracleSnapshot)
  const outlets = settlingOutletCount(oracleSnapshot)
  return {
    settling,
    total,
    outlets,
    backed:
      settling >= MIN_SETTLING_SOURCES &&
      (settling * MIN_SETTLING_SHARE_DENOM >= total || outlets >= MIN_SETTLING_OUTLETS),
  }
}

/**
 * A settlement pin and an organic estimate are different epistemic classes
 * sharing the `confidence` column (daatan#1248): 97 from thirty agreeing
 * weighted sources is a level; 97 from a pin is `settlement_stance`, a policy
 * constant. So a pin enters the Awaiting Resolution band as what it is — the
 * Oracul's claim that the question is decided, admitted only when the snapshot's
 * pool actually backs it (`settlementBacking`) — and never via the level check its
 * constant would trivially clear. Organic estimates keep the plain level band (the
 * #1185 false-negative fix relies on that shape).
 */
function isAwaitingAiResolution(confidence: number | null, pinned = false, backed = false): boolean {
  if (pinned) return backed
  return confidence !== null && (confidence >= AWAITING_AI_RESOLUTION_HIGH || confidence <= AWAITING_AI_RESOLUTION_LOW)
}

/** A human dismissal from Awaiting Resolution (daatan#1659) holds while the new
 *  estimate stays within this many points of the number the human dismissed. */
export const AWAITING_DISMISSAL_STICKY_PTS = 5

interface AwaitingDismissal {
  awaitingDismissedAt: Date | null
  awaitingDismissedConfidence: number | null
}

/**
 * Apply a standing human dismissal to a freshly computed `awaitingAiResolution`.
 * Returns the flag to write plus whether the dismissal survives this write. The
 * dismissal is forgotten as soon as the estimate moves more than
 * AWAITING_DISMISSAL_STICKY_PTS from what the human saw — in either direction —
 * because at that point they have not seen this number.
 *
 * `newlyLatched` forgets it too (daatan#2606): the human dismissed a forecast that was
 * not settled, and this write settles it, often without moving the number (dismissed at
 * 5, pinned at 3). Pass it only for the write that turns the latch on. Every later pin
 * rewrites `settledAt`, so a dismissal made on a latched forecast must survive those.
 */
export function applyAwaitingDismissal(
  computed: boolean,
  confidence: number,
  dismissal: AwaitingDismissal | null,
  newlyLatched = false,
): { awaitingAiResolution: boolean; keepDismissal: boolean } {
  if (!dismissal?.awaitingDismissedAt || dismissal.awaitingDismissedConfidence === null) {
    return { awaitingAiResolution: computed, keepDismissal: false }
  }
  const moved = Math.abs(confidence - dismissal.awaitingDismissedConfidence) > AWAITING_DISMISSAL_STICKY_PTS
  if (moved || newlyLatched) return { awaitingAiResolution: computed, keepDismissal: false }
  return { awaitingAiResolution: false, keepDismissal: true }
}

/** A latched pin is announced only at the extremes the Oracul's pin publishes
 *  (settlement_stance ≈ 97/3) — a latch whose published number sits elsewhere is
 *  not a resolution candidate worth a message (daatan#1845). */
const SETTLED_ALERT_HIGH = 95
const SETTLED_ALERT_LOW = 5

/** Distinct outlets, not rows: syndicated echoes of one wire story are one witness. */
const SETTLED_ALERT_MIN_OUTLETS = 2

export interface SettledAlertFacts {
  direction: 'YES' | 'NO'
  settling: number
  total: number
  outlets: string[]
  publishedFrom: Date | null
  publishedTo: Date | null
}

/**
 * What the settled alert reports, or null when it should not fire: the published
 * number is not at a pin extreme, or the settling rows come from fewer than
 * SETTLED_ALERT_MIN_OUTLETS distinct outlets. Pure over the persisted pool rows.
 */
export function settledAlertFacts(oracleSnapshot: unknown, probability: number): SettledAlertFacts | null {
  const direction = probability >= SETTLED_ALERT_HIGH ? 'YES' : probability <= SETTLED_ALERT_LOW ? 'NO' : null
  if (direction === null) return null
  const rows = snapshotPoolRows(oracleSnapshot)
  if (!rows) return null

  const outlets = new Map<string, string>()
  let settling = 0
  let from: Date | null = null
  let to: Date | null = null
  for (const s of rows) {
    if (s.settled !== true) continue
    settling++
    const name = poolRowOutlet(s)
    if (name) {
      const key = name.toLowerCase()
      if (!outlets.has(key)) outlets.set(key, name)
    }
    if (typeof s.publishedAt === 'string') {
      const d = new Date(s.publishedAt)
      if (!Number.isNaN(d.getTime())) {
        if (from === null || d < from) from = d
        if (to === null || d > to) to = d
      }
    }
  }
  if (outlets.size < SETTLED_ALERT_MIN_OUTLETS) return null
  return {
    direction,
    settling,
    total: rows.length,
    outlets: [...outlets.values()],
    publishedFrom: from,
    publishedTo: to,
  }
}

interface PreviousConfidence extends AwaitingDismissal {
  confidence: number | null
  claimText: string
  slug: string | null
  settled: boolean
}

/** The client, or the transaction a read must be part of. */
type Db = Pick<TransactionClient, 'prediction' | 'contextSnapshot'>

/** The time includes waiting for another write of the same forecast and storing its pool JSON. */
const ESTIMATE_TX = { maxWait: 10_000, timeout: 30_000 }

/** The prediction's published state before a write: number, latch, dismissal, alert fields. */
async function readPreviousConfidence(db: Db, predictionId: string): Promise<PreviousConfidence | null> {
  return db.prediction.findUnique({
    where: { id: predictionId },
    select: {
      confidence: true, claimText: true, slug: true, settled: true,
      awaitingDismissedAt: true, awaitingDismissedConfidence: true,
    },
  })
}

/**
 * Fire the high-confidence Telegram alert when the new AI estimate crosses
 * HIGH_CONFIDENCE_THRESHOLD from below (or from no estimate). Crossing-based on
 * purpose: a forecast hovering above the bar doesn't re-alert on every update;
 * it re-alerts only after dipping below and climbing back.
 */
function notifyIfCrossedHighConfidence(
  predictionId: string,
  prev: PreviousConfidence | null,
  newConfidence: number | null,
  settled = false,
  backed = false,
): void {
  if (prev === null || newConfidence === null) return
  if (newConfidence < HIGH_CONFIDENCE_THRESHOLD) return
  if (prev.confidence !== null && prev.confidence >= HIGH_CONFIDENCE_THRESHOLD) return
  // A pin's crossing is manufactured — settlement_stance is above the bar by
  // construction — so it alerts only when the pin is evidence-backed, under
  // the same bar the band applies (daatan#1248; the #388 false pin fired this
  // alert from two adjacent-fact votes).
  if (settled && !backed) {
    log.info({ predictionId }, 'high-confidence alert skipped: settlement pin below the settling-source bar')
    return
  }
  notifyHighConfidence(
    { id: predictionId, claimText: prev.claimText, slug: prev.slug },
    newConfidence,
    prev.confidence,
    false,
  )
}

/** Clock-driven requote snapshots are arithmetic, not events — excluded from the
 *  public timeline, from anchor selection, and from evidence-push dedup. */
const NOT_CLOCK: Prisma.ContextSnapshotWhereInput = { kind: { not: 'clock' } }

// ─── recordEstimate: the single estimate writer (retro docs/ORACLE_VARIABLES.md §6) ───

export type EstimateOrigin = 'creation' | 'analyze' | 'news-indexer' | 'backfill' | 'republish' | 'clock'

/** Per-origin behavior. Reproduces the pre-funnel writers exactly; the point is
 *  that the differences are now declared in one table instead of five functions. */
interface OriginPolicy {
  kind: 'evidence' | 'clock'
  /** Fire the high-confidence crossing alert on this origin's writes. */
  notifyOnCrossing: boolean
  /** May latch Prediction.settled (sticky). Clock/creation never carry settlement. */
  canSettle: boolean
  /** Owns the user-facing context: detailsText + contextUpdatedAt + translation
   *  invalidation. Only the user-triggered analyze path does. */
  touchesUserContext: boolean
}

const ORIGIN_POLICY: Record<EstimateOrigin, OriginPolicy> = {
  creation: { kind: 'evidence', notifyOnCrossing: false, canSettle: false, touchesUserContext: false },
  analyze: { kind: 'evidence', notifyOnCrossing: true, canSettle: true, touchesUserContext: true },
  'news-indexer': { kind: 'evidence', notifyOnCrossing: true, canSettle: true, touchesUserContext: false },
  backfill: { kind: 'evidence', notifyOnCrossing: true, canSettle: true, touchesUserContext: false },
  // The admin re-publish tool (daatan#1508). `canSettle: false` is load-bearing: an
  // operator tool must never pin a forecast — if the pool genuinely settles, the
  // ordinary push path will latch it. `kind: 'evidence'` so an apply publishes the pool
  // the way any evidence write does (glided by its evidence age on an open-ended forecast).
  republish: { kind: 'evidence', notifyOnCrossing: true, canSettle: false, touchesUserContext: false },
  clock: { kind: 'clock', notifyOnCrossing: false, canSettle: false, touchesUserContext: false },
}

export interface RecordEstimateInput {
  predictionId: string
  origin: EstimateOrigin
  /** AI probability 0–100, or null when this run produced no number (e.g. a
   *  timeout) — in which case the prediction's needle AND band are both left
   *  untouched (never one without the other). */
  probability: number | null
  ciLow?: number | null
  ciHigh?: number | null
  /** The run abstained: records the snapshot as an abstention. Whether the
   *  prediction's published needle + band are cleared or left standing is decided
   *  from `insufficientReason` — see `CLEARING_ABSTAIN_REASONS` (daatan#1473). */
  insufficientData?: boolean
  /** Why the run abstained (`all_articles_off_topic`, `no_usable_weight`,
   *  `oracle_abstain`, …). Drives the clear-vs-preserve decision above, and is
   *  persisted on the snapshot so the abstention stays diagnosable afterwards. */
  insufficientReason?: string | null
  /** How many pool rows the abstaining aggregate saw. Diagnostics only — persisted
   *  beside `insufficientReason`, read by nothing. */
  poolSize?: number | null
  /** Oracul settlement detection; honored only where the origin policy allows. */
  settled?: boolean
  summary?: string
  sources?: Prisma.InputJsonValue
  externalReasoning?: string | null
  oracleSnapshot?: Prisma.InputJsonValue | null
  /** Clock provenance JSON (origin='clock' only). */
  meta?: Prisma.InputJsonValue
  /** Pool-aggregate diagnostics (retro#458 Phase 2) when this estimate came from
   *  `resolvePooledEstimate`'s pool path — null/omitted on the single-run and
   *  pool-insufficient outcomes. Persisted alongside `abstainMeta`; read by
   *  nothing yet (daatan#1563). */
  evidenceMass?: number | null
  nEff?: number | null
  ageAdjustedMass?: number | null
  /** The pool's weighted mean evidence age in days (Oracul `mean_evidence_age_days`), which
   *  the published number of an open-ended forecast is glided by (daatan#2525). Pass it only
   *  when `probability` is a pool aggregate: null means the pool has no dated row, and
   *  omitting it means the number did not come from a pool aggregate and is published as is. */
  meanEvidenceAgeDays?: number | null
  /** Which engine produced this estimate ('v1' | 'v2') and the wire schema
   *  version it arrived on — retro's `Provenance.engine`/`Provenance.schema_version`
   *  (daatan#1617). Plumbing only: no caller passes 'v2' today (gated on
   *  M4/daatan#1558), so omitting these leaves the DB default ('v1') in force —
   *  see `ContextSnapshot.engine` in prisma/schema.prisma. */
  engine?: string | null
  schemaVersion?: string | null
  now?: Date
}

/** Oracul articles_used out of the snapshot payload, else null (LLM fallback, clock). */
function articlesUsedOf(oracleSnapshot: unknown): number | null {
  const n = (oracleSnapshot as { articlesUsed?: unknown } | null | undefined)?.articlesUsed
  return typeof n === 'number' ? n : null
}

/** Max parseable `publishedAt`/`publishedDate` across a JSON array of sources, else null.
 *  Defensive: this is externally-sourced, unvalidated Json (retro's pool rows, news-indexer's
 *  push payload) — a missing/malformed date on one row must not fail the whole extraction. */
function maxPublishedAt(values: unknown): Date | null {
  if (!Array.isArray(values)) return null
  let max: Date | null = null
  for (const v of values) {
    const raw = (v as { publishedAt?: unknown; publishedDate?: unknown } | null)?.publishedAt
      ?? (v as { publishedAt?: unknown; publishedDate?: unknown } | null)?.publishedDate
    if (typeof raw !== 'string') continue
    const d = new Date(raw)
    if (Number.isNaN(d.getTime())) continue
    if (max === null || d > max) max = d
  }
  return max
}

/**
 * F17 (daatan#1236): the newest evidence-publish time behind an estimate — prefers
 * the full weight-bearing pool (`oracleSnapshot.sources[].publishedAt`, EnrichedOracleSource
 * shape) over the narrower push payload (`sources[].publishedDate`), since the pool is what
 * the estimate actually averages. Null when neither yields a parseable date — callers fall
 * back to write time.
 */
function evidencePublishedAt(sources: unknown, oracleSnapshot: unknown): Date | null {
  const poolSources = (oracleSnapshot as { sources?: unknown } | null | undefined)?.sources
  return maxPublishedAt(poolSources) ?? maxPublishedAt(sources)
}

/**
 * Abstention reasons that CLEAR the published estimate instead of leaving it standing.
 *
 * An abstention says *this run* found no usable evidence. It is not a verdict on the
 * number already published: that number came out of a pool which only ever grows, so a
 * forecast holding a real estimate cannot honestly become "every article off-topic" a
 * moment later. Nulling `confidence`/`aiCiLow`/`aiCiHigh` on it destroys valid data —
 * daatan#1473, where one `analyze` run wiped a 115-article, settlement-verifier-approved
 * 97% and left the forecast showing no estimate at all for ~23 h, with no self-heal until
 * some later pool write happened to touch the row.
 *
 * The default is therefore PRESERVE: the abstention is recorded as a snapshot (which is
 * what the UI reads — `ContextSnapshot.insufficientData`, `ForecastDetailClient`), and the
 * prediction's needle + band are left exactly as any other run that produced no number
 * leaves them.
 *
 * This set is the declared exception: an abstention that IS a verdict on the prior
 * estimate — a pool-staleness abstention (retro#416's valve), where "the evidence behind
 * that number has decayed" means the number must go. No such reason exists today, hence
 * the empty set. The tempting alternative — clear whenever the pool looks thin — would
 * make that valve inert on exactly its target population (a large pool carrying a prior
 * confidence), which is why the discrimination is by reason and not by size. Unknown
 * reasons fall through to preserve on purpose: destroying a published number on a reason
 * we do not recognise is the wrong default.
 *
 * Exported so the policy test can pin both branches — adding a reason here must make it
 * clear, and the set must stay empty until a reason of that kind actually ships.
 */
export const CLEARING_ABSTAIN_REASONS = new Set<string>()

function abstentionClearsEstimate(reason: string | null | undefined): boolean {
  return reason != null && CLEARING_ABSTAIN_REASONS.has(reason)
}

/** The fields that decide whether, and toward what, a forecast's published number glides. */
async function readGlideTarget(db: Db, predictionId: string) {
  const row = await db.prediction.findUnique({
    where: { id: predictionId },
    select: {
      status: true,
      outcomeType: true,
      settled: true,
      claimArchetype: true,
      claimDirection: true,
      claimDeadline: true,
      claimStart: true,
      tauLeadDays: true,
      resolveByDatetime: true,
      confidence: true,
    },
  })
  return row !== null && isGlideCandidate(row) ? row : null
}

/** Why the published number is what it is after a write (`ContextSnapshot.publishCause`). */
export type PublishCause = 'evidence' | 'clock' | 'pin' | 'held'

/**
 * What the page shows after an estimate write, and why (daatan#2525 step 1).
 *
 * - The write published its number: that number. Cause is 'pin' for a backed settlement
 *   pin, 'clock' for the daily requote, 'evidence' otherwise.
 * - The write was held (its pool has no dated row to glide by, daatan#2525): the number
 *   already on the prediction row.
 * - The write produced no number (an abstention, a run with no probability): nothing new
 *   was published, so both fields are null and readers skip the row as they always did.
 */
function publishedAfterWrite(args: {
  wroteNumber: number | null
  held: boolean
  kind: string
  pin: boolean
  /** The number a held write leaves on the page. */
  standing: number | null
}): { probability: number | null; cause: PublishCause | null } {
  if (args.wroteNumber !== null) {
    return { probability: args.wroteNumber, cause: args.pin ? 'pin' : args.kind === 'clock' ? 'clock' : 'evidence' }
  }
  if (args.held) return { probability: args.standing, cause: args.standing === null ? null : 'held' }
  return { probability: null, cause: null }
}

/** What a write needs to know about the forecast. `loadEstimateState` reads it. */
export interface EstimateState {
  /** Null when the write carries no number, or the prediction is gone. */
  prev: PreviousConfidence | null
  /** The pool number of the last evidence write recorded as a material change. */
  lastEvidence: number | null
  /** Set only when this write's number would glide. */
  glideTarget: Awaited<ReturnType<typeof readGlideTarget>>
  /** The number a latched forecast is held at, read only when this write may be held. */
  heldPin: number | null
}

export interface EstimateDecision {
  prediction: Prisma.PredictionUpdateInput
  snapshot: Prisma.ContextSnapshotUncheckedCreateInput
  /** This write replaces the user-facing text, so its translations go. */
  rewritesUserText: boolean
  latchWrite: boolean
  alert:
    | { kind: 'settled'; probability: number; facts: SettledAlertFacts; sideChanged: boolean }
    | { kind: 'crossing'; probability: number | null; pinned: boolean; backed: boolean; sideChanged: boolean }
    | null
  /** Log lines that explain the decision. */
  notes: Array<{ fields: Record<string, unknown>; message: string }>
}

/** Does this run carry a number? An abstention may arrive with one, which is not published. */
function carriedNumber(input: RecordEstimateInput): number | null {
  return input.insufficientData ? null : input.probability
}

/**
 * What the write's own settlement claim is worth.
 *
 * `pinned`: settlement is honored only where the origin may carry it, so a clock or creation
 * write claiming `settled` cannot buy its way into the band or the alert. `backed`: the pool
 * carries the claim (daatan#1525). `latchWrite`: only a whole-pool aggregate may set the latch
 * (daatan#2558). When the aggregate is unavailable the caller falls back to its single run, a
 * handful of new articles whose own `settled` passes the share bar easily: two such runs of 15
 * and 13 articles latched a forecast whose pool of 2,260 never pinned. `meanEvidenceAgeDays` is
 * passed on the pool outcome only, which is how the glide tells the two apart too.
 */
function settlementClaim(input: RecordEstimateInput) {
  const pinned = ORIGIN_POLICY[input.origin].canSettle && input.settled === true
  const backing = pinned
    ? settlementBacking(input.oracleSnapshot)
    : { settling: 0, total: 0, outlets: 0, backed: false }
  return { pinned, backing, latchWrite: pinned && backing.backed && input.meanEvidenceAgeDays !== undefined }
}

/** `db` is the transaction that holds the forecast's row lock (`recordEstimate`). */
async function loadEstimateState(db: Db, input: RecordEstimateInput): Promise<EstimateState> {
  const { predictionId } = input
  const carriesNumber = carriedNumber(input) !== null
  const evidenceNumber = carriesNumber && ORIGIN_POLICY[input.origin].kind === 'evidence'
  const prev = carriesNumber ? await readPreviousConfidence(db, predictionId) : null
  const last = evidenceNumber ? await readLastEvidenceNumber(db, predictionId) : null
  // Not `!pinned`: an origin that may not latch (republish) can still carry a pool that
  // asserts settlement, and that number is a pin, not an estimate to decay.
  const mayGlide = evidenceNumber && input.meanEvidenceAgeDays !== undefined && input.settled !== true
  return {
    prev,
    lastEvidence: last,
    glideTarget: mayGlide ? await readGlideTarget(db, predictionId) : null,
    heldPin: prev?.settled === true && !settlementClaim(input).latchWrite ? await getHeldPinProbability(predictionId, db) : null,
  }
}

/**
 * Everything one AI-estimate write stores and announces, from the run and the forecast's
 * state. Pure: no database, no clock, no message, so any write can be replayed in a test.
 * `recordEstimate` below documents the invariants.
 */
export function decideEstimateWrite(input: RecordEstimateInput, state: EstimateState, now: Date): EstimateDecision {
  const policy = ORIGIN_POLICY[input.origin]
  const { prev, glideTarget, heldPin } = state
  const notes: EstimateDecision['notes'] = []
  const poolNumber = carriedNumber(input)

  // `materialChange` and `evidenceAt` are recorded for the estimate series only: did this
  // write move at least EVIDENCE_ANCHOR_PTS from the last such write, and when was the
  // evidence behind it published. Nothing is published from them since daatan#2525.
  const evidenceNumber = policy.kind === 'evidence' ? poolNumber : null
  const materialChange =
    evidenceNumber === null || state.lastEvidence === null || Math.abs(evidenceNumber - state.lastEvidence) >= EVIDENCE_ANCHOR_PTS
  const evidenceAt = evidenceNumber !== null ? evidencePublishedAt(input.sources, input.oracleSnapshot) : null

  const { pinned, backing, latchWrite } = settlementClaim(input)

  // daatan#2525: an open-ended forecast publishes its pool glided by the pool's own evidence
  // age (`glideFromEvidenceAge`), the same function the daily requote calls, so the two
  // writers cannot disagree and there is no anchor, hold window or threshold between them.
  // `externalProbability` on the snapshot stays the raw pool. A settlement pin is never
  // glided. `quotePoolWrite` states the two cases with no glide: a passed horizon with newer
  // evidence publishes the raw pool, and a pool with no dated row leaves the standing number.
  const { glide, held }: { glide: EvidenceGlideResult | null; held: boolean } =
    glideTarget !== null && poolNumber !== null
      ? quotePoolWrite(glideTarget, poolNumber, input.meanEvidenceAgeDays ?? null, now)
      : { glide: null, held: false }
  if (held) {
    notes.push({
      fields: { pool: input.probability, evidenceAgeDays: input.meanEvidenceAgeDays, standing: glideTarget?.confidence },
      message: 'evidence write held: the pool has no dated row to glide by, published estimate stands (daatan#2525)',
    })
  }
  const publishedProbability = glide !== null ? glide.p : input.probability
  const publishedBand =
    glide !== null && glideTarget !== null
      ? glideBand(
          { ciLow: input.ciLow ?? null, ciHigh: input.ciHigh ?? null },
          glide.c,
          glideTarget.claimDirection,
          glide.p,
        )
      : { aiCiLow: input.ciLow ?? null, aiCiHigh: input.ciHigh ?? null }
  if (pinned && !backing.backed) {
    // Visible from day one rather than inferred later: this is the rate at which the
    // Oracul claims settlement on a pool that does not carry it (daatan#1525).
    notes.push({ fields: backing, message: 'settlement pin rejected: pool does not back the claim, latch not written' })
  }
  if (pinned && backing.backed && !latchWrite) {
    notes.push({
      fields: backing,
      message: 'settlement latch not written: the estimate is a single-run fallback, not a pool aggregate (daatan#2558)',
    })
  }

  // A latched forecast keeps its pin (daatan#2558). The Oracul decides the pin again on
  // every recompute, so an unpinned pool used to take a latched forecast off 97 or 3 and
  // back: 8 times on 5 forecasts in 30 days, 6 of them on pins that matched the outcome.
  // Only another backed pin moves the number now (the newest one wins, either side), and
  // only `clearSettledLatch` releases it.
  const heldByLatch = poolNumber !== null && !latchWrite && prev?.settled === true
  const heldTarget = heldByLatch ? (heldPin ?? prev?.confidence ?? null) : null
  if (heldByLatch) {
    notes.push({
      fields: { pool: input.probability, pin: heldPin, standing: prev?.confidence ?? null },
      message: 'estimate write held: the forecast is latched and this write is not a backed pin (daatan#2558)',
    })
  }

  const estimateFields = decideEstimateFields()

  /** The published number, band and queue flag this write sets; `{}` leaves them alone. */
  function decideEstimateFields(): Prisma.PredictionUpdateInput {
    // An abstention leaves the published estimate alone unless its reason condemns it
    // (daatan#1473) — `{}` here is the same "this run produced no number" no-op the
    // null-number branch below takes, so needle, band and awaitingAiResolution
    // all stay consistent with each other rather than being half-cleared.
    if (input.insufficientData) {
      return abstentionClearsEstimate(input.insufficientReason)
        ? { confidence: null, aiCiLow: null, aiCiHigh: null, awaitingAiResolution: false }
        : {}
    }
    const number = heldByLatch ? heldTarget : publishedProbability
    if (number === null || held) return {}
    // A latched forecast stays a resolution candidate whatever its current number:
    // the latch is one-way, so only a resolution or a human clear/dismissal may take
    // it out of the queue. Re-deriving the flag from the bare level dropped it on the
    // next unpinned write — one latch sat outside the queue for three months that way.
    const latched = latchWrite || prev?.settled === true
    const computed = latched || isAwaitingAiResolution(number, pinned, backing.backed)
    // Only a write that would put the forecast INTO the queue can be overridden
    // by a standing dismissal.
    const dismissal = computed ? prev : null
    const applied = applyAwaitingDismissal(computed, number, dismissal, latchWrite && prev?.settled !== true)
    return {
      confidence: number,
      awaitingAiResolution: applied.awaitingAiResolution,
      // A held write keeps the standing band, unless it restores the pin on a forecast
      // that drifted before the hold existed: that band described the drifted number.
      ...(heldByLatch
        ? number === prev?.confidence
          ? {}
          : { aiCiLow: null, aiCiHigh: null }
        : publishedBand),
      ...(applied.keepDismissal || !dismissal?.awaitingDismissedAt
        ? {}
        : { awaitingDismissedAt: null, awaitingDismissedConfidence: null }),
    }
  }

  // Record what the page shows once this write commits, and why (daatan#2525). The
  // row's own `externalProbability` is the raw pool, which is not what is published on a
  // glided or held write: scoring that value scored a number no reader saw.
  const published = publishedAfterWrite({
    wroteNumber: !heldByLatch && typeof estimateFields.confidence === 'number' ? estimateFields.confidence : null,
    held: held || heldByLatch,
    standing: heldByLatch ? heldTarget : (prev?.confidence ?? null),
    kind: policy.kind,
    pin: latchWrite,
  })

  const rewritesUserText = policy.touchesUserContext && Boolean(input.summary)
  const prediction: Prisma.PredictionUpdateInput = {
    ...estimateFields,
    ...(latchWrite ? { settled: true, settledAt: now } : {}),
    ...(policy.touchesUserContext ? { contextUpdatedAt: now } : {}),
    // A run with nothing to say must not blank the last useful text (daatan#2243).
    ...(rewritesUserText ? { detailsText: input.summary } : {}),
  }

  // Abstention diagnostics (daatan#1473): every abstain path already produced a reason
  // and a pool size and then only LOGGED them, so "why did analyze abstain on a
  // 115-article pool?" could not be answered from the data at all. `meta` is otherwise
  // clock-only and read by nothing, so recording them here costs no migration.
  const abstainMeta = input.insufficientData
    ? { abstain: { reason: input.insufficientReason ?? null, poolSize: input.poolSize ?? null } }
    : undefined

  const poolMeta =
    input.evidenceMass != null || input.nEff != null || input.ageAdjustedMass != null
      ? { pool: { evidenceMass: input.evidenceMass ?? null, nEff: input.nEff ?? null, ageAdjustedMass: input.ageAdjustedMass ?? null } }
      : undefined

  // How the published number was derived from the pool, so any row can be recomputed.
  const glideMeta =
    (glide !== null || held) && input.probability !== null
      ? buildGlideMeta({
          glide,
          pool: input.probability,
          evidenceAgeDays: input.meanEvidenceAgeDays ?? null,
          direction: glideTarget?.claimDirection,
          now,
          // The timeline reads the band from here to show the page's estimate.
          band: publishedBand,
        })
      : undefined

  // What the pool said on a write the latch held, so the gap stays measurable.
  const latchHoldMeta = heldByLatch ? { latchHold: { pool: input.probability, pin: heldPin } } : undefined

  const computedMeta: Prisma.InputJsonValue | undefined =
    abstainMeta || poolMeta || glideMeta || latchHoldMeta
      ? ({ ...abstainMeta, ...poolMeta, ...glideMeta, ...latchHoldMeta } as Prisma.InputJsonValue)
      : undefined

  return {
    prediction,
    snapshot: {
      predictionId: input.predictionId,
      kind: policy.kind,
      origin: input.origin,
      summary: input.summary ?? '',
      sources: input.sources ?? [],
      externalProbability: input.probability,
      externalReasoning: input.externalReasoning ?? null,
      oracleSnapshot: input.oracleSnapshot ?? undefined,
      insufficientData: input.insufficientData ?? false,
      meta: input.meta ?? computedMeta ?? undefined,
      articlesUsed: articlesUsedOf(input.oracleSnapshot),
      materialChange,
      evidenceAt,
      publishedProbability: published.probability,
      publishCause: published.cause,
      // `?? undefined`, not `?? null`: an omitted `engine` must leave the column's
      // DB default ('v1') in force rather than overwriting it with an explicit NULL
      // (daatan#1617) — same convention `oracleSnapshot` above already uses.
      engine: input.engine ?? undefined,
      schemaVersion: input.schemaVersion ?? undefined,
    },
    rewritesUserText,
    latchWrite,
    alert: decideAlert(),
    notes,
  }

  function decideAlert(): EstimateDecision['alert'] {
    // A held write published nothing, so it has no crossing to announce.
    if (!policy.notifyOnCrossing || poolNumber === null || held || heldByLatch) return null
    // Edge-triggered settled alert (daatan#1845): the latch flipping false → true is
    // the event, so it fires whatever the previous number was — the 80-crossing alert
    // stays silent for a forecast already above 80 and for every NO pin.
    const newlyLatched = latchWrite && prev !== null && prev.settled !== true
    // A backed pin on the other side of a latched forecast replaces the held number, and
    // pages like a new latch: the Oracul now asserts the opposite outcome (daatan#2558).
    const sideChanged =
      latchWrite &&
      prev !== null &&
      prev.settled === true &&
      prev.confidence !== null &&
      prev.confidence >= 50 !== poolNumber >= 50
    const facts = newlyLatched || sideChanged ? settledAlertFacts(input.oracleSnapshot, poolNumber) : null
    return facts
      ? { kind: 'settled', probability: poolNumber, facts, sideChanged }
      : { kind: 'crossing', probability: publishedProbability, pinned, backed: backing.backed, sideChanged }
  }
}

/**
 * Persist one AI-estimate write — any origin — as a ContextSnapshot plus a
 * consistent Prediction update, in a single transaction.
 *
 * Locks the forecast's row, reads its state, lets `decideEstimateWrite` decide, writes, and
 * notifies after the commit. The lock comes before the read: without it a write that read the
 * forecast just before a pin committed published its own number over the pin and left the latch
 * set (daatan#2540). `FOR NO KEY UPDATE` is the lock the update takes anyway; it does not block
 * inserts that only reference the forecast (commitments, comments).
 *
 * Invariants (uniform across origins, unlike the five pre-funnel writers):
 * - the snapshot always carries `origin`, `articlesUsed`, and its probability;
 * - `confidence` and `aiCiLow/aiCiHigh` move atomically — both written (with
 *   `awaitingAiResolution` recomputed), both cleared on an abstention whose reason
 *   says the prior number is itself unsupportable, or both left alone (the ordinary
 *   abstention, and any run that produced no number);
 * - the settled latch and all notifications are decided per origin policy.
 */
export async function recordEstimate(input: RecordEstimateInput) {
  const { predictionId, origin } = input
  const { state, decision, snapshot, updated } = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM predictions WHERE id = ${predictionId} FOR NO KEY UPDATE`
    const state = await loadEstimateState(tx, input)
    const decision = decideEstimateWrite(input, state, input.now ?? new Date())
    const snapshot: ContextSnapshot = await tx.contextSnapshot.create({ data: decision.snapshot })
    const updated =
      Object.keys(decision.prediction).length > 0
        ? await tx.prediction.update({ where: { id: predictionId }, data: decision.prediction })
        : null
    if (decision.rewritesUserText) {
      // This write overwrites the English summary — cached he/ru/eo translations
      // are now stale; dropping them makes SSR fall back until re-translation.
      await tx.predictionTranslation.deleteMany({ where: { predictionId, fieldName: 'detailsText' } })
    }
    return { state, decision, snapshot, updated }
  }, ESTIMATE_TX)
  for (const { fields, message } of decision.notes) log.info({ predictionId, origin, ...fields }, message)

  // The latch and `confidence` ride the SAME update, in the same transaction as the
  // snapshot — so a settlement-asserting write that leaves `settled` false means the
  // two diverged inside one statement, which the source says cannot happen. It did:
  // 24 predictions hold 1,036 settlement-asserting snapshots with the latch unset,
  // and no log line from that era survived to say how (daatan#1498). The update
  // already returns the row it wrote, so checking it costs nothing and turns the next
  // occurrence into a dated, attributable record instead of archaeology.
  if (decision.latchWrite && updated?.settled !== true) {
    log.error(
      { predictionId, origin, probability: input.probability, snapshotId: snapshot.id },
      'settlement latch did not stick: asked for settled=true and the row came back false (daatan#1498)',
    )
  }

  const { alert } = decision
  if (alert?.sideChanged) {
    log.warn(
      { predictionId, origin, from: state.prev?.confidence, to: input.probability },
      'settlement pin changed side on a latched forecast (daatan#2558)',
    )
  }
  if (alert?.kind === 'settled' && state.prev) {
    notifySettled({ id: predictionId, claimText: state.prev.claimText, slug: state.prev.slug }, alert.probability, alert.facts)
  } else if (alert?.kind === 'crossing') {
    notifyIfCrossedHighConfidence(predictionId, state.prev, alert.probability, alert.pinned, alert.backed)
  }
  return snapshot
}

/**
 * The only way to clear the settled latch (see `recordEstimate` above — it
 * can only ever set `settled: true`, never false). A human override for a
 * false settlement (e.g. the 2026-07-08 F-35 incident, fixed by hand via a
 * prod DB UPDATE at the time). Re-admits the forecast to the temporal
 * clock's glide candidates (`CANDIDATE_WHERE: settled: false`) on its next
 * daily run; does not itself trigger a re-estimate.
 *
 * Also drops the forecast out of the "Awaiting Resolution" queue (daatan#1655):
 * `awaitingAiResolution` is otherwise only recomputed on the next estimate write, so
 * a human clear left the forecast sitting in `/?status=PENDING` — which is where the
 * admin found it in the first place. The temporal clock's settled-drift / unlatched-
 * pin alert stamps are nulled for the same reason (they re-arm on their own). The
 * next requote still re-flags it if the bare probability is ≥90% / ≤10% — by design.
 */
export async function clearSettledLatch(predictionId: string, clearedBy: string, now = new Date()): Promise<void> {
  const current = await prisma.prediction.findUnique({
    where: { id: predictionId },
    select: { confidence: true },
  })
  await prisma.prediction.update({
    where: { id: predictionId },
    // `settledAt` keeps its meaning — the last settled *write*, hence nulled here —
    // but the clear itself is now recorded (daatan#1498). Without these two columns a
    // cleared forecast is byte-identical to one that never latched, which is why
    // "did the latch fire and get cleared, or never fire?" could not be answered for
    // 24 predictions from the data alone.
    data: {
      settled: false,
      settledAt: null,
      settledClearedAt: now,
      settledClearedBy: clearedBy,
      awaitingAiResolution: false,
      settledDriftAlertAt: null,
      unlatchedPinAlertAt: null,
      // Sticky (daatan#1659): a clear that the next requote silently re-flags is no clear.
      // It holds against an unpinned write only; a pin that latches the forecast again puts
      // it back in the queue (daatan#2606), and a dismissal made there does hold.
      awaitingDismissedAt: now,
      awaitingDismissedConfidence: current?.confidence ?? null,
    },
  })
  log.info({ predictionId, clearedBy }, 'settled latch cleared')
}

/**
 * Human dismissal from the Awaiting Resolution queue (daatan#1659) — for a forecast
 * the AI is confident about but a human has looked at and decided is not resolvable
 * yet. Clears the flag and the clock's alert stamps now, and remembers the number
 * the human saw so `recordEstimate` keeps the forecast out of the queue until the
 * estimate actually moves (see `applyAwaitingDismissal`).
 */
export async function dismissAwaitingResolution(predictionId: string, dismissedBy: string, now = new Date()): Promise<void> {
  const current = await prisma.prediction.findUnique({
    where: { id: predictionId },
    select: { confidence: true },
  })
  await prisma.prediction.update({
    where: { id: predictionId },
    data: {
      awaitingAiResolution: false,
      settledDriftAlertAt: null,
      unlatchedPinAlertAt: null,
      awaitingDismissedAt: now,
      awaitingDismissedConfidence: current?.confidence ?? null,
    },
  })
  log.info({ predictionId, dismissedBy, confidence: current?.confidence ?? null }, 'awaiting-resolution dismissed')
}

/** Keep the heavy JSON (`sources[]` + `oracleSnapshot`) only for this many most-recent
 *  snapshots; older timeline rows are returned light. Bounds a payload that would
 *  otherwise grow with a forecast's entire update history. */
const CONTEXT_TIMELINE_HEAVY_LIMIT = 25

/** Every ContextSnapshot column except the JSON blobs (`sources`, `oracleSnapshot` and
 *  its per-source `sourcesSummary` / `sourcesDelta` mirrors). The two scalar mirrors are narrow, so they ride
 *  along. */
const LIGHT_SNAPSHOT_SELECT = {
  id: true,
  predictionId: true,
  summary: true,
  externalProbability: true,
  externalReasoning: true,
  insufficientData: true,
  kind: true,
  origin: true,
  meta: true,
  articlesUsed: true,
  materialChange: true,
  evidenceAt: true,
  engine: true,
  schemaVersion: true,
  createdAt: true,
  oracleSettled: true,
  oracleMean: true,
  publishedProbability: true,
  publishCause: true,
} satisfies Prisma.ContextSnapshotSelect

/**
 * The head's `oracle_snapshot`s by id: the newest row's whole, every other row's without
 * `sources` — the only rows whose pool a reader shows is the newest (`slimTimelineRows`). A row written since the last daily strip (daatan#2434) still carries
 * its full pool, ~10 MB on the busiest forecasts, so returning the head whole shipped
 * ~130 MB to the app per render (daatan#2453). Postgres still detoasts each blob to drop
 * the key, but no longer serializes or sends it.
 */
async function loadHeadOracleSnapshots(ids: string[]): Promise<Map<string, Prisma.JsonValue>> {
  const rows = await prisma.$queryRaw<{ id: string; oracle_snapshot: Prisma.JsonValue }[]>(Prisma.sql`
    SELECT id,
      CASE WHEN id = ${ids[0]} OR jsonb_typeof(oracle_snapshot) IS DISTINCT FROM 'object'
        THEN oracle_snapshot ELSE oracle_snapshot - 'sources' END AS oracle_snapshot
    FROM context_snapshots
    WHERE id = ANY(${ids})`)
  return new Map(rows.map((r) => [r.id, r.oracle_snapshot]))
}

/**
 * A forecast's non-clock snapshots newest-first: the `CONTEXT_TIMELINE_HEAVY_LIMIT` most
 * recent rows with `sources[]` and `oracleSnapshot` (the newest with its source pool, the
 * rest without: `loadHeadOracleSnapshots`), every older row without either blob. The
 * probability chart reads only `createdAt` + `externalProbability`, so its full history is
 * untouched — only a deep-scrolled timeline row loses its source chips. No row carries the
 * `sourcesSummary` / `sourcesDelta` mirrors: no reader of the timeline uses them.
 *
 * Several statements instead of one plus an in-memory strip: Postgres detoasts every blob
 * it returns, so the strip used to run after the whole history had already been read and
 * shipped. The tail query never names the JSON columns, so they are never read. The tail
 * is keyed on the head's last row (not `skip`), so a snapshot inserted between the
 * statements cannot duplicate or drop a row at the boundary.
 */
async function loadTimelineSnapshots(predictionId: string): Promise<ContextSnapshot[]> {
  const where = { predictionId, ...NOT_CLOCK }
  const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }]
  const head = await prisma.contextSnapshot.findMany({
    where,
    orderBy,
    take: CONTEXT_TIMELINE_HEAVY_LIMIT,
    select: { ...LIGHT_SNAPSHOT_SELECT, sources: true },
  })
  if (head.length === 0) return []
  const [oracleSnapshots, tail] = await Promise.all([
    loadHeadOracleSnapshots(head.map((snap) => snap.id)),
    head.length < CONTEXT_TIMELINE_HEAVY_LIMIT
      ? []
      : prisma.contextSnapshot.findMany({
          where,
          orderBy,
          cursor: { id: head[head.length - 1].id },
          skip: 1,
          select: LIGHT_SNAPSHOT_SELECT,
        }),
  ])
  return [
    ...head.map((snap): ContextSnapshot => ({
      ...snap,
      oracleSnapshot: oracleSnapshots.get(snap.id) ?? null,
      sourcesSummary: null,
      sourcesDelta: null,
    })),
    ...tail.map((snap): ContextSnapshot => ({ ...snap, sources: [], oracleSnapshot: null, sourcesSummary: null, sourcesDelta: null })),
  ]
}

/** Fetch prediction with context snapshots for the GET timeline endpoint. */
export async function getContextTimeline(idOrSlug: string) {
  const prediction = await prisma.prediction.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    select: { id: true, detailsText: true, contextUpdatedAt: true },
  })
  if (!prediction) return prediction
  return { ...prediction, contextSnapshots: await loadTimelineSnapshots(prediction.id) }
}

/**
 * What the forecast page carries of the timeline (daatan#2453): the newest update whole, and
 * the earlier ones that have a text, newest first. Automatic updates have none, and they are
 * nearly all of a busy forecast's thousands, so the rows without a text stay in the database.
 */
export async function getPageUpdates(predictionId: string) {
  const where = { predictionId, ...NOT_CLOCK }
  const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }]
  const [latest, withText] = await Promise.all([
    prisma.contextSnapshot.findFirst({
      where,
      orderBy,
      select: { ...LIGHT_SNAPSHOT_SELECT, sources: true, oracleSnapshot: true },
    }),
    prisma.contextSnapshot.findMany({
      where: { ...where, summary: { not: '' } },
      orderBy,
      take: CONTEXT_TIMELINE_HEAVY_LIMIT,
      select: { id: true, createdAt: true, summary: true, sources: true, origin: true },
    }),
  ])
  return { latest, earlier: withText.filter((row) => row.id !== latest?.id) }
}

/** Fetch prediction with newsAnchor for the POST context-update endpoint. */
export async function getForecastForContextUpdate(idOrSlug: string) {
  return prisma.prediction.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    include: { newsAnchor: true },
  })
}

/** Count how many times a user has triggered context updates in the last `windowMs` ms. */
export async function countUserContextUpdates(userId: string, since: Date) {
  return prisma.prediction.count({
    where: {
      authorId: userId,
      contextUpdatedAt: { gte: since },
    },
  })
}

export interface SaveContextUpdateInput {
  predictionId: string
  summary: string
  sources: Prisma.InputJsonValue
  externalProbability: number | null
  externalReasoning: string | null
  oracleSnapshot: Prisma.InputJsonValue | null
  confidence: number | null
  aiCiLow: number | null
  aiCiHigh: number | null
  /** The Oracul abstained — no evidence bears on the claim. Records the snapshot
   *  as an abstention; the prediction's last published number is LEFT STANDING unless
   *  `insufficientReason` condemns it (daatan#1473 — see `CLEARING_ABSTAIN_REASONS`).
   *  The gauge shows "Insufficient evidence" off the snapshot either way. */
  insufficientData?: boolean
  /** Why the run abstained — persisted, and the clear-vs-preserve switch above. */
  insufficientReason?: string | null
  /** Pool rows behind the abstaining aggregate; diagnostics only. */
  poolSize?: number | null
  /** Pool-aggregate diagnostics (retro#458 Phase 2); see `RecordEstimateInput`. */
  evidenceMass?: number | null
  nEff?: number | null
  ageAdjustedMass?: number | null
  /** See `RecordEstimateInput.meanEvidenceAgeDays`. */
  meanEvidenceAgeDays?: number | null
  /** Provenance passthrough (daatan#1617); see `RecordEstimateInput.engine`/`.schemaVersion`. */
  engine?: string | null
  schemaVersion?: string | null
  /** Oracul settlement detection: the outcome was reported as an accomplished fact. */
  settled?: boolean
  now: Date
}

/** Persist a user-triggered analyze run. Adapter over recordEstimate — the route's
 *  `confidence` always equals `externalProbability`, unified as `probability`. */
export async function saveContextUpdate(input: SaveContextUpdateInput) {
  return recordEstimate({
    predictionId: input.predictionId,
    origin: 'analyze',
    probability: input.externalProbability,
    ciLow: input.aiCiLow,
    ciHigh: input.aiCiHigh,
    insufficientData: input.insufficientData,
    insufficientReason: input.insufficientReason,
    poolSize: input.poolSize,
    evidenceMass: input.evidenceMass,
    nEff: input.nEff,
    ageAdjustedMass: input.ageAdjustedMass,
    meanEvidenceAgeDays: input.meanEvidenceAgeDays,
    engine: input.engine,
    schemaVersion: input.schemaVersion,
    settled: input.settled,
    summary: input.summary,
    sources: input.sources,
    externalReasoning: input.externalReasoning,
    oracleSnapshot: input.oracleSnapshot,
    now: input.now,
  })
}

/** The estimate on the prediction row after a write, 0-100. */
export interface PublishedEstimate {
  probability: number
  ciLow: number | null
  ciHigh: number | null
}

export interface SaveNewsIndexerMatchInput {
  predictionId: string
  /** The evidence set fed to the Oracul: [{ url, title, source, publishedDate }, ...]. */
  sources: Prisma.InputJsonValue
  /** Null on an abstention (`insufficientData`) — the whole pool was off-topic, so this run
   *  has no estimate to persist. The prediction's existing confidence/CI survive it
   *  (daatan#1473); only a condemning `insufficientReason` clears them. */
  externalProbability: number | null
  ciLow: number | null
  ciHigh: number | null
  oracleSnapshot: Prisma.InputJsonValue
  /** Oracul settlement detection: the outcome was reported as an accomplished fact. */
  settled?: boolean
  /** The pool aggregated but found no usable signal (off-topic). Records an abstention:
   *  snapshot flagged, no notification, excluded from glide/chart — and the prediction's
   *  published confidence/CI left alone (daatan#1473). */
  insufficientData?: boolean
  /** Why the pool abstained (`all_articles_off_topic`, `no_usable_weight`, …). */
  insufficientReason?: string | null
  /** Pool rows behind the abstaining aggregate; diagnostics only. */
  poolSize?: number | null
  /** Pool-aggregate diagnostics (retro#458 Phase 2); see `RecordEstimateInput`. */
  evidenceMass?: number | null
  nEff?: number | null
  ageAdjustedMass?: number | null
  /** See `RecordEstimateInput.meanEvidenceAgeDays`. */
  meanEvidenceAgeDays?: number | null
  /** Provenance passthrough (daatan#1617); see `RecordEstimateInput.engine`/`.schemaVersion`. */
  engine?: string | null
  schemaVersion?: string | null
}

/** externalReasoning marker identifying snapshots written by the news-indexer push path. */
const NEWS_INDEXER_REASONING = 'TruthMachine Oracle (news-indexer match)'

/**
 * Persist a news-indexer article match: creates a ContextSnapshot (no LLM summary)
 * and updates the prediction's probability fields.
 * Does NOT touch detailsText or contextUpdatedAt — preserves user-triggered context
 * and does not consume the 1-hour user cooldown.
 *
 * No dedup check here — the caller (news-indexer/context/route.ts) already
 * gates on `claimArticlesForExtraction` (evidence-pool.ts) before ever calling
 * the extractor, so this is only reached when at least one article in the
 * push is genuinely new or changed. That atomic, per-article claim replaced
 * this function's former findFirst-then-create dedup check, which compared
 * probability/oracleMean/source-URL-set against the latest snapshot — a
 * check-then-act race under news-indexer's at-least-once delivery (two
 * concurrent pushes could both pass it before either committed; confirmed in
 * prod as 7 near-simultaneous duplicate snapshots, 3 with conflicting stance).
 *
 * `stored` is always true; kept in the return shape so callers don't need a
 * second signature change on top of the dedup-removal. `contextSnapshotId` is
 * the created row's id — the manual number-rating feedback loop (daatan#1223)
 * references it as a frozen, point-in-time source for the numbers a Telegram
 * rating-prompt message showed. Its scalars are never rewritten; its `sources` is
 * removed once a newer snapshot carries the pool (daatan#2434), so the prompt keeps
 * the rated article's entry itself (`ArticleRatingPrompt.matchedSource`).
 */
export async function saveNewsIndexerMatch(
  input: SaveNewsIndexerMatchInput,
): Promise<{ stored: boolean; contextSnapshotId: string; published?: PublishedEstimate }> {
  const snapshot = await recordEstimate({
    predictionId: input.predictionId,
    origin: 'news-indexer',
    probability: input.externalProbability,
    ciLow: input.ciLow,
    ciHigh: input.ciHigh,
    settled: input.settled,
    insufficientData: input.insufficientData,
    insufficientReason: input.insufficientReason,
    poolSize: input.poolSize,
    evidenceMass: input.evidenceMass,
    nEff: input.nEff,
    ageAdjustedMass: input.ageAdjustedMass,
    meanEvidenceAgeDays: input.meanEvidenceAgeDays,
    engine: input.engine,
    schemaVersion: input.schemaVersion,
    sources: input.sources,
    externalReasoning: NEWS_INDEXER_REASONING,
    oracleSnapshot: input.oracleSnapshot,
  })
  // What the page shows now. On an open-ended forecast that is the glided pool, not the
  // pool value this push computed (daatan#2525), and a report of the push must quote it.
  const row = await prisma.prediction.findUnique({
    where: { id: input.predictionId },
    select: { confidence: true, aiCiLow: true, aiCiHigh: true },
  })
  return {
    stored: true,
    contextSnapshotId: snapshot.id,
    ...(row?.confidence != null
      ? { published: { probability: row.confidence, ciLow: row.aiCiLow ?? null, ciHigh: row.aiCiHigh ?? null } }
      : {}),
  }
}

/** Fetch the context snapshot timeline for a prediction (heavy tail stripped). */
export async function listContextSnapshots(predictionId: string) {
  return loadTimelineSnapshots(predictionId)
}

/**
 * The most recent context snapshot that carries an Oracul estimate, for a
 * forecast (= prediction). Used to surface the Oracul's analysed sources as
 * voters. Returns null when no analyze run has produced an oracleSnapshot.
 */
export async function getLatestOracleSnapshot(predictionId: string) {
  return prisma.contextSnapshot.findFirst({
    where: { predictionId, oracleSnapshot: { not: Prisma.DbNull }, ...NOT_CLOCK },
    // id breaks a createdAt tie the same way the daatan#2434 strip does, so two
    // near-simultaneous pushes can't hand back the twin whose `sources` was removed.
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { oracleSnapshot: true, createdAt: true },
  })
}

const lastMaterialEvidence = (predictionId: string) => ({
  where: {
    predictionId,
    externalProbability: { not: null },
    insufficientData: false,
    materialChange: true,
    ...NOT_CLOCK,
  } satisfies Prisma.ContextSnapshotWhereInput,
  orderBy: { createdAt: 'desc' as const },
})

/** `getLatestEvidenceEstimate`'s number alone: it runs under the row lock, so it must not load the pool JSON. */
async function readLastEvidenceNumber(db: Db, predictionId: string): Promise<number | null> {
  const snap = await db.contextSnapshot.findFirst({
    ...lastMaterialEvidence(predictionId),
    select: { externalProbability: true },
  })
  return snap?.externalProbability ?? null
}

/**
 * The most recent evidence-driven (non-clock) snapshot that carries a probability, wasn't an
 * abstention, and was MATERIAL (F17, daatan#1236). `recordEstimate` compares a new write with
 * it to set `materialChange`; other callers use it to ask whether a forecast has an estimate.
 * The glide does not read it (daatan#2525): it works from the pool's own evidence age.
 */
export interface EvidenceAnchor {
  externalProbability: number
  createdAt: Date
  evidenceAt: Date | null
  /** The band the pool published alongside `externalProbability`, percent 0-100, read from
   *  oracleSnapshot. Null on a legacy snapshot without these keys. */
  ciLow: number | null
  ciHigh: number | null
  /** Did the pool behind this snapshot assert settlement? */
  settled: boolean
}

export async function getLatestEvidenceEstimate(predictionId: string): Promise<EvidenceAnchor | null> {
  const snap = await prisma.contextSnapshot.findFirst({
    ...lastMaterialEvidence(predictionId),
    select: { externalProbability: true, createdAt: true, evidenceAt: true, oracleSnapshot: true },
  })
  if (snap === null) return null
  const oracle = snap.oracleSnapshot as { ciLow?: unknown; ciHigh?: unknown; settled?: unknown } | null
  return {
    externalProbability: snap.externalProbability as number,
    createdAt: snap.createdAt,
    evidenceAt: snap.evidenceAt,
    ciLow: typeof oracle?.ciLow === 'number' ? oracle.ciLow : null,
    ciHigh: typeof oracle?.ciHigh === 'number' ? oracle.ciHigh : null,
    settled: oracle?.settled === true,
  }
}

/**
 * The number a latched forecast is held at: what the newest latching write published.
 * Rows from before `publishCause` existed (2026-12-10) fall back to the newest snapshot
 * asserting settlement, which is the only record those latches have.
 */
export async function getHeldPinProbability(predictionId: string, db: Db = prisma): Promise<number | null> {
  const snap = await db.contextSnapshot.findFirst({
    where: { predictionId, publishCause: 'pin', publishedProbability: { not: null } },
    orderBy: { createdAt: 'desc' },
    select: { publishedProbability: true },
  })
  return snap?.publishedProbability ?? getSettlementPinProbability(predictionId, db)
}

/** What the newest evidence write's pool said, whatever was published from it. */
export async function getLatestPoolNumber(predictionId: string): Promise<number | null> {
  const snap = await prisma.contextSnapshot.findFirst({
    where: { predictionId, externalProbability: { not: null }, insufficientData: false, ...NOT_CLOCK },
    orderBy: { createdAt: 'desc' },
    select: { externalProbability: true },
  })
  return snap?.externalProbability ?? null
}

/**
 * The probability the settlement pin published: `externalProbability` of the most
 * recent non-clock snapshot asserting settlement.
 *
 * Neither field on the prediction row can stand in for it. `Prediction.confidence`
 * is the *current* number, which is the thing being compared against. `settledAt`
 * is not the pin's date either — `recordEstimate` re-stamps it on every settled
 * write, so it marks the last one (daatan#1498). The pin's value is only ever
 * recorded inside the snapshot that carried it.
 */
export async function getSettlementPinProbability(predictionId: string, db: Db = prisma): Promise<number | null> {
  const snap = await db.contextSnapshot.findFirst({
    where: {
      predictionId,
      externalProbability: { not: null },
      insufficientData: false,
      oracleSettled: true,
      ...NOT_CLOCK,
    },
    orderBy: { createdAt: 'desc' },
    select: { externalProbability: true },
  })
  return snap?.externalProbability ?? null
}

/**
 * Non-null when the forecast's CURRENT evidence position asserts settlement: the
 * newest non-clock, non-abstaining snapshot is itself the one carrying
 * `oracleSnapshot.settled`. Paired with `Prediction.settled === false` that is the
 * live half of daatan#1498 — the pipeline says "decided" while the row says
 * otherwise, so the forecast shows no settled badge, stays a glide candidate, and is
 * invisible to #1490's sweep, which selects on the latch.
 *
 * Deliberately "the newest snapshot happens to assert" rather than "the newest
 * assertion", which is what `getSettlementPinProbability` above answers. A forecast
 * that asserted settlement in July and has published unsettled numbers ever since is
 * not in an anomalous state — it moved on, and re-raising it would page for history.
 * Identity comparison rather than timestamps: two snapshots can share a `createdAt`.
 */
export async function latestEvidenceAssertsSettlement(
  predictionId: string,
): Promise<{ assertedAt: Date; probability: number | null } | null> {
  const [latest, pin] = await Promise.all([
    prisma.contextSnapshot.findFirst({
      where: { predictionId, insufficientData: false, ...NOT_CLOCK },
      orderBy: { createdAt: 'desc' },
      select: { id: true, createdAt: true, externalProbability: true },
    }),
    prisma.contextSnapshot.findFirst({
      where: {
        predictionId,
        insufficientData: false,
        oracleSettled: true,
        ...NOT_CLOCK,
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    }),
  ])
  if (latest === null || pin === null || latest.id !== pin.id) return null
  return { assertedAt: latest.createdAt, probability: latest.externalProbability }
}

/**
 * The full AI-probability series for the history chart: every snapshot that
 * carries an estimate, INCLUDING kind='clock' glide requotes. This is the one
 * reader that deliberately crosses the NOT_CLOCK line — the timeline hides
 * clock rows as events, but the chart must show the glide as movement
 * (retro docs/ORACLE_VARIABLES.md §4.2 / §6). Ascending, light columns only.
 */
export async function getProbabilityHistory(predictionId: string) {
  const rows = await prisma.contextSnapshot.findMany({
    where: { predictionId, externalProbability: { not: null }, insufficientData: false },
    orderBy: { createdAt: 'asc' },
    select: { id: true, createdAt: true, externalProbability: true, publishedProbability: true, kind: true },
  })
  // The chart draws what the page showed. On an open-ended forecast an evidence row's
  // `externalProbability` is the raw pool, which the write glided before publishing
  // (daatan#2525); rows from before `publishedProbability` existed fall back to it.
  return rows.map(({ publishedProbability, externalProbability, ...rest }) => ({
    ...rest,
    externalProbability: publishedProbability ?? externalProbability,
  }))
}

/**
 * Mark a forecast as Oracul-attempted when the Oracul produced no usable sources
 * (no articles / no estimate). Writes an empty oracleSnapshot marker so the backfill
 * stops re-selecting it (it now HAS a non-null oracleSnapshot) and the loop converges.
 * Touches nothing on the prediction — no estimate, no CI, no detailsText.
 */
export async function markOraculAttempted(predictionId: string, reason: string): Promise<void> {
  await recordEstimate({
    predictionId,
    origin: 'backfill',
    probability: null,
    externalReasoning: `TruthMachine Oracle (backfill: ${reason})`,
    oracleSnapshot: { sources: [], empty: true, reason },
  })
}

export interface SaveOracleSnapshotInput {
  predictionId: string
  /** The enriched Oracul source roster: EnrichedOracleSource[] under `{ sources }`. */
  oracleSnapshot: Prisma.InputJsonValue
  confidence: number | null
  aiCiLow: number | null
  aiCiHigh: number | null
  /** Oracul settlement detection: the outcome was reported as an accomplished fact. */
  settled?: boolean
  /** The pool aggregated but found no usable signal (off-topic) — records an abstention,
   *  leaving any published confidence/CI standing (daatan#1473). */
  insufficientData?: boolean
  /** Why the pool abstained (`all_articles_off_topic`, `no_usable_weight`, …). */
  insufficientReason?: string | null
  /** Pool rows behind the abstaining aggregate; diagnostics only. */
  poolSize?: number | null
  /** Pool-aggregate diagnostics (retro#458 Phase 2); see `RecordEstimateInput`. */
  evidenceMass?: number | null
  nEff?: number | null
  ageAdjustedMass?: number | null
  /** See `RecordEstimateInput.meanEvidenceAgeDays`. */
  meanEvidenceAgeDays?: number | null
  /** Provenance passthrough (daatan#1617); see `RecordEstimateInput.engine`/`.schemaVersion`. */
  engine?: string | null
  schemaVersion?: string | null
}

/**
 * Persist ONLY an Oracul snapshot (for the active-forecast backfill): creates a
 * ContextSnapshot carrying the oracleSnapshot and refreshes the probability fields,
 * WITHOUT touching detailsText/contextUpdatedAt or translations — so it never
 * clobbers a user-written context summary. Mirrors saveNewsIndexerMatch.
 */
export async function saveOracleSnapshotOnly(input: SaveOracleSnapshotInput): Promise<void> {
  await recordEstimate({
    predictionId: input.predictionId,
    origin: 'backfill',
    // Funnel fix (ORACLE_VARIABLES.md §4.3 asymmetry 4): the backfill estimate now
    // lands on the snapshot too, so the chart can see it.
    probability: input.confidence,
    ciLow: input.aiCiLow,
    ciHigh: input.aiCiHigh,
    settled: input.settled,
    insufficientData: input.insufficientData,
    insufficientReason: input.insufficientReason,
    poolSize: input.poolSize,
    evidenceMass: input.evidenceMass,
    nEff: input.nEff,
    ageAdjustedMass: input.ageAdjustedMass,
    meanEvidenceAgeDays: input.meanEvidenceAgeDays,
    engine: input.engine,
    schemaVersion: input.schemaVersion,
    externalReasoning: 'TruthMachine Oracle (active-forecast backfill)',
    oracleSnapshot: input.oracleSnapshot,
  })
}

export interface SaveClockSnapshotInput {
  predictionId: string
  probability: number
  aiCiLow: number | null
  aiCiHigh: number | null
  /** How the number was derived, built by `glideMeta` (evidence-glide.ts). */
  meta: { glide: GlideMeta }
}

/**
 * The requote cron's writer (retro docs/TEMPORAL_MODEL_PLAN.md #4 Stage 0):
 * a kind='clock' snapshot + confidence/CI update, in one transaction. Never
 * calls notifyIfCrossedHighConfidence — cause-aware alerts mean a pure clock
 * crossing must not fire the "consider resolving" alert built for
 * settlement-grade news; never touches detailsText/translations/settled.
 */
export async function saveClockSnapshot(input: SaveClockSnapshotInput): Promise<void> {
  await recordEstimate({
    predictionId: input.predictionId,
    origin: 'clock',
    probability: input.probability,
    ciLow: input.aiCiLow,
    ciHigh: input.aiCiHigh,
    meta: input.meta,
  })
}

/** One point of a forecast's estimate series (daatan#2162, Oracul 1.5 Phase 2 item 2.2). */
export interface EstimateSeriesPoint {
  id: string
  createdAt: Date
  /** The published probability, percent 0-100. Null on an abstention or a legacy row. */
  probability: number | null
  /** The Oracul pool mean, percent 0-100 (trigger-derived mirror of `oracleSnapshot.mean`). */
  oracleMean: number | null
  insufficientData: boolean
  materialChange: boolean
  origin: string | null
  engine: string | null
  schemaVersion: string | null
  articlesUsed: number | null
  evidenceAt: Date | null
}

/**
 * The forecast's estimate over time, for Phase 3's scripts (retro#678): EVIDENCE snapshots
 * only, oldest first. Selects scalars only and never touches the ~1 GB of TOAST behind
 * `oracleSnapshot`/`sources`/`sourcesSummary`/`sourcesDelta`; `oracleMean` is the mirror the
 * trigger keeps for exactly this. Filters `kind = 'evidence'` explicitly rather than NOT_CLOCK:
 * the schema reserves room for more kinds, and a series must not silently absorb them.
 * Served by `@@index([predictionId, createdAt])`.
 */
export async function getEvidenceEstimateSeries(predictionId: string): Promise<EstimateSeriesPoint[]> {
  const rows = await prisma.contextSnapshot.findMany({
    where: { predictionId, kind: 'evidence' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      createdAt: true,
      externalProbability: true,
      oracleMean: true,
      insufficientData: true,
      materialChange: true,
      origin: true,
      engine: true,
      schemaVersion: true,
      articlesUsed: true,
      evidenceAt: true,
    },
  })
  return rows.map(({ externalProbability, ...rest }) => ({ ...rest, probability: externalProbability }))
}

/** The visibility fields of a forecast by id or slug, for read endpoints that gate on them. */
export async function getForecastVisibility(idOrSlug: string) {
  return prisma.prediction.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    select: { id: true, isPublic: true, authorId: true, status: true },
  })
}

/**
 * The expanded chart's article dots (daatan#2300), read without re-reading every snapshot's pool:
 * flattening `oracleSnapshot.sources[]` across all snapshots cost 52.5 s and 1.2M rows on the
 * biggest prod forecast (1,631 snapshots, ~2 MB of TOAST each). Two cheap reads instead:
 *
 * - The readings (y, size, side, title, outlet) are the latest non-clock snapshot's pool — the
 *   one blob the sources panel reads too (`getLatestOracleSnapshot`).
 * - The first-seen time per URL is the `sources_delta` chain (daatan#2158): a URL's first
 *   appearance is an `upsert` of the snapshot that first lists it, so `min("createdAt")` over the
 *   upserts is exact. A row whose delta is missing or not based on its predecessor (the reader
 *   rule in migration 20261112000000) is read from its own `sources_summary` instead.
 *
 * The two meet in one GROUP BY rather than a join: the planner estimates one row per jsonb set
 * function, picked a nested loop and spent ~0.5 s re-scanning the aggregate. Only voting entries
 * (numeric stance) are kept, then the `limit` most certain; `poolSize` is the count before the
 * cap. Rows come back in pool order. A non-array `sources` reads as an empty pool rather than
 * failing the query. See `buildArticleDots`.
 */
export async function getArticleDotRows(predictionId: string, limit = MAX_ARTICLE_DOTS): Promise<ArticleDotRow[]> {
  return prisma.$queryRaw<ArticleDotRow[]>(Prisma.sql`
    WITH latest AS MATERIALIZED (
      SELECT cs."createdAt", cs.oracle_snapshot -> 'sources' AS sources
      FROM context_snapshots cs
      WHERE cs.id = (
        SELECT l.id FROM context_snapshots l
        WHERE l."predictionId" = ${predictionId} AND l.kind <> 'clock' AND l.oracle_snapshot IS NOT NULL
        ORDER BY l."createdAt" DESC, l.id DESC
        LIMIT 1)
    ),
    cur AS (
      SELECT src.elem ->> 'url' AS url, src.ord, src.elem
      FROM latest l
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(l.sources) = 'array' THEN l.sources ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS src(elem, ord)
      WHERE jsonb_typeof(src.elem) = 'object'
        AND jsonb_typeof(src.elem -> 'url') = 'string'
        AND jsonb_typeof(src.elem -> 'stance') = 'number'
    ),
    chain AS (
      SELECT cs.id, cs."createdAt",
             cs.sources_delta IS NOT NULL
               AND (cs.sources_delta ->> 'base') IS NOT DISTINCT FROM lag(cs.id) OVER (ORDER BY cs."createdAt", cs.id) AS delta_ok
      FROM context_snapshots cs
      WHERE cs."predictionId" = ${predictionId} AND cs.kind = 'evidence' AND cs.oracle_snapshot IS NOT NULL
    ),
    history AS (
      SELECT r.elem ->> 'url' AS url, c."createdAt" AS seen_at
      FROM chain c
      JOIN context_snapshots cs ON cs.id = c.id
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN c.delta_ok AND jsonb_typeof(cs.sources_delta -> 'upsert') = 'array' THEN cs.sources_delta -> 'upsert'
             WHEN jsonb_typeof(cs.sources_summary) = 'array' THEN cs.sources_summary
             ELSE '[]'::jsonb END
      ) AS r(elem)
      WHERE jsonb_typeof(r.elem -> 'url') = 'string'
    ),
    merged AS (
      SELECT u.url,
             min(u.seen_at) AS first_seen,
             max(u.ord) AS ord,
             (array_agg(u.elem ORDER BY u.ord DESC) FILTER (WHERE u.ord IS NOT NULL))[1] AS elem
      FROM (
        SELECT h.url, NULL::bigint AS ord, NULL::jsonb AS elem, h.seen_at FROM history h
        UNION ALL
        SELECT c.url, c.ord, c.elem, NULL FROM cur c
      ) u
      GROUP BY u.url
      HAVING count(u.ord) > 0
    ),
    ranked AS (
      SELECT m.url, m.first_seen, m.ord, m.elem, count(*) OVER () AS pool_size
      FROM merged m
      ORDER BY CASE WHEN jsonb_typeof(m.elem -> 'certainty') = 'number' THEN (m.elem ->> 'certainty')::float8 END DESC NULLS LAST,
               m.ord
      LIMIT ${limit}::int
    )
    SELECT (SELECT l."createdAt" FROM latest l) AS "readAt",
           r.first_seen AS "firstSeenAt",
           r.url AS "url",
           (r.elem ->> 'stance')::float8 AS "stance",
           CASE WHEN jsonb_typeof(r.elem -> 'certainty') = 'number' THEN (r.elem ->> 'certainty')::float8 END AS "certainty",
           r.elem ->> 'title' AS "title",
           r.elem ->> 'sourceName' AS "sourceName",
           r.elem ->> 'outletName' AS "outletName",
           r.elem ->> 'evidenceClass' AS "evidenceClass",
           CASE WHEN jsonb_typeof(r.elem -> 'settled') = 'boolean' THEN (r.elem ->> 'settled')::boolean END AS "settled",
           r.pool_size::int AS "poolSize"
    FROM ranked r
    ORDER BY r.ord
  `)
}
