import { z } from 'zod'
import { getPoolArticlesForResearch } from '@/lib/services/evidence-pool'
import { oracleSearch, type SearchResult } from '@/lib/services/oracleSearch'
import type { OracleCallSource } from '@/lib/services/oracleClient'
import { searchArticlesMultilingual } from '@/lib/utils/multilingualSearch'
import { llmService } from '@/lib/llm'
import { getPromptTemplate, fillPrompt } from '@/lib/llm/bedrock-prompts'
import { queryGenerationSchema, researchSchema } from '@/lib/llm/schemas'
import { forStage } from '@/lib/llm/stageModels'

// Resolution research runs after the fact: confirmation coverage (hands-ons,
// day-after reports) often lands just past the deadline, so search a few days
// beyond it (daatan#1467).
const SEARCH_GRACE_MS = 3 * 24 * 60 * 60_000
const PRIMARY_RESULTS_CAP = 10
// Reserved slots for the pre-creation (born-true) leg: with a flat
// append-then-cap the deadline legs filled the cap and at most one
// pre-creation snippet survived (daatan#1515) — the assistant never saw the
// evidence the #1511 leg was built to find.
const PRE_CREATION_RESULTS_CAP = 5
const TOTAL_RESULTS_CAP = 20
// The verdict's model and timeout (75 s) are its registry entry: registry.ts.

// A fallback leg may have no native schema mode, so a verdict can arrive without a field.
const verdictSchema = z.object({
  outcome: z.enum(['correct', 'wrong', 'void', 'unresolvable']),
  correctOptionId: z.string().nullish().transform((id) => id ?? undefined),
  reasoning: z.string(),
  evidenceLinks: z.array(z.string()).catch([]),
  premature: z.boolean().nullish().transform((p) => p ?? undefined),
  conditions: z
    .array(z.object({
      condition: z.string(),
      status: z.enum(['met', 'failed', 'unconfirmed']),
      evidence: z.string().nullish().transform((e) => e ?? undefined),
    }))
    .catch([]),
})
const POOL_CONTEXT_LIMIT = 12

export type VerdictCondition = { condition: string; status: 'met' | 'failed' | 'unconfirmed'; evidence?: string }

/**
 * daatan#2180: a BINARY `correct` needs every condition the rules require to be met. On the
 * Texas conjunction the model admitted it had no House seat count and still returned `correct`
 * from "blue tsunami" coverage. The guard stops such a verdict from reaching the form as a
 * `correct` prefill and from raising a bornTrueCheck alert. Multiple-choice is exempt: listing the
 * losing options as failed is normal there.
 */
export function guardVerdict<T extends { outcome: ResolutionResearchResult['outcome']; conditions?: VerdictCondition[]; unconfirmedConditions?: boolean }>(
  findings: T,
  outcomeType: string,
): T {
  if (outcomeType !== 'BINARY' || findings.outcome !== 'correct') return findings
  if (!findings.conditions?.some((c) => c.status !== 'met')) return findings
  return { ...findings, outcome: 'unresolvable', unconfirmedConditions: true }
}

export interface ResearchPoolRow {
  url: string
  title: string | null
  source: string | null
  publishedDate: string | null
  stance: number | null
  settled: boolean | null
  settlementEventDate: string | null
  evidenceClass: string | null
  claimsDetail?: unknown
}

/**
 * The claim that drives a pool row's stance: a settled claim first, else the one with the
 * largest |stance|. One article often holds a decisive claim next to a weak one (daatan#2180:
 * "Democrats hold 14 Texas US House seats, short of a majority" sat beside a +0.2 aside).
 */
