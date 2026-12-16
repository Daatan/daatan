import type { Snapshot } from '@/components/forecasts/ContextTimeline'

type OracleSnapshot = NonNullable<Snapshot['oracleSnapshot']>

/**
 * The part of a persisted `oracleSnapshot` that `/api/forecasts/[id]/context` returns
 * (daatan#1871, daatan#2152; documented in docs/API.md). The page itself gets less, see
 * `slimLatestSnapshot`.
 *
 * As persisted it carries every source's per-claim shadow layer (`claimsDetail`, `eventActors`,
 * `antecedentText`, model/prompt provenance, …) — on the Knesset Speaker forecast that was
 * 7 MB across 24 heavy timeline rows. Older snapshots drop `sources` entirely. Server-side readers (`settledAlertFacts`,
 * `forecast-sources`) query the DB directly and never see this projection.
 */
function slimOracleSnapshot(o: OracleSnapshot, keepSources: boolean): OracleSnapshot {
  return {
    mean: o.mean,
    std: o.std,
    ciLow: o.ciLow,
    ciHigh: o.ciHigh,
    articlesUsed: o.articlesUsed,
    ...(o.settled !== undefined ? { settled: o.settled } : {}),
    sources: keepSources
      ? (o.sources ?? []).map((s) => ({
          sourceId: s.sourceId,
          sourceName: s.sourceName,
          url: s.url,
          stance: s.stance,
          certainty: s.certainty,
          credibilityWeight: s.credibilityWeight,
          claims: s.claims,
          ...(s.settled !== undefined ? { settled: s.settled } : {}),
        }))
      : [],
  }
}

/**
 * Project the newest context snapshot down to what `ContextTimeline` / `ForecastDetailClient`
 * read before it crosses the server→client boundary, where every byte is written into the
 * page's HTML (daatan#2453). It feeds the gauge, the estimate card and the settled note. Of its
 * sources the client reads only those that reported the outcome as decided (`settlingSources`);
 * the full roster reaches the page separately, as `initialSourcesPanel`. The older snapshots are
 * not on the page: the reader loads them by opening "previous updates".
 *
 * A field missing here is missing only in the server-rendered page: an in-page refresh gets
 * the API's rows (`slimTimelineRows`), which carry more. So a component that starts reading
 * another field works after a refresh and not before it. Add the field here too.
 */
export function slimLatestSnapshot(snap: Snapshot): Snapshot {
  const o = snap.oracleSnapshot
  if (!o) return snap
  const settling = (o.sources ?? []).filter((s) => s.settled === true)
  return { ...snap, oracleSnapshot: slimOracleSnapshot({ ...o, sources: settling }, true) }
}

/**
 * The projection for raw `ContextSnapshot` rows (newest first) returned by
 * `GET`/`POST /api/forecasts/[id]/context` (daatan#2152). Scalar columns pass through
 * unchanged; `sourcesSummary` and `sourcesDelta` (per-source mirrors no client reads) are dropped.
 */
export function slimTimelineRows<T extends { oracleSnapshot: unknown; sourcesSummary?: unknown; sourcesDelta?: unknown }>(
  rows: T[],
): Array<Omit<T, 'oracleSnapshot' | 'sourcesSummary' | 'sourcesDelta'> & { oracleSnapshot: OracleSnapshot | null }> {
  return rows.map((row, i) => {
    const { oracleSnapshot, sourcesSummary: _sourcesSummary, sourcesDelta: _sourcesDelta, ...rest } = row
    return {
      ...rest,
      oracleSnapshot: oracleSnapshot ? slimOracleSnapshot(oracleSnapshot as OracleSnapshot, i === 0) : null,
    }
  })
}
