import type { ContributingSource } from '@/lib/services/forecast-sources'
import { getSide, stanceProbYes, type Side } from '@/lib/source-vote'
import { canonicalKey } from '@/lib/utils/canonical-url'
import { articleHost, sourcePagePath, telegramChannel } from '@/lib/utils/source-page'

/** One article as the sources panel (`ContributingSources`) reads it. */
export type PanelSource = Omit<ContributingSource, 'similarity' | 'claim' | 'oracleProbability' | 'outcome'>

/**
 * The voter roster without the four fields the panel never reads, and without the articles it
 * never shows, the ones the Oracul gate-rejected (no stance).
 */
export function toPanelSources(sources: ContributingSource[]): PanelSource[] {
  return sources
    .filter((s) => s.stance != null)
    .map(({ similarity: _similarity, claim: _claim, oracleProbability: _oracleProbability, outcome: _outcome, ...shown }) => shown)
}

/**
 * Articles an outlet card carries in the page; "Show all" fetches the rest (daatan#2453). The
 * biggest forecast had 2,943 articles from 81 outlets, 374 from one, and most of its 4.2 MB of HTML was
 * rows inside collapsed cards.
 */
export const ARTICLES_PER_OUTLET = 10

/** The card prefers articles this close to the forecast's newest one. */
const RECENT_MS = 30 * 24 * 60 * 60 * 1000

/** One outlet's card. Every number is over all of the outlet's articles, not the ones carried. */
export type PanelOutlet = {
  /** The grouping key and the `outlet` the "Show all" request asks for: the host without www, or
   *  `t.me/<channel>` for a Telegram channel (daatan#2581). */
  domain: string
  name: string
  /** The outlet's /sources/[name] page: its resolved news-indexer outlet name when an article
   *  in the group carries one, else the lead article's host (#2298). The Oracul's own
   *  web-search finds never resolve a name, and they still have a page under their domain. A
   *  Telegram channel goes by its name instead: the page for `t.me` is nobody's. */
  href: string | null
  /** Side and P(YES) of the lead: the single most decisive article, not an outlet-wide average. */
  side: Side
  pct: number | null
  /** Min/max of every article's P(YES) — the spread the lead's pct doesn't show. A group can
   *  span both sides, since grouping is by outlet only. */
  range: { min: number; max: number }
  total: number
  /** Some article of the outlet reported the outcome as already decided (#1250). */
  settled: boolean
  /** At most `ARTICLES_PER_OUTLET`, most decisive first; the first one is the lead. */
  articles: PanelSource[]
}

/** What the page sends to the sources panel: numbers over the whole roster, rows for a part of it. */
export type SourcesPanel = {
  total: number
  /** Mean P(YES) over all articles, 0–100. Article-granular: it describes the coverage, not the outlets. */
  leanPct: number
  /** Outlets with the most articles first. */
  outlets: PanelOutlet[]
}

/** An article's P(YES) in percent: the vote the Oracul pool casts for it (#2139). */
export function articlePct(s: PanelSource): number {
  return Math.round(stanceProbYes(s.stance) * 100)
}

/**
 * The grouping key for an outlet. Every Telegram channel has the host `t.me`, so a channel is
 * keyed by its handle too: one card for all of them put 13 authors under one name (daatan#2581).
 */
function outletDomain(s: PanelSource): string {
  const channel = telegramChannel(s.url)
  if (channel) return `t.me/${channel}`
  return articleHost(s.url) ?? ((s.source ?? '').toLowerCase() || 'unknown')
}

/**
 * How much this article's stance actually moves the needle: |stance| × certainty.
 * Used to pick an outlet's lead article — certainty alone isn't a safe proxy for
 * relevance, since the Oracul can be highly certain about an off-topic article's
 * stance on ITS OWN subject while being less certain, but far more decisive, about
 * the one article that's actually on-topic. Magnitude × certainty favours the
 * article that actually says something about the claim.
 */
function signalStrength(s: PanelSource): number {
  return Math.abs(s.stance ?? 0) * (s.certainty ?? 0.5)
}

const publishedMs = (s: PanelSource): number => Date.parse(s.publishedAt ?? '') || 0

/** The roster's articles by outlet, in roster order; one per canonical URL. */
function byOutlet(sources: PanelSource[]): Map<string, PanelSource[]> {
  const seen = new Set<string>()
  const groups = new Map<string, PanelSource[]>()
  for (const s of sources) {
    if (!s.url || s.stance == null) continue
    const key = canonicalKey(s.url)
    if (seen.has(key)) continue
    seen.add(key)
    const domain = outletDomain(s)
    const group = groups.get(domain)
    if (group) group.push(s)
    else groups.set(domain, [s])
  }
  return groups
}

const strongestFirst = (articles: PanelSource[]): PanelSource[] =>
  [...articles].sort((a, b) => signalStrength(b) - signalStrength(a))

/**
 * The card's articles, out of the outlet's sorted ones: the most decisive recent ones, then older ones if those are too few. The
 * lead always stays, since the card's badge is its vote, and so does one settling article when the
 * outlet has any, since the card is flagged for it.
 */
function cardArticles(articles: PanelSource[], recentFrom: number): PanelSource[] {
  if (articles.length <= ARTICLES_PER_OUTLET) return articles
  const ranked = [...articles].sort(
    (a, b) =>
      Number(publishedMs(b) >= recentFrom) - Number(publishedMs(a) >= recentFrom) ||
      signalStrength(b) - signalStrength(a) ||
      publishedMs(b) - publishedMs(a),
  )
  const pinned = [articles[0], ...ranked.filter((s) => s.settled === true).slice(0, 1)]
  const kept = new Set([...new Set([...pinned, ...ranked])].slice(0, ARTICLES_PER_OUTLET))
  return articles.filter((s) => kept.has(s))
}

/** The sources panel as the page sends it; null when no article has a vote. */
export function buildSourcesPanel(sources: PanelSource[]): SourcesPanel | null {
  const groups = byOutlet(sources)
  const all = [...groups.values()].flat()
  if (all.length === 0) return null

  // A wrong date in the future must not make every real article look old.
  const newest = all.reduce((max, s) => Math.max(max, publishedMs(s)), 0)
  const recentFrom = Math.min(newest, Date.now()) - RECENT_MS

  const outlets = [...groups.entries()].map(([domain, articles]): PanelOutlet => {
    const sorted = strongestFirst(articles)
    const lead = sorted[0]
    const side = getSide(lead.stance)
    const pcts = articles.map(articlePct)
    const source = articles.find((a) => a.source)?.source
    const outletName = articles.find((a) => a.outletName)?.outletName
    return {
      domain,
      name: source || domain,
      href: telegramChannel(lead.url)
        ? sourcePagePath(outletName || source)
        : sourcePagePath(outletName, lead.url),
      side,
      pct: side !== 'neutral' ? articlePct(lead) : null,
      range: { min: Math.min(...pcts), max: Math.max(...pcts) },
      total: articles.length,
      settled: articles.some((a) => a.settled === true),
      articles: cardArticles(sorted, recentFrom),
    }
  })
  outlets.sort((a, b) => b.total - a.total || (b.pct ?? 0) - (a.pct ?? 0))

  const meanYes = all.reduce((sum, s) => sum + stanceProbYes(s.stance), 0) / all.length
  return { total: all.length, leanPct: Math.round(meanYes * 100), outlets }
}

/** Every article of one outlet, in the card's order — what "Show all" asks for. */
export function outletArticles(sources: PanelSource[], domain: string): PanelSource[] {
  return strongestFirst(byOutlet(sources).get(domain) ?? [])
}
