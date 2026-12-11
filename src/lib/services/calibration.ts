import type { Prisma, PrismaClient } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'

const log = createLogger('calibration')

/**
 * Freeze one resolved binary's published probabilities as a calibration record
 * (daatan#1233).
 *
 * Why a stored row rather than a query: every number here is *overwritten* as
 * the forecast lives. The glide requotes daily, so "what did we say 7 days
 * before this resolved" is only answerable while the snapshot history still
 * exists and only by a lateral join nobody re-runs. The consequence was that
 * system calibration had been measured exactly once (2026-08-01: Brier 0.298
 * over 17 scorable pairs — worse than always answering 50%).
 *
 * What is deliberately NOT stored: Brier, log score, calibration bins. All of
 * them follow from `pFinal` + `outcome`, and a derived column that can disagree
 * with its inputs is the defect this codebase keeps finding elsewhere.
 */

const HORIZON_DAYS = { p7d: 7, p30d: 30 } as const

type SnapshotRow = {
  externalProbability: number | null
  /** What the page showed after this write (daatan#2525); absent or null on older rows. */
  publishedProbability?: number | null
  createdAt: Date
  kind: string
  origin: string | null
  oracleSnapshot: Prisma.JsonValue
}

/** The Oracul's interval and pin state, if this snapshot carried one.
 *
 * `oracleSnapshot.mean/ciLow/ciHigh` are probability PERCENT (0–100), not the
 * Oracul's raw [-1,1] stance — the conversion happens before storage. Reading
 * them as stance is a mistake this repo has made before. */
function oracleFields(snapshot: Prisma.JsonValue) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return {}
  const o = snapshot as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  return {
    ciLow: num(o.ciLow),
    ciHigh: num(o.ciHigh),
    settledAtFinal: typeof o.settled === 'boolean' ? o.settled : null,
  }
}

/**
 * The last snapshot at or before `at` that published a probability.
 *
 * Clock rows are INCLUDED on purpose. The glide's requote is what the page
 * actually displayed, and scoring the system means scoring what it said, not
 * what its last piece of evidence said. `pFinalKind`/`pFinalOrigin` are stored
 * precisely so a later fit can separate the two.
 *
 * Row selection is by `externalProbability` and unchanged by daatan#2525: only the value
 * read from the selected row changed (`shownProbability`). On a held write the selected
 * row is an evidence row, so `pFinalKind` says 'evidence' while `pFinal` is the glide value
 * that row left standing; the row's `publishCause` ('held') tells the two apart.
 */
/**
 * The number a snapshot row left on the page. `publishedProbability` where the row has it;
 * `externalProbability` on rows older than that column. The two differ on a held write
 * (daatan#2047): the row carries the raw pool value, the page kept the glide.
 */
function shownProbability(s: SnapshotRow | null): number | null {
  return s ? (s.publishedProbability ?? s.externalProbability) : null
}

function lastPublishedAtOrBefore<T extends SnapshotRow>(snapshots: T[], at: Date): T | null {
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const s = snapshots[i]
    if (s.createdAt <= at && s.externalProbability !== null) return s
  }
  return null
}

export interface CalibrationInputs {
  predictionId: string
  outcome: 'correct' | 'wrong'
  resolvedAt: Date
  snapshots: SnapshotRow[]
}

/** Pure: the record's shape, given a forecast's snapshot history. Exported for
 * tests and for the backfill, which builds the same row from history rather
 * than duplicating the selection rules. */
