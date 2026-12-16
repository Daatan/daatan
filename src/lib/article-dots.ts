import { canonicalKey } from '@/lib/utils/canonical-url'
import { sourcePagePath } from '@/lib/utils/source-page'
import { getSide, stanceProbYes, type Side } from '@/lib/source-vote'

/**
 * The expanded "Probability over time" chart's article dots (daatan#2300): every article in the
 * Oracul's current pool for a forecast, one dot each, over the Oracul's own line.
 *
 * There is no table for this. Each evidence snapshot re-lists the whole pool in
 * `ContextSnapshot.oracleSnapshot.sources`, at ~1 KB per article — re-reading every snapshot's
 * pool costs ~50 s and 1.2M rows on the biggest prod forecast. So the DB query reads two cheap
 * things instead (`getArticleDotRows` in `src/lib/services/context.ts`): the latest snapshot's
 * pool for the readings, and the trigger-maintained `sources_delta` chain for when each URL first
 * appeared. The page payload strips `sources[]` from every snapshot but the latest
 * (`slim-context-snapshots.ts`), so the expanded view asks for this compact series on open.
 */

/**
 * Most dots one response carries: a safety limit, not a design one — the chart should show every
 * article. The biggest prod pool held 2,943 (2026-12-16) and grows by about 70 a day. Past the
 * limit the query keeps the most certain ones — the biggest dots — and the view says so.
 */
export const MAX_ARTICLE_DOTS = 10_000

/** One `sources[]` entry of the latest snapshot's pool, with its first-seen time. */
export type ArticleDotRow = {
  /** The latest non-clock snapshot's `createdAt` — the reading y, size and side come from. */
  readAt: Date | string
  /**
   * The first evidence snapshot whose pool lists this exact URL (the `sources_delta` chain);
   * null when the chain can't place it, and the row then counts as first seen at `readAt`.
   */
  firstSeenAt: Date | string | null
  url: string | null
  /** [-1, 1]; null when the gatekeeper rejected the article (it casts no vote). */
  stance: number | null
  /** [0, 1] — the vote's weight in the pool. */
  certainty: number | null
  title: string | null
  /** The Oracul's display name for the outlet (a raw string, not an identity). */
  sourceName: string | null
  /** Resolved news-indexer outlet identity, when the capture-time lookup found one. */
  outletName: string | null
  /** The Oracul's evidence class for the article (`reported_fact`, `reporting`, …); absent on old rows. */
  evidenceClass?: string | null
  /** True when the article votes for settlement (it reports the event itself as decided). */
  settled?: boolean | null
  /**
   * How many voting articles the pool holds before the `MAX_ARTICLE_DOTS` cap — the same on
   * every row.
   */
  poolSize: number
}

/** One dot: one canonical article. */
export type ArticleDot = {
  url: string
  title: string | null
  /** Display label for the outlet (`sourceName`), else null — the client falls back to the host. */
  outlet: string | null
  /** `/sources/[name]` for the outlet (#2298); null when there is neither a name nor a host. */
  outletPath: string | null
  /** ISO time of the first snapshot whose pool lists the article — the dot's x. */
  firstSeenAt: string
  /** (1 + stance) / 2 of the current reading, 0–1 — the dot's y, the same number as its badge. */
  probYes: number
  /** Certainty of the current reading, 0–1 — the dot's size; null when the Oracul gave none. */
  certainty: number | null
  side: Side
  /** What kind of evidence the article is — the dot's colour in the chart's default mode (#2526). */
  kind: DotKind
  /** The article votes for settlement — drawn with a ring. */
  settling: boolean
}

/**
 * The chart's evidence kinds, in legend order. The Oracul's five evidence classes fold into
 * four a reader can tell apart: the two "cited" classes (someone else's stated share or
 * probability) are one kind. `other` is a row with no class — extracted before the field existed.
 */
export const DOT_KINDS = ['fact', 'reporting', 'opinion', 'cited', 'other'] as const
export type DotKind = (typeof DOT_KINDS)[number]

export function dotKind(evidenceClass: string | null | undefined): DotKind {
  switch (evidenceClass) {
    case 'reported_fact':
      return 'fact'
    case 'reporting':
      return 'reporting'
    case 'opinion':
      return 'opinion'
    case 'cited_share':
    case 'cited_probability':
      return 'cited'
    default:
      return 'other'
  }
}

const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v)

/**
 * One dot per canonical article (`canonicalKey`, so a `www.`/tracking-param variant of a URL in
 * the same pool is the same article).
 *
 * - x is when the Oracul first read the article: the earliest `firstSeenAt` of the group
 *   (`readAt` for a row the delta chain couldn't place).
 * - y and size are the current reading. The Oracul re-reads the pool on every push and a stance
 *   can move between readings; the dot shows where the article stands now, at the time it
 *   arrived (the issue's call — a dot per reading would draw the same article several times).
 * - An article with no stance is skipped: the gatekeeper rejected it, so it casts no vote — the
 *   sources panel hides the same rows.
 *
 * Rows come in pool order; a later entry of the same article wins, display fields take the last
 * non-null value. Output is oldest first.
 */
export function buildArticleDots(rows: ArticleDotRow[]): ArticleDot[] {
  type Acc = {
    firstSeen: number
    latest: ArticleDotRow
    url: string
    title: string | null
    sourceName: string | null
    outletName: string | null
  }

  const byKey = new Map<string, Acc>()
  for (const row of rows) {
    if (typeof row.url !== 'string' || row.url.trim() === '') continue
    const readAt = new Date(row.readAt).getTime()
    if (!Number.isFinite(readAt)) continue
    const seen = row.firstSeenAt == null ? NaN : new Date(row.firstSeenAt).getTime()
    const t = Number.isFinite(seen) ? seen : readAt
    const url = row.url
    const key = canonicalKey(url)
    const acc = byKey.get(key)
    if (!acc) {
      byKey.set(key, {
        firstSeen: t,
        latest: row,
        url,
        title: row.title,
        sourceName: row.sourceName,
        outletName: row.outletName,
      })
      continue
    }
    acc.firstSeen = Math.min(acc.firstSeen, t)
    acc.latest = row
    acc.url = url
    acc.title = row.title ?? acc.title
    acc.sourceName = row.sourceName ?? acc.sourceName
    acc.outletName = row.outletName ?? acc.outletName
  }

  const dots: ArticleDot[] = []
  for (const acc of byKey.values()) {
    const stance = acc.latest.stance
    if (!finite(stance)) continue
    const certainty = finite(acc.latest.certainty) ? Math.min(1, Math.max(0, acc.latest.certainty)) : null
    dots.push({
      url: acc.url,
      title: acc.title,
      outlet: acc.sourceName,
      outletPath: sourcePagePath(acc.outletName, acc.url),
      firstSeenAt: new Date(acc.firstSeen).toISOString(),
      probYes: stanceProbYes(stance),
      certainty,
      side: getSide(stance),
      kind: dotKind(acc.latest.evidenceClass),
      settling: acc.latest.settled === true,
    })
  }
  return dots.sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt))
}