export function drivingClaim(claimsDetail: unknown): string | null {
  if (!Array.isArray(claimsDetail)) return null
  let best: { text: string; settled: boolean; abs: number } | null = null
  for (const c of claimsDetail) {
    if (!c || typeof c !== 'object') continue
    const { claim, stance, settled } = c as { claim?: unknown; stance?: unknown; settled?: unknown }
    if (typeof claim !== 'string' || !claim.trim()) continue
    const cand = {
      text: claim.trim(),
      settled: settled === true || settled === 'true',
      abs: Math.abs(typeof stance === 'number' ? stance : Number(stance) || 0),
    }
    if (!best || (cand.settled && !best.settled) || (cand.settled === best.settled && cand.abs > best.abs)) best = cand
  }
  return best ? best.text.slice(0, 240) : null
}

export function formatPoolContext(rows: ResearchPoolRow[]): string {
  if (rows.length === 0) return ''
  return `Curated evidence pool (${rows.length} articles extracted for this exact claim — settlement assertions first, then the most recently added; stance is in [-1, 1], +1 = supports the claim; "claim" is what the extractor read in that article):\n`
    + rows.map((r) => {
      const claim = drivingClaim(r.claimsDetail)
      return `- ${r.publishedDate ?? 'undated'} | ${r.source ?? 'unknown source'} | "${r.title ?? r.url}" | stance ${r.stance}`
        + (r.evidenceClass ? ` | ${r.evidenceClass}` : '')
        + (r.settled ? ` | SETTLEMENT ASSERTED${r.settlementEventDate ? ` on ${r.settlementEventDate}` : ''}` : '')
        + ` | ${r.url}`
        + (claim ? `\n  claim: ${claim}` : '')
    }).join('\n')
}

/**
 * Strip common English stopwords and future-tense helpers from a claim to get
 * a tighter keyword query. E.g. "The Israeli Shekel will strengthen against the
 * US Dollar by the end of February 24, 2026" → "Israeli Shekel strengthen US
 * Dollar February 2026"
 */
export function extractKeyTerms(claimText: string, resolveByDatetime: Date): string {
  const stopwords = new Set([
    'the', 'a', 'an', 'will', 'would', 'should', 'could', 'may', 'might',
    'by', 'against', 'of', 'end', 'to', 'in', 'on', 'at', 'and', 'or',
    'be', 'is', 'are', 'was', 'were', 'that', 'this', 'it', 'its',
    'have', 'has', 'had', 'do', 'does', 'did', 'not', 'for', 'with',
    'from', 'up', 'about', 'into', 'than', 'then', 'so', 'if', 'as',
  ])
  const year = resolveByDatetime.getFullYear()
  const terms = claimText
    // Letters of any script: \w is ASCII only and cut "Erdoğmuş" to "Erdo".
    .replace(/[^\p{L}\p{M}\p{N}_\s]/gu, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !stopwords.has(w.toLowerCase()))
    .join(' ')
  // Append year only if not already present in the terms
  return terms.includes(String(year)) ? terms : `${terms} ${year}`
}

export function dedup(items: SearchResult[]): SearchResult[] {
  const seen = new Set<string>()
  return items.filter(r => {
    if (seen.has(r.url)) return false
    seen.add(r.url)
    return true
  })
}

/**
 * Compose the final research result list from the three search legs, reserving
 * slots per leg so no leg starves another (daatan#1515): a flat
 * append-then-cap let the deadline-window legs fill the whole cap, leaving the
 * born-true pre-creation leg (daatan#1511) at most one surviving snippet.
 *
 * Priority order: primary, then pre-creation (capped at `caps.preCreation`),
 * then deadline-targeted filling the remainder up to `caps.total`. The primary
 * leg already covers the deadline window, so when the total cap bites it bites
 * the leg with the most redundancy. Pre-creation results duplicating a primary
 * URL don't consume a reserved slot.
 */
export function composeResearchResults(
  primary: SearchResult[],
  preCreation: SearchResult[],
  deadlineTargeted: SearchResult[],
  caps: { preCreation: number; total: number },
): SearchResult[] {
  const primaryUrls = new Set(primary.map(r => r.url))
  const reservedPre = dedup(preCreation)
    .filter(r => !primaryUrls.has(r.url))
    .slice(0, caps.preCreation)
  return dedup([...primary, ...reservedPre, ...deadlineTargeted]).slice(0, caps.total)
}

