import { snapshotPoolRows, type SnapshotPoolRow } from '@/lib/services/oracle-snapshot'

/**
 * A settlement pin the pool did not back, so the ordinary pool estimate was published in its
 * place (retro#1198). Kept on the snapshot as `meta.weakPin`: the row's own `settled` is then
 * false, and this is the only record that the Oracul claimed the outcome.
 */
export interface WeakPin {
  /** The number the pin would have published, percent. */
  probability: number
  settling: number
  total: number
  outlets: number
}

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
export function poolRowOutlet(row: SnapshotPoolRow): string | null {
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
 * One predicate for every consumer — latch, band, crossing alert and, since retro#1198, the
 * number itself (`recomputeFromPool`) — because
 * they used to disagree (daatan#1525). The latch, which excludes a forecast from the
 * temporal clock's glide candidates, shows a settled badge and can only be undone by
 * a human, had NO bar at all, while the two lighter consumers both applied
 * MIN_SETTLING_SOURCES. 195 assertions carrying fewer than two settling votes were
 * written on prod (107 with zero) — every one of them free to latch while the alert
 * that would have reported it was suppressed as too weak.
 *
 * Fails closed on a pin that arrives without its snapshot: no pool, no backing.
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