export function buildCalibrationRecord(input: CalibrationInputs) {
  const { snapshots, resolvedAt } = input
  const ordered = [...snapshots].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())

  const final = lastPublishedAtOrBefore(ordered, resolvedAt)
  const horizons = Object.fromEntries(
    Object.entries(HORIZON_DAYS).map(([key, days]) => {
      const at = new Date(resolvedAt.getTime() - days * 24 * 60 * 60 * 1000)
      return [key, lastPublishedAtOrBefore(ordered, at)]
    }),
  ) as Record<keyof typeof HORIZON_DAYS, SnapshotRow | null>

  return {
    predictionId: input.predictionId,
    outcome: input.outcome,
    resolvedAt,
    pFinal: shownProbability(final),
    pFinalAt: final?.createdAt ?? null,
    pFinalKind: final?.kind ?? null,
    pFinalOrigin: final?.origin ?? null,
    ...oracleFields(final?.oracleSnapshot ?? null),
    p7d: shownProbability(horizons.p7d),
    p7dAt: horizons.p7d?.createdAt ?? null,
    p30d: shownProbability(horizons.p30d),
    p30dAt: horizons.p30d?.createdAt ?? null,
    clockSnapshots: ordered.filter((s) => s.kind === 'clock').length,
    evidenceSnapshots: ordered.filter((s) => s.kind !== 'clock').length,
  }
}

/**
 * A forecast's snapshot history in the shape `buildCalibrationRecord` reads.
 *
 * `oracleSnapshot` holds the whole evidence pool and runs to megabytes a row, while the
 * record reads three scalars from the final row only. Selecting it on every row killed
 * the prod app on a forecast with a long history (daatan#2532): the load ran before the
 * resolve response, so the resolver saw a 502 for a resolution that had committed. So:
 * scalars for all rows, the JSON for the one row that needs it.
 */
export async function loadCalibrationSnapshots(
  predictionId: string,
  resolvedAt: Date,
  client: PrismaClient | typeof prisma = prisma,
): Promise<SnapshotRow[]> {
  const rows = await client.contextSnapshot.findMany({
    where: { predictionId, insufficientData: false },
    orderBy: { createdAt: 'asc' },
    select: { id: true, externalProbability: true, publishedProbability: true, createdAt: true, kind: true, origin: true },
  })
  const snapshots: (SnapshotRow & { id: string })[] = rows.map((r) => ({ ...r, oracleSnapshot: null }))
  const final = lastPublishedAtOrBefore(snapshots, resolvedAt)
  if (final) {
    const full = await client.contextSnapshot.findUnique({ where: { id: final.id }, select: { oracleSnapshot: true } })
    final.oracleSnapshot = full?.oracleSnapshot ?? null
  }
  return snapshots
}

/**
 * Write (or refresh) the calibration record for a resolved binary.
 *
 * Never throws: the caller runs this after the resolution transaction has
 * already committed, and a missing research row must not surface as a failed
 * resolution to the user. Failures are logged and swallowed; the backfill can
 * always reconstruct a gap from snapshot history.
 */
export async function recordCalibration(
  input: {
    predictionId: string
    outcome: 'correct' | 'wrong'
    resolvedAt: Date
    // daatan#1234 check #3: true when THIS resolution knowingly overrode a
    // contradicting settlement pin / extreme AI confidence (prediction-resolution.ts's
    // pinContradiction gate). Applied only on create, below — a later re-resolution
    // must not retroactively flip a dispute flag that already reflects history.
    disputed?: boolean
    disputeNote?: string
  },
  client: PrismaClient | typeof prisma = prisma,
): Promise<void> {
  try {
    const snapshots = await loadCalibrationSnapshots(input.predictionId, input.resolvedAt, client)
    const data = buildCalibrationRecord({ ...input, snapshots })
    await client.calibrationRecord.upsert({
      where: { predictionId: input.predictionId },
      create: { ...data, ...(input.disputed ? { disputed: true, disputeNote: input.disputeNote ?? null } : {}) },
      // Re-resolution (a corrected outcome) should update the record, not fail
      // on the unique key. `disputed`/`disputeNote` are left alone here — once
      // set at creation, only a future manual admin action should change them.
      update: data,
    })
    log.info(
      { predictionId: input.predictionId, outcome: input.outcome, pFinal: data.pFinal, kind: data.pFinalKind },
      'Calibration record written',
    )
  } catch (err) {
    log.error({ err, predictionId: input.predictionId }, 'Failed to write calibration record')
  }
}