/**
 * Plain-language deadline status for the verdict prompt (daatan#2076). Computed
 * here rather than asking the model to compare two ISO dates, which it does
 * unreliably.
 */
export function deadlineStatus(deadline: Date, now: Date): string {
  const ms = deadline.getTime() - now.getTime()
  if (ms <= 0) return 'PASSED — the claim window is closed.'
  const days = Math.ceil(ms / 86_400_000)
  return `NOT YET PASSED — ${days === 1 ? '1 day remains' : `${days} days remain`} until the deadline.`
}

/** Minimal shape `runResolutionResearch` needs — matches `getForecastForResearch`'s return. */
export interface ResolutionResearchPrediction {
  id: string
  claimText: string
  outcomeType: string
  resolutionRules: string | null
  publishedAt: Date | null
  createdAt: Date
  resolveByDatetime: Date
  options: { id: string; text: string }[]
}

export interface ResolutionResearchResult {
  outcome: 'correct' | 'wrong' | 'void' | 'unresolvable'
  correctOptionId?: string
  reasoning: string
  evidenceLinks: string[]
  /** daatan#2620: the evidenceLinks that are articles this run really retrieved, not recalled by the model. */
  retrievedLinks: string[]
  /** daatan#2076: deadline not passed and the claim is neither confirmed nor impossible yet. */
  premature?: boolean
  /** daatan#2180: each condition the rules require, with its status as the model judged it. */
  conditions?: VerdictCondition[]
  /** daatan#2180: the model said `correct` with a condition not met; `guardVerdict` downgraded it. */
  unconfirmedConditions?: boolean
  /** daatan#2180: the pool context had settlement assertions on both sides, so the form doesn't prefill. */
  settlementConflict?: boolean
  /** #2096: the verdict came from this fallback leg, not the stage's own model. */
  fallbackProvider?: string
  timings: { searchMs: number; llmMs: number; totalMs: number }
}

/**
 * Run the AI resolution-research leg for a forecast: search news for the
 * claim window PLUS a leg strictly before the claim's creation date (the
 * born-true detector, daatan#1511/#1515), then ask an LLM to judge the
 * outcome. Originally only reachable from a resolver's manual "AI Research"
 * button (`[id]/research/route.ts`); reused as-is at creation time to catch
 * claims that were already true/false the moment they were created
 * (daatan#1747, retro#776 — the Chess.com 500k-users incident).
 *
 * `meta.source` tags the search-provider call logs so creation-time and
 * resolver-triggered runs are distinguishable in cost/usage tracking.
 */
export async function runResolutionResearch(
  prediction: ResolutionResearchPrediction,
  meta: { userId: string; source?: OracleCallSource },
): Promise<ResolutionResearchResult> {
  const source = meta.source ?? 'research'
  const routeStart = Date.now()
  const forecastStart = prediction.publishedAt || prediction.createdAt
  const forecastEnd = prediction.resolveByDatetime
  const now = new Date()
  const graceEnd = new Date(forecastEnd.getTime() + SEARCH_GRACE_MS)
  const searchDateTo = graceEnd < now ? graceEnd : now
  const forecastStartStr = forecastStart.toISOString().split('T')[0]
  const forecastEndStr = forecastEnd.toISOString().split('T')[0]

  // Build a simplified query by stripping stopwords so we get tighter matches
  // even when the raw claim text uses future-tense phrasing that news won't use.
  const simplifiedQuery = extractKeyTerms(prediction.claimText, forecastEnd)

  const searchStart = Date.now()

  // The two legs below are independent — query generation needs only the claim
  // text and the forecast dates, not the raw-claim results — so they run
  // concurrently (daatan#1856). They used to run back to back: a slow first leg
  // (24.7 s on brave, 2026-10-13) delayed query generation and the targeted
  // searches behind it. Composition is unchanged.

  // 1. Try oracle first (shares provider fallback chain + quota with oracle forecasts).
  //    If oracle returns ≥ 3 results, skip the 3-way local parallel search.
  //    No dateFrom: the claim window has no lower bound unless the claim text
  //    states one — flooring searches at the creation date hid a resolving event
  //    that happened six days before the claim existed (daatan#1511, Brent $100).
  const rawClaimLeg = async (): Promise<SearchResult[]> => {
    const oracleResults = await oracleSearch(prediction.claimText, 12, {
      dateTo: searchDateTo,
    }, { source, userId: meta.userId, predictionId: prediction.id })

    let found: SearchResult[]
    if (oracleResults && oracleResults.length >= 3) {
      found = oracleResults
    } else {
      // Fallback: three parallel local searches
      //    a) Deadline-capped with raw claim text
      //    b) Broad (no date) with raw claim text — catches older or wider coverage
      //    c) Deadline-capped with simplified key-term query — targets the actual topic
      const researchMeta = { source, userId: meta.userId }
      const [dated, broad, simplified] = await Promise.all([
        searchArticlesMultilingual(prediction.claimText, 6, { dateTo: searchDateTo }, researchMeta)
          .catch(() => [] as SearchResult[]),
        searchArticlesMultilingual(prediction.claimText, 4, undefined, researchMeta)
          .catch(() => [] as SearchResult[]),
        searchArticlesMultilingual(simplifiedQuery, 6, { dateTo: searchDateTo }, researchMeta)
          .catch(() => [] as SearchResult[]),
      ])
      found = dedup([...simplified, ...dated, ...broad])
    }
    return found.slice(0, PRIMARY_RESULTS_CAP)
  }

  // 2. Always run LLM-generated targeted queries on top of the raw-claim
  //    searches. Raw-claim searches tend to surface generic roundups whose
  //    snippets omit the specific entity, and an LLM judging from those can
  //    mistake absence of mention for absence of the event (daatan#1467).
  //    Composition reserves slots per leg — see composeResearchResults.
  //    Resolves to null when query generation or the targeted search fails —
  //    the caller then continues with the raw-claim results alone.
  const targetedLeg = async (): Promise<{ preCreation: SearchResult[]; deadline: SearchResult[] } | null> => {
    try {
      const template = await getPromptTemplate('research-query-generation')
      const prompt = fillPrompt(template, {
        claimText: prediction.claimText,
        resolutionRules: prediction.resolutionRules || '(none)',
        forecastStartStr,
        forecastEndStr,
      })

      const qRes = await llmService.generateContent({
        ...forStage('research_queries'),
        prompt,
        schema: queryGenerationSchema,
      })
      const { queries } = JSON.parse(qRes.text) as { queries: string[] }
      // Each targeted query runs twice: once over the whole window up to the
      // deadline, and once strictly BEFORE the claim's creation date. The
      // pre-creation leg is the born-true detector (daatan#1511): the first-in-
      // chain news-indexer only holds recent articles, so a strictly historical
      // window filters its hits to zero (retro#559) and the query falls through
      // to the SERP providers that can actually search that far back.
      const targetedMeta = { source, userId: meta.userId }
      const perQuery = await Promise.all(
        queries.slice(0, 3).map(q => Promise.all([
          searchArticlesMultilingual(q, 5, { dateTo: searchDateTo }, targetedMeta)
            .catch(() => [] as SearchResult[]),
          searchArticlesMultilingual(q, 3, { dateTo: forecastStart }, targetedMeta)
            .catch(() => [] as SearchResult[]),
        ]))
      )
      return {
        preCreation: perQuery.flatMap(([, pre]) => pre),
        deadline: perQuery.flatMap(([deadline]) => deadline),
      }
    } catch {
      // targeted search failed — continue with what we have
      return null
    }
  }

  const [primary, targeted] = await Promise.all([rawClaimLeg(), targetedLeg()])

  // Compose with reserved slots per leg (daatan#1515) instead of a
  // flat append-then-cap that starved the pre-creation leg.
  const results: SearchResult[] = targeted
    ? composeResearchResults(
        primary,
        targeted.preCreation,
        targeted.deadline,
        { preCreation: PRE_CREATION_RESULTS_CAP, total: TOTAL_RESULTS_CAP },
      )
    : primary

  const context = results.length > 0
    ? results.map(r =>
        `Title: ${r.title}\nSource: ${r.source}${r.publishedDate ? ` (${r.publishedDate})` : ''}\nSnippet: ${r.snippet}\nURL: ${r.url}`
      ).join('\n\n')
    : ''

  // The Oracul's own evidence pool: stance-scored evidence extracted for
  // exactly this claim, including any settlement assertions — the
  // resolution assistant previously never saw it and judged from fresh
  // search snippets alone.
  const poolRows = await getPoolArticlesForResearch(prediction.id, POOL_CONTEXT_LIMIT)
    .catch(() => [])
  const poolContext = formatPoolContext(poolRows)
  const settledStances = poolRows.filter((r) => r.settled && r.stance != null).map((r) => r.stance as number)
  const settlementConflict = settledStances.some((s) => s > 0) && settledStances.some((s) => s < 0)

  // Include options in the prompt if MULTIPLE_CHOICE
  const optionsContext = prediction.outcomeType === 'MULTIPLE_CHOICE'
    ? `\nThis is a MULTIPLE CHOICE prediction. The available options are:\n${prediction.options.map(o => `- ID: ${o.id}, Text: "${o.text}"`).join('\n')}\nIf the outcome is 'correct', you MUST identify which specific option ID is the winner.`
    : ''

  const searchMs = Date.now() - searchStart

  // 3. Ask LLM to evaluate
  const llmStart = Date.now()
  const template = await getPromptTemplate('resolution-research')
  const prompt = fillPrompt(template, {
    claimText: prediction.claimText,
    outcomeType: prediction.outcomeType,
    optionsContext,
    resolutionRules: prediction.resolutionRules || 'Determine outcome based on publicly available information for the relevant period.',
    forecastStartStr,
    forecastEndStr,
    currentDate: now.toISOString().split('T')[0],
    deadlineStatus: deadlineStatus(forecastEnd, now),
    context: [
      poolContext,
      context
        ? `News Context (${results.length} articles found for the forecast period):\n${context}`
        : '',
    ].filter(Boolean).join('\n\n')
      || 'Note: Automated news search returned no results. Rely on your training knowledge for the forecast period.'
  })

  const response = await llmService.generateContent({
    prompt,
    schema: researchSchema,
    ...forStage('research_verdict'),
    // #2096: a resolver can retry, and acts on this verdict at once. The born-true check
    // only asks a human to look, so a fallback verdict still beats no alert there. The check of
    // waiting topic drafts removes them on this verdict (daatan#2620) and runs again tomorrow.
    primaryOnly: source === 'research' || source === 'topic-draft-check',
  })

  const llmMs = Date.now() - llmStart
  const parsed: Omit<ResolutionResearchResult, 'timings' | 'retrievedLinks'> = verdictSchema.parse(JSON.parse(response.text))
  if (response.fallbackProvider) parsed.fallbackProvider = response.fallbackProvider
  // A premature verdict must never carry a decisive outcome: the form would
  // prefill it, and bornTrueCheck would alert on it.
  if (parsed.premature) parsed.outcome = 'unresolvable'
  const findings = guardVerdict(parsed, prediction.outcomeType)
  if (settlementConflict) findings.settlementConflict = true
  const linkKey = (url: string) => url.trim().replace(/\/+$/, '')
  const retrieved = new Set([...results, ...poolRows].map((r) => linkKey(r.url)))
  const retrievedLinks = findings.evidenceLinks.filter((url) => retrieved.has(linkKey(url)))
  return { ...findings, retrievedLinks, timings: { searchMs, llmMs, totalMs: Date.now() - routeStart } }
}
