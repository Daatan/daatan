import { SchemaType, type Schema } from './schema-types'
import { getPromptTemplate, fillPrompt, promptTemplate } from './bedrock-prompts'
import { llmService } from './index'
import { normalizeForecastTags } from '@/lib/forecast-tags'
import { oracleSearch, type SearchResult } from '../services/oracleSearch'
import { type OracleCallMeta } from '../services/oracleClient'
import { buildSearchQuery } from './searchQuery'
import { NON_LATIN } from '../utils/multilingualSearch'
import { DEFAULT_MAX_ARTICLES } from '../services/oracle'
import { fetchUrlContent } from '../utils/scraper'
import { hashUrl } from '../utils/hash'
import { createLogger } from '@/lib/logger'
import { STANDARD_TAGS } from '@/lib/constants'
import { PIN_HIGH, PIN_LOW } from '@/lib/percent-bounds'
import { checkContent } from '../services/moderation'
import { callGeminiTranslate, localizeForecastForAuthor, type LocalizedForecast } from '../services/translation'
import { getProviderForUrl, resolveMarketByUrl, getLatestMarketPrice, PROVIDER_LABEL } from '../services/external-markets'
import { findClaimTextDeadlineMismatch } from '../utils/extractDatesFromText'
import { deadlineThatAgrees, findTextDateConflict } from '../utils/text-date-conflict'
import { findAssumedYear, type AssumedYear } from '../utils/assumedYear'
import { lookupGroundedEventDate, type GroundedDateLookup, type UnavailableReason } from './groundedDateLookup'
import { checkGroundedDateRelease, keepsDate, needsReleaseCheck, type DroppedRelease } from './groundedDateRelease'
import { ensureRulesDirection, type RulesDirectionOutcome } from './rulesDirection'
import { checkRulesStrength, type RulesStrengthOutcome } from './rulesStrength'
import { checkClaimDefinedness, type ClaimDefinednessOutcome } from './claimDefinedness'
import { forStage } from '@/lib/llm/stageModels'
import type { LLMRequest, LLMResponse } from './types'


const log = createLogger('express-prediction')

export interface NoArticlesFoundDetails {
  searchedFor: string
  isUrl: boolean
  isNonLatin: boolean
}

export class NoArticlesFoundError extends Error {
  details: NoArticlesFoundDetails
  constructor(details: NoArticlesFoundDetails) {
    super('NO_ARTICLES_FOUND')
    this.name = 'NoArticlesFoundError'
    this.details = details
  }
}

export const expressPredictionSchema: Schema = {
  description: "Structured prediction generated from user's casual input",
  type: SchemaType.OBJECT,
  properties: {
    claimText: {
      type: SchemaType.STRING,
      description: "Clear, testable prediction statement, in English (translate a non-English input)",
    },
    resolveByDatetime: {
      type: SchemaType.STRING,
      description: "ISO 8601 datetime when prediction should be resolved",
    },
    detailsText: {
      type: SchemaType.STRING,
      description: "2-3 sentence neutral summary of the current situation. Base it on the articles ONLY when they are actually about this claim's topic. If the articles are not relevant to the claim, briefly frame the claim itself instead — never state that the articles lack information.",
    },
    tags: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
      description: "List of relevant tags (1-3)",
    },
    resolutionRules: {
      type: SchemaType.STRING,
      description: "Specific criteria for resolution",
    },
    outcomeType: {
      type: SchemaType.STRING,
      description: "BINARY for yes/no predictions, MULTIPLE_CHOICE when multiple distinct outcomes are possible (e.g. 'who will win', 'which team')",
    },
    options: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
      description: "For MULTIPLE_CHOICE only: 2-10 distinct outcome options. Empty array for BINARY.",
    },
    probabilitySuggestion: {
      type: SchemaType.NUMBER,
      nullable: true,
      description: "Suggested probability (0-100) that the claim resolves YES, or null unless the provided articles or a linked market price actually bear on the outcome. Do not return 50 as a placeholder for 'no information' — return null instead.",
    },
    probabilityReasoning: {
      type: SchemaType.STRING,
      description: "One sentence explanation for the probability suggestion, or for why no estimate can be given yet",
    },
    relevantArticleIndices: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.NUMBER },
      description: "1-based indices of the [Article N] entries above that are genuinely about this claim's topic. Empty array if none of the articles are relevant.",
    },
    dateBasis: {
      type: SchemaType.STRING,
      description: "How resolveByDatetime was determined: \"explicit_in_claim\" if the user's own input states the date, \"from_sources\" if a provided article states it, or \"assumed\" if neither does (including the rule 3/3a default fallback).",
    },
  },
  required: ["claimText", "resolveByDatetime", "detailsText", "tags", "resolutionRules", "outcomeType", "options", "probabilitySuggestion", "probabilityReasoning", "relevantArticleIndices", "dateBasis"],
}

export const guessChancesSchema: Schema = {
  description: "Suggested probability and reasoning for a forecast",
  type: SchemaType.OBJECT,
  properties: {
    probability: {
      type: SchemaType.NUMBER,
      nullable: true,
      description: "Suggested probability (0 to 100), or null if the forecast is too vague or underspecified to estimate",
    },
    reasoning: {
      type: SchemaType.STRING,
      description: "Brief explanation for the suggested probability, or for why one cannot be given",
    },
  },
  required: ["probability", "reasoning"],
}

/** A market linked via a pasted Polymarket/Kalshi URL — the express-flow counterpart
 *  to the wizard's step-1 import, surfaced to the client for display + re-use in the
 *  interactive "Guess Chances" call (see guess/route.ts). */
export interface LinkedMarketInfo {
  provider: string
  providerLabel: string
  question: string
  url: string
  /** Cached YES price (0-100), or null if no snapshot exists yet. */
  probability: number | null
}

export interface ExpressPredictionResult {
  claimText: string
  resolveByDatetime: string
  detailsText: string
  tags: string[]
  resolutionRules: string
  outcomeType: 'BINARY' | 'MULTIPLE_CHOICE'
  options: string[] // Non-empty for MULTIPLE_CHOICE
  probabilitySuggestion: number | null
  probabilityReasoning: string
  newsAnchor: {
    url: string
    urlHash: string
    title: string
    snippet: string
    source?: string
    publishedAt?: Date
  } | null
  additionalLinks: Array<{
    url: string
    title: string
  }>
  externalMarketId: string | null
  market: LinkedMarketInfo | null
  // Future years the model asserted (in the claim or resolution date) that appear
  // nowhere in the user's input or the source articles — the signature of a
  // hallucinated scheduled-event date (#1086). The review screen warns on these.
  ungroundedYears: string[]
  // Self-reported provenance of resolveByDatetime (#1706), normalized fail-closed
  // to "assumed" when the model omits it or a fallback provider doesn't honor the
  // schema. "assumed" also covers the deliberate rule 3/3a default horizons.
  dateBasis: DateBasis
  // True when resolveByDatetime exactly matches this call's own computed rule
  // 3/3a default (end-of-year or +5-year horizon) — computed here, not on the
  // client, since the "+5 years" calendar math is timezone-sensitive and only
  // this function's own inputs are guaranteed to agree with what it prompted
  // the model with. The review screen uses this to suppress the "assumed date"
  // warning for the deliberate defaults, which aren't the #1706 failure mode.
  isDefaultHorizonDate: boolean
  // #1706 option 2: what the web-grounded event-date lookup did on this draft. Not
  // shown to the author — persisted with the attempt so the assumed-date rate and the
  // lookup's hit rate can be read off `forecast_creation_attempts`.
  groundedDate: GroundedDateOutcome
  // daatan#2290: the draft's own Google Search — how many queries it ran, or null when the leg
  // that answered had no search (a fallback leg, or a stage without `googleSearch`, as
  // express_draft is today). Persisted with the attempt beside groundedDate.
  draftSearch: ExpressDraft['search']
  // #1706 proposal 5: the same claim-text/deadline cross-check POST /api/forecasts
  // runs at creation (#1404, extractDatesFromText.ts) run here too, so a mismatch
  // surfaces on the review screen instead of only at the moment the author tries
  // to publish. ISO string of the conflicting date extracted from the claim text,
  // or null when the claim has no explicit date phrase or it agrees with
  // resolveByDatetime.
  claimDeadlineMismatch: string | null
  /** The deadline the resolution rules name when it is not the resolution date (daatan#2734); publishing is refused. */
  rulesDeadlineMismatch: string | null
  // daatan#2762: the date the author can take in one click to settle either mismatch.
  suggestedDeadline: string | null
  // #2586: set when the author named a month and no year, so the year in resolveByDatetime
  // is ours. The review screen says so and offers the other year, which re-drafts.
  assumedYear: AssumedYear | null
  // #1813: whether the resolution rules resolve YES when the claim is true. Inverted
  // rules are rewritten before the author sees them; `direction: 'inverted'` means the
  // rewrite failed and the review screen warns. Null for MULTIPLE_CHOICE.
  rulesDirection: Omit<RulesDirectionOutcome, 'rules'> | null
  // #1803: whether the rules accept an event weaker than the claim's. Recorded on the
  // attempt; since #1885 a `weaker` verdict is also an advisory hint on the review screen
  // (the event YES would already count, and a one-click swap to `fixedRules`). Never
  // changes the rules by itself or blocks publishing. Null for MULTIPLE_CHOICE.
  rulesStrength: RulesStrengthOutcome | null
  // #2166: whether the claim has a deciding term with two common readings, or rules that
  // contradict it. `verdict: 'unclear'` blocks publishing on the review screen until the
  // author picks one of `options` (re-drafted from it) or edits the claim (re-checked once).
  // Null for MULTIPLE_CHOICE.
  definedness: ClaimDefinednessOutcome | null
  // Author-facing text translated into the language the user typed in (non-Latin input
  // only), for the create preview. The English fields above stay canonical. Null/absent
  // for English input or on translation failure.
  localized?: LocalizedForecast | null
  // #1890: wall-clock ms per creation stage (plus `totalMs`), persisted on the attempt so
  // latency can be read from `forecast_creation_attempts` instead of log archaeology.
  stageTimings: StageTimings
}

/** Shape of the JSON object returned by the LLM (matches expressPredictionSchema). */
interface ParsedPrediction {
  claimText: string
  resolveByDatetime: string
  detailsText: string
  tags: string[]
  resolutionRules: string
  outcomeType: 'BINARY' | 'MULTIPLE_CHOICE'
  options: string[]
  probabilitySuggestion: number | null
  probabilityReasoning: string
  // Required in the schema, but optional here: an absent value means "no judgment"
  // (fall back to retrieval order) vs an explicit [] meaning "none relevant".
  relevantArticleIndices?: number[]
  // Required in the schema, but optional here: fallback providers (OpenRouter/
  // Ollama) may not honor it — normalizeDateBasis fails closed to "assumed".
  dateBasis?: DateBasis
}

export const DATE_BASIS_VALUES = ['explicit_in_claim', 'from_sources', 'assumed'] as const
export type DateBasis = typeof DATE_BASIS_VALUES[number]

/** Unknown provenance is treated as "assumed" — fail closed, since an unlabeled
 *  date is exactly the case #1706 wants surfaced, not silently trusted. */
export function normalizeDateBasis(value: unknown): DateBasis {
  return (DATE_BASIS_VALUES as readonly unknown[]).includes(value) ? (value as DateBasis) : 'assumed'
}

/** What the #1706 grounded event-date lookup did on one draft. */
export type GroundedDateOutcome =
  /** The first draft's date already had a stated basis — no lookup. */
  | { fired: false }
  /** Looked, and found no scheduled date. `dropped`: the date it named and the guard discarded
   *  — one edition of a recurring publication the forecast doesn't pin (daatan#2297). */
  | { fired: true; status: 'no_date'; dropped?: DroppedRelease }
  /** `reason` added in daatan#2199; attempts recorded before it have none. */
  | { fired: true; status: 'unavailable'; reason?: UnavailableReason }
  /** `adopted`: the re-draft's resolveByDatetime landed on the looked-up day. */
  | { fired: true; status: 'found'; event: string; date: string; sourceUrl: string; adopted: boolean }

/** One express draft call's result. */
export interface ExpressDraft {
  prediction: ParsedPrediction
  /** The leg's own Google Search (daatan#2290); null when the leg that answered had none. */
  search: { queries: number } | null
}

/** What the draft runs on: `llmService`, or a stand-in (scripts/eval-express-grounded.ts). */
export interface ExpressDraftService {
  generateContent(request: LLMRequest): Promise<LLMResponse>
  primarySearches?(request: LLMRequest): boolean
}

/**
 * The express draft call for one creation, shared by the sources and the source-free path,
 * and whether its primary leg will search — which decides how draftWithGroundedDate runs
 * the lookup.
 */
export function makeExpressDraft(
  userInput: string,
  template: string,
  now: Date,
  service: ExpressDraftService = llmService,
): { draft: (articlesText: string) => Promise<ExpressDraft>; primarySearches: boolean } {
  // Variable names kept for the prompt placeholders; the value may be next year (#2199).
  const { iso: endOfYear, human: endOfYearHuman } = getDefaultHorizon(now)
  const { iso: fiveYearsFromNow, human: fiveYearsFromNowHuman } = getFiveYearsFromNow(now)
  const vars = {
    userInput,
    endOfYear,
    endOfYearHuman,
    fiveYearsFromNow,
    fiveYearsFromNowHuman,
    currentYear: now.getFullYear(),
    currentDate: now.toISOString().split('T')[0],
    STANDARD_TAGS: STANDARD_TAGS.join(', '),
  }
  const draft = async (articlesText: string): Promise<ExpressDraft> => {
    const result = await service.generateContent({
      ...forStage('express_draft'),
      prompt: fillPrompt(template, { ...vars, articlesText }),
      // `express-search-block` goes in front of the articles only on a leg that searches, so a
      // fallback leg without search is never told it can look things up (daatan#2290).
      searchPrompt: fillPrompt(template, { ...vars, articlesText: promptTemplate('express-search-block') + articlesText }),
      schema: expressPredictionSchema,
    })
    const parsed: ParsedPrediction = JSON.parse(result.text)
    // Post-process: replace any ISO timestamps that leaked into claimText
    parsed.claimText = humanizeISODates(parsed.claimText)
    // The prompt asks for 1-3 tags but nothing enforces it; an uncapped list
    // failed the publish-time schema and blocked new users (#1787).
    parsed.tags = normalizeForecastTags(parsed.tags)
    return { prediction: parsed, search: result.search ?? null }
  }
  return { draft, primarySearches: primaryLegSearches(service) }
}

function primaryLegSearches(service: ExpressDraftService): boolean {
  return service.primarySearches?.({ ...forStage('express_draft'), prompt: '' }) ?? false
}

/** A grounded-date lookup started before the first draft, on the user's own words (#1890). */
export interface EarlyLookup {
  result: Promise<GroundedDateLookup>
  startedAt: number
  /** When `result` settled; 0 while it is in flight. */
  settledAt: number
  abort: () => void
}

/**
 * Starts the lookup on the user's own words, so its 4–15 s overlaps search and the first
 * draft instead of following them (#1890). Null when it has to wait for the drafted claim: a
 * bare URL says nothing about the event, and when the primary leg searches itself
 * (daatan#2290) the lookup is for a fallback draft only.
 */
export function startEarlyLookup(userInput: string, primarySearches: boolean, now: Date, signal?: AbortSignal): EarlyLookup | null {
  if (primarySearches || /^https?:\/\/\S+$/i.test(userInput.trim())) return null
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const handle: EarlyLookup = {
    startedAt: Date.now(),
    settledAt: 0,
    abort,
    result: lookupGroundedEventDate(userInput, userInput, now, controller.signal).then(r => {
      handle.settledAt = Date.now()
      signal?.removeEventListener('abort', abort)
      return r
    }),
  }
  return handle
}

/**
 * Draft, and when the draft admits its resolution date is "assumed", look the deciding
 * event's date up on the web and draft again with it in front of the model (#1706).
 *
 * The date goes in as text ahead of the articles rather than being written over
 * `resolveByDatetime`: rule 3b already tells the model to use a date its sources state,
 * so the re-draft keeps claim text, rules and deadline coherent and reports
 * `from_sources` on its own — and `findUngroundedYears`, which reads the same text,
 * doesn't flag a looked-up 2027 as a hallucinated one.
 *
 * `early` is the lookup the caller already started (generateExpressPrediction starts it
 * beside search), or null for one that waits for the drafted claim. Left out, it starts here,
 * beside the first draft. Either way it is aborted when the draft turns out to have its date.
 */
export async function draftWithGroundedDate(
  userInput: string,
  articlesText: string,
  now: Date,
  draft: (articlesText: string) => Promise<ExpressDraft>,
  onProgress?: (stage: string, data?: Record<string, unknown>) => void,
  timings: StageTimings = {},
  primarySearches = false,
  early: EarlyLookup | null = startEarlyLookup(userInput, primarySearches, now),
): Promise<{ prediction: ParsedPrediction; articlesText: string; groundedDate: GroundedDateOutcome; draftSearch: ExpressDraft['search'] }> {
  let first: ExpressDraft
  try {
    first = await draft(articlesText)
  } catch (error) {
    early?.abort()
    throw error
  }
  // A draft that searched has already looked for its date: "assumed" there means search
  // found none, and a second search would not do better (daatan#2290 gate eval: it added
  // confidently wrong dates and pinned p90 at the lookup's 15 s timeout).
  if (first.search || normalizeDateBasis(first.prediction.dateBasis) !== 'assumed') {
    early?.abort()
    return { prediction: first.prediction, articlesText, groundedDate: { fired: false }, draftSearch: first.search }
  }

  onProgress?.('analyzing', { message: 'Looking up the date of the deciding event…' })
  // lookupMs is the lookup's own duration; lookupWaitMs the part of it the author actually waited for.
  const waitStart = Date.now()
  const lookup = early ? await early.result : await lookupGroundedEventDate(userInput, first.prediction.claimText, now)
  timings.lookupMs = early ? early.settledAt - early.startedAt : Date.now() - waitStart
  timings.lookupWaitMs = Date.now() - waitStart
  if (lookup.status === 'no_date') {
    return { prediction: first.prediction, articlesText, groundedDate: { fired: true, status: 'no_date' }, draftSearch: first.search }
  }
  if (lookup.status === 'unavailable') {
    return {
      prediction: first.prediction,
      articlesText,
      groundedDate: { fired: true, status: 'unavailable', reason: lookup.reason },
      draftSearch: first.search,
    }
  }

  // daatan#2297: a near date may be the next edition of a recurring publication the forecast
  // doesn't pin. Its own timing, so lookupMs keeps measuring the lookup alone (#1890).
  if (needsReleaseCheck(lookup.date, now)) {
    const release = await timed(timings, 'releaseCheckMs', () =>
      checkGroundedDateRelease(userInput, first.prediction.claimText, lookup.event, lookup.date))
    if (!keepsDate(release)) {
      const dropped: DroppedRelease = { event: lookup.event, date: lookup.date, release: release === 'open' ? 'open' : 'unknown' }
      return { prediction: first.prediction, articlesText, groundedDate: { fired: true, status: 'no_date', dropped }, draftSearch: first.search }
    }
  }

  const withReference =
    `[Reference — deciding date (scheduled event or legal deadline), from a web lookup]\nEvent: ${lookup.event}\nDate: ${lookup.date}\n` +
    (lookup.sourceUrl ? `Source: ${lookup.sourceUrl}\n` : '') +
    'This date is stated by a reference source; treat it like a date stated in the provided articles.\n\n' +
    articlesText
  const found = { fired: true, status: 'found', event: lookup.event, date: lookup.date, sourceUrl: lookup.sourceUrl } as const
  try {
    const second = await timed(timings, 'redraftMs', () => draft(withReference))
    // daatan#2445: the reference block makes the re-draft answer `from_sources` whether or not the
    // lookup could name a source, and a wrong date then reached authors with no warning. The date
    // is still used; without a source it stays "assumed". The event label cannot tell the cases
    // apart: wrong and right government-formation answers carried the same wording.
    if (!lookup.sourceUrl && normalizeDateBasis(second.prediction.dateBasis) === 'from_sources') {
      second.prediction.dateBasis = 'assumed'
    }
    return {
      prediction: second.prediction,
      articlesText: withReference,
      groundedDate: { ...found, adopted: second.prediction.resolveByDatetime?.startsWith(lookup.date) ?? false },
      draftSearch: second.search,
    }
  } catch (error) {
    // The first draft is a complete forecast; losing the re-draft only loses the date.
    log.warn({ err: error }, 'Re-draft with the grounded event date failed; keeping the first draft')
    return { prediction: first.prediction, articlesText, groundedDate: { ...found, adopted: false }, draftSearch: first.search }
  }
}

function rulesDeadlineMismatch({ resolutionRules, resolveByDatetime }: { resolutionRules: string; resolveByDatetime: string }): string | null {
  return findTextDateConflict({ resolutionRules, resolveByDatetime: new Date(resolveByDatetime) })?.date.toISOString() ?? null
}

function suggestedDeadline({ claimText, resolutionRules, resolveByDatetime }: { claimText: string; resolutionRules: string; resolveByDatetime: string }): string | null {
  return deadlineThatAgrees({ claimText, resolutionRules, resolveByDatetime: new Date(resolveByDatetime) })?.toISOString() ?? null
}

/** daatan#2445: the draft's date is a looked-up one that names no source. Such a date gets the
 *  "assumed" warning even when it happens to equal a rule 3/3a default horizon. */
export function onUnsourcedLookup(groundedDate: GroundedDateOutcome): boolean {
  return groundedDate.fired && groundedDate.status === 'found' && groundedDate.adopted && !groundedDate.sourceUrl
}

/** Whether the draft's dates came from its own Google Search (daatan#2290): it ran a query
 *  and says its resolution date is from sources. */
export function datesFromSearch(prediction: ParsedPrediction, search: ExpressDraft['search']): boolean {
  return (search?.queries ?? 0) > 0 && normalizeDateBasis(prediction.dateBasis) === 'from_sources'
}

// Prompt rule 3a's default horizon for relative-timing claims ("will A happen
// before B"). Shared by getFiveYearsFromNow (which feeds it into the prompt)
// and findUngroundedYears (which must not flag it as a hallucination).
const RELATIVE_TIMING_HORIZON_YEARS = 5

/**
 * When the current year ends this close, "end of the current year" stops being a
 * neutral default: on 2026-11-15 it gave "Huang will be convicted" and a TIOBE
 * ranking claim six weeks (daatan#2199). Inside this window the default rolls to
 * the end of next year.
 */
const DEFAULT_HORIZON_MIN_DAYS = 90

/**
 * Rule 3's fallback resolution date for a topic with no natural resolution point:
 * the end of the current year, or of next year once fewer than
 * DEFAULT_HORIZON_MIN_DAYS remain. Shared by the prompt fill and
 * findUngroundedYears, which must not flag the rolled-over year.
 */
export function getDefaultHorizon(now: Date): { iso: string; human: string; year: number } {
  const currentYear = now.getFullYear()
  const endOfYear = new Date(`${currentYear}-12-31T23:59:59Z`)
  const daysLeft = (endOfYear.getTime() - now.getTime()) / 86_400_000
  const year = daysLeft < DEFAULT_HORIZON_MIN_DAYS ? currentYear + 1 : currentYear
  return { iso: `${year}-12-31T23:59:59Z`, human: `December 31, ${year}`, year }
}

/**
 * Future years asserted in the claim or resolution date that appear nowhere in
 * the grounding text (user input + article snippets the model was shown). Such
 * a year came from the model's parametric memory, not from the sources — the
 * failure mode of #1086, where a Knesset-elections claim shipped with an
 * invented 2027 deadline.
 *
 * Past and current years are context, not guesses, and the two documented
 * defaults are deliberate: the rule 3 default horizon (getDefaultHorizon — end of
 * the current or next year) and the relative-timing horizon (rule 3a). Only
 * what's left is suspect.
 */
export function findUngroundedYears(
  claimText: string,
  resolveByDatetime: string,
  groundingText: string,
  now: Date,
  opts: { datesFromSearch?: boolean } = {},
): string[] {
  const currentYear = now.getFullYear()
  const candidates = new Set<string>()
  for (const m of claimText.matchAll(/\b(2\d{3})\b/g)) candidates.add(m[1])
  const resolveYear = resolveByDatetime.match(/^(\d{4})-/)
  if (resolveYear) candidates.add(resolveYear[1])
  return [...candidates]
    .filter(y => {
      const year = Number(y)
      if (year <= currentYear || year === currentYear + RELATIVE_TIMING_HORIZON_YEARS) return false
      if (year === getDefaultHorizon(now).year) return false
      // daatan#2290: dates the draft found by Google Search have a source too, just not one in
      // groundingText — and search returns no source text to check them against (no
      // groundingChunks with a responseSchema). The claim's years go too: a searched election
      // date sits in the claim while the resolution date is the inauguration after it.
      if (opts.datesFromSearch) return false
      return !groundingText.includes(y)
    })
    .sort()
}

export function getFiveYearsFromNow(now: Date) {
  const d = new Date(now.getFullYear() + RELATIVE_TIMING_HORIZON_YEARS, now.getMonth(), now.getDate())
  return {
    iso: d.toISOString().split('T')[0] + 'T23:59:59Z',
    human: d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }),
  }
}

export type StageTimings = Record<string, number>

async function timed<T>(timings: StageTimings, stage: string, fn: () => Promise<T>): Promise<T> {
  const start = Date.now()
  try {
    return await fn()
  } finally {
    timings[stage] = Date.now() - start
  }
}

/** #1813: runs before localization, so the author's translated preview carries the fixed rules. */
async function applyRulesDirection(prediction: ParsedPrediction): Promise<ExpressPredictionResult['rulesDirection']> {
  if (prediction.outcomeType !== 'BINARY') return null
  const { rules, ...outcome } = await ensureRulesDirection(prediction.claimText, prediction.resolutionRules)
  prediction.resolutionRules = rules
  return outcome
}

/**
 * #1803: starts after the direction check (it may have rewritten the rules) and runs
 * beside localization so it adds no wall-clock in the common case.
 */
function startRulesStrength(prediction: ParsedPrediction): Promise<RulesStrengthOutcome | null> {
  if (prediction.outcomeType !== 'BINARY') return Promise.resolve(null)
  return checkRulesStrength(prediction.claimText, prediction.resolutionRules)
}

/**
 * #2166: runs beside rules-strength, after the direction check (it may have rewritten the
 * rules), so it adds no wall-clock in the common case. Fails open.
 */
function startDefinedness(prediction: ParsedPrediction, userInput: string, stageTimings: StageTimings): Promise<ClaimDefinednessOutcome | null> {
  if (prediction.outcomeType !== 'BINARY') return Promise.resolve(null)
  return timed(stageTimings, 'definednessMs', () =>
    checkClaimDefinedness(prediction.claimText, prediction.resolutionRules, userInput))
}

/**
 * #1890 C: the direction check and the author's localized preview run side by side. The
 * preview is translated from the rules as drafted; in the rare case the check rewrites them,
 * only the rules are translated again, so the preview never shows the inverted text.
 */
async function checkRulesAndLocalize(prediction: ParsedPrediction, userInput: string, stageTimings: StageTimings) {
  const localizedP = timed(stageTimings, 'localizationMs', () => localizeForecastForAuthor(
    { claimText: prediction.claimText, detailsText: prediction.detailsText, resolutionRules: prediction.resolutionRules, options: prediction.options },
    userInput,
  ))
  const rulesDirection = await timed(stageTimings, 'rulesDirectionMs', () => applyRulesDirection(prediction))
  const rulesStrengthP = startRulesStrength(prediction)
  const definednessP = startDefinedness(prediction, userInput, stageTimings)
  let localized = await localizedP
  if (localized && rulesDirection?.fixed) {
    const { language } = localized
    try {
      const resolutionRules = await timed(stageTimings, 'rulesRetranslateMs', () =>
        callGeminiTranslate(prediction.resolutionRules, language))
      localized = { ...localized, resolutionRules: resolutionRules.trim() }
    } catch (err) {
      log.warn({ err }, 'rewritten rules not re-translated; preview stays English')
      localized = null
    }
  }
  const rulesStrength = await rulesStrengthP
  if (localized && rulesStrength?.verdict === 'weaker') {
    localized = { ...localized, rulesStrength: await localizeRulesStrength(rulesStrength, localized.language, stageTimings) }
  }
  return { rulesDirection, localized, rulesStrength, definedness: await definednessP }
}

/**
 * #1885: the judge reads the English pair, so its hint is translated for a localized preview.
 * Only flagged drafts pay for it (10 of 43 on prod, 5 of them non-Latin). Fail-open: null
 * shows the hint in English without its swap, so English rules never land in the draft.
 */
async function localizeRulesStrength(
  outcome: RulesStrengthOutcome,
  language: string,
  stageTimings: StageTimings,
): Promise<LocalizedForecast['rulesStrength']> {
  try {
    const [yesTrigger, fixedRules] = await timed(stageTimings, 'rulesStrengthTranslateMs', () => Promise.all(
      [outcome.yesTrigger, outcome.fixedRules].map(text => (text ? callGeminiTranslate(text, language) : Promise.resolve(''))),
    ))
    return { yesTrigger: yesTrigger.trim(), fixedRules: fixedRules.trim() }
  } catch (err) {
    log.warn({ err }, 'rules-strength hint not translated; shown without the swap')
    return null
  }
}

export async function generateExpressPrediction(
  userInput: string,
  onProgress?: (stage: string, data?: Record<string, unknown>) => void,
  skipSources?: boolean,
  meta: OracleCallMeta = { source: 'express-creation' },
  /** Aborted when the client goes away: stops the early lookup at once. */
  signal?: AbortSignal,
): Promise<ExpressPredictionResult> {
  // The lookup needs only the user's input, so it starts beside moderation and search
  // (#1890). It also runs on input that moderation then rejects (Mark, 2026-11-29); every
  // way out of the attempt aborts it, and the abort is a no-op once it has settled.
  const early = startEarlyLookup(userInput, primaryLegSearches(llmService), new Date(), signal)
  try {
    return await runExpressPrediction(userInput, onProgress, skipSources, meta, early)
  } finally {
    early?.abort()
  }
}

async function runExpressPrediction(
  userInput: string,
  onProgress: ((stage: string, data?: Record<string, unknown>) => void) | undefined,
  skipSources: boolean | undefined,
  meta: OracleCallMeta,
  early: EarlyLookup | null,
): Promise<ExpressPredictionResult> {
  // Proactive content moderation — only for free-text input. A bare URL is the
  // intended input for the article-import path, but the LLM moderator
  // intermittently mis-flags it as "spam" (a non-deterministic false positive —
  // the same URL passes on retry). The generated claim is still moderated at
  // forecast-create time (checkContent in POST /api/forecasts), so skipping the
  // raw-URL check here is safe.
  const isUrlInput = /^https?:\/\/[^\s]+$/i.test(userInput.trim())
  const startedAt = Date.now()
  const stageTimings: StageTimings = {}
  const finish = (): StageTimings => ({ ...stageTimings, totalMs: Date.now() - startedAt })

  // Moderation is independent of search, so on the search paths it runs beside them (#1890)
  // and is awaited before anything is drafted — an offensive input still never reaches the
  // drafter, it only stops costing its own 2-3 s of serial wall-clock. The no-op catch keeps
  // a rejection from being "unhandled" while a search error propagates first.
  const moderate = async (): Promise<void> => {
    if (isUrlInput) return
    onProgress?.('checking', { message: 'Checking content…' })
    const moderation = await timed(stageTimings, 'moderationMs', () => checkContent(userInput, 'forecast'))
    if (moderation.isOffensive) {
      throw new Error(`OFFENSIVE_INPUT: ${moderation.reason}`)
    }
  }
  const moderationP = moderate()
  moderationP.catch(() => {})
  if (skipSources) await moderationP

  // Source-free path: skip web search entirely
  if (skipSources) {
    onProgress?.('analyzing', { message: 'AI is drafting your forecast…' })

    const now = new Date()
    const { iso: endOfYear } = getDefaultHorizon(now)
    const { iso: fiveYearsFromNow } = getFiveYearsFromNow(now)
    const { draft, primarySearches } = makeExpressDraft(userInput, await getPromptTemplate('express-prediction'), now)

    let prediction: ParsedPrediction
    let articlesText: string
    let groundedDate: GroundedDateOutcome
    let draftSearch: ExpressDraft['search']
    try {
      ;({ prediction, articlesText, groundedDate, draftSearch } = await timed(stageTimings, 'draftMs', () => draftWithGroundedDate(
        userInput, `[User Input]\n${userInput}`, now, draft, onProgress, stageTimings, primarySearches, early,
      )))
      onProgress?.('prediction_formed', {
        message: 'Forecast drafted — finalising…',
        preview: {
          claim: prediction.claimText,
          resolveBy: prediction.resolveByDatetime,
          outcomeType: prediction.outcomeType,
          options: prediction.options || [],
        },
      })
    } catch (error) {
      log.error({ err: error }, 'Failed to generate source-free express prediction')
      throw error
    }

    const validOutcomeTypes = ['BINARY', 'MULTIPLE_CHOICE'] as const
    if (!validOutcomeTypes.includes(prediction.outcomeType as typeof validOutcomeTypes[number])) {
      prediction.outcomeType = 'BINARY'
      prediction.options = []
    }
    if (prediction.outcomeType === 'MULTIPLE_CHOICE') {
      prediction.options = (prediction.options || []).filter(o => o.trim())
      if (prediction.options.length < 2) {
        prediction.outcomeType = 'BINARY'
        prediction.options = []
      }
    } else {
      prediction.options = []
    }

    onProgress?.('finalizing', { message: 'Almost done — preparing your forecast for review…' })

    const { rulesDirection, localized, rulesStrength, definedness } = await checkRulesAndLocalize(prediction, userInput, stageTimings)
    const ungroundedYears = findUngroundedYears(
      prediction.claimText,
      prediction.resolveByDatetime,
      `${userInput}\n${articlesText}`,
      now,
      { datesFromSearch: datesFromSearch(prediction, draftSearch) },
    )
    const isDefaultHorizonDate = !onUnsourcedLookup(groundedDate)
      && (prediction.resolveByDatetime === endOfYear || prediction.resolveByDatetime === fiveYearsFromNow)
    const claimDeadlineMismatch = findClaimTextDeadlineMismatch(
      prediction.claimText,
      new Date(prediction.resolveByDatetime),
    )
    return {
      ...prediction,
      dateBasis: normalizeDateBasis(prediction.dateBasis),
      isDefaultHorizonDate,
      groundedDate,
      draftSearch,
      newsAnchor: null,
      additionalLinks: [],
      externalMarketId: null,
      market: null,
      ungroundedYears,
      claimDeadlineMismatch: claimDeadlineMismatch ? claimDeadlineMismatch.toISOString() : null,
      rulesDeadlineMismatch: rulesDeadlineMismatch(prediction),
      suggestedDeadline: suggestedDeadline(prediction),
      assumedYear: findAssumedYear(userInput, prediction.resolveByDatetime, now),
      rulesDirection,
      rulesStrength,
      definedness,
      localized,
      stageTimings: finish(),
    }
  }

  // Honor a source URL pasted anywhere in the input, not only when the entire
  // input is a bare URL. When the user supplies a link (even alongside their own
  // framing text), that link IS the forecast's news anchor by definition — we
  // never let a search-engine result silently replace it.
  const detectedUrl = extractFirstUrl(userInput)
  const marketProvider = detectedUrl ? getProviderForUrl(detectedUrl) : null

  let searchResults: SearchResult[]
  let primaryArticle: SearchResult | null = null
  let externalMarketId: string | null = null
  let market: LinkedMarketInfo | null = null
  let marketPriorLine: string | null = null

  if (detectedUrl && marketProvider) {
    // A Polymarket/Kalshi URL: the market itself (not its webpage) is the anchor —
    // link it and feed its live price into the prompt as an explicit prior,
    // alongside ordinary news search on the market's question (never in place of it).
    const url = detectedUrl
    const contextText = userInput.replace(url, '').trim()
    const providerLabel = PROVIDER_LABEL[marketProvider.id] ?? marketProvider.id
    onProgress?.('searching', { message: `Loading ${providerLabel} market...` })

    const resolved = await resolveMarketByUrl(url)
    if (resolved) {
      externalMarketId = resolved.id
      const probability = await getLatestMarketPrice(resolved.id)
      market = {
        provider: resolved.provider,
        providerLabel,
        question: resolved.question,
        url: resolved.url,
        probability,
      }
      if (probability !== null) {
        marketPriorLine = `${providerLabel} currently prices this at ${probability}% likely (YES).`
      }

      onProgress?.('searching', { message: `Finding news context for: "${resolved.question}"` })
      let related: SearchResult[]
      try {
        related = (await oracleSearch(resolved.question, DEFAULT_MAX_ARTICLES, undefined, meta)) ?? []
      } catch {
        related = []
      }
      searchResults = related.slice(0, DEFAULT_MAX_ARTICLES)
      // primaryArticle stays null — the market is the anchor, not a news article.
    } else {
      // Resolution failed (market closed/unlisted/API hiccup) — fall back to
      // treating it like any other pasted link, same as the non-market branch below.
      log.warn({ url }, 'Market URL detected but could not be resolved; treating as a plain link')
      const domain = extractDomainFromUrl(url)
      primaryArticle = { title: domain, url, snippet: contextText, source: domain }
      const relatedQuery = contextText ? await buildSearchQuery(contextText) : url
      let related: SearchResult[]
      try {
        related = (await oracleSearch(relatedQuery, DEFAULT_MAX_ARTICLES, undefined, meta)) ?? []
      } catch {
        related = []
      }
      related = related.filter(r => r.url !== url)
      searchResults = [primaryArticle, ...related.slice(0, 4)]
    }
  } else if (detectedUrl) {
    const url = detectedUrl
    // Whatever the user typed besides the URL is their own claim/framing text.
    const contextText = userInput.replace(url, '').trim()
    const domain = extractDomainFromUrl(url)
    onProgress?.('searching', { message: 'Fetching article content...' })

    let articleContent: string
    try {
      articleContent = await fetchUrlContent(url)
    } catch {
      log.warn({ url }, 'Failed to fetch URL content; keeping it as the anchor and searching for related articles')
      articleContent = ''
    }

    // Query used to find *related* articles (extra links/context) — never to pick
    // the anchor, which is always the user's URL.
    let relatedQuery: string

    if (articleContent) {
      // Extract topic from article content using LLM
      onProgress?.('searching', { message: 'Reading article and extracting topic...' })

      let topic: string
      try {
        const template = await getPromptTemplate('topic-extraction')
        const prompt = fillPrompt(template, { articleContent: articleContent.substring(0, 3000) })
        const extractResult = await llmService.generateContent({
          ...forStage('express_topic'),
          prompt,
        })
        topic = extractResult.text.trim().replace(/^["']|["']$/g, '')
      } catch (error) {
        log.warn({ err: error }, 'Failed to extract topic from article, using URL as search')
        topic = contextText || url
      }

      log.info({ url, topic }, 'Extracted topic from URL')

      // Build primary article from fetched content.
      // Extract title: first meaningful line from content (before any long text)
      const titleMatch = articleContent.match(/^(.{10,120}?)(?:\s{2,}|\.\s)/)
      primaryArticle = {
        title: titleMatch ? titleMatch[1] : topic,
        url,
        snippet: articleContent.substring(0, 500),
        source: domain,
      }
      relatedQuery = topic
    } else {
      // Scrape failed (paywall, bot-protection, non-HTTPS, JS-only page). Still
      // honor the user's URL as the anchor — build it from the domain plus the
      // user's own text — so the link is never dropped for a search result.
      primaryArticle = {
        title: domain,
        url,
        snippet: contextText,
        source: domain,
      }
      relatedQuery = contextText ? await buildSearchQuery(contextText) : url
    }

    // Best-effort related articles for additional links / LLM context. Empty is
    // fine — the user's own article already anchors the forecast, so unlike the
    // text-only flow below we never throw NoArticlesFoundError here.
    onProgress?.('searching', { message: `Finding related articles for: "${relatedQuery}"` })
    let related: SearchResult[]
    try {
      related = (await oracleSearch(relatedQuery, DEFAULT_MAX_ARTICLES, undefined, meta)) ?? []
    } catch {
      related = []
    }

    // Remove the original URL from related results if it appeared, then prepend
    // the primary article so it is always index 0 / the anchor.
    related = related.filter(r => r.url !== url)
    searchResults = [primaryArticle, ...related.slice(0, 4)]
  } else {
    // Normal text flow: extract a focused query from the claim, then search.
    // Sentence-style claims retrieve poorly; key entities/topic do much better.
    const searchQuery = await timed(stageTimings, 'searchQueryMs', () => buildSearchQuery(userInput))
    onProgress?.('searching', { message: 'Searching for relevant articles...' })
    searchResults = (await timed(stageTimings, 'searchMs', () => oracleSearch(searchQuery, DEFAULT_MAX_ARTICLES, undefined, meta))) ?? []

    if (searchResults.length === 0) {
      await moderationP // an offensive input is reported as such, not as "no articles"
      throw new NoArticlesFoundError({
        searchedFor: searchQuery,
        isUrl: false,
        isNonLatin: NON_LATIN.test(userInput),
      })
    }
  }

  await moderationP

  // Build source summary like "CNN×2, Bloomberg, BBC"
  const sourceCounts = new Map<string, number>()
  for (const r of searchResults) {
    const name = r.source || 'Unknown'
    sourceCounts.set(name, (sourceCounts.get(name) || 0) + 1)
  }
  const sourceSummary = Array.from(sourceCounts.entries())
    .map(([name, count]) => count > 1 ? `${name}×${count}` : name)
    .join(', ')

  onProgress?.('found_articles', {
    count: searchResults.length,
    sources: sourceSummary,
    message: `Found ${searchResults.length} sources (${sourceSummary})`
  })

  // Step 2: Prepare articles for LLM
  const marketPriorBlock = marketPriorLine
    ? `[Market Prior]\n${marketPriorLine} Treat this as one signal among the sources below, not a substitute for reading them.\n\n`
    : ''

  const searchedArticlesText = marketPriorBlock + searchResults
    .map((article, i) => {
      // For the primary fetched article, include more content
      const snippet = (article === primaryArticle && article.snippet.length > 200)
        ? article.snippet
        : article.snippet
      return `
[Article ${i + 1}]
Title: ${article.title}
Source: ${article.source || 'Unknown'}
Published: ${article.publishedDate || 'Unknown'}
Snippet: ${snippet}
URL: ${article.url}
`
    })
    .join('\n')

  onProgress?.('analyzing', {
    message: `AI is reading ${searchResults.length} article${searchResults.length !== 1 ? 's' : ''} and drafting your forecast…`,
    articleCount: searchResults.length,
  })

  // Step 3: Generate prediction with LLM
  const now = new Date()
  const { iso: endOfYear } = getDefaultHorizon(now)
  const { iso: fiveYearsFromNow } = getFiveYearsFromNow(now)
  const { draft, primarySearches } = makeExpressDraft(userInput, await getPromptTemplate('express-prediction'), now)

  let prediction: ParsedPrediction
  let articlesText: string
  let groundedDate: GroundedDateOutcome
  let draftSearch: ExpressDraft['search']
  try {
    // The reference block is prepended, so [Article N] numbering — and with it
    // relevantArticleIndices — is the same in both drafts.
    ;({ prediction, articlesText, groundedDate, draftSearch } = await timed(stageTimings, 'draftMs', () => draftWithGroundedDate(
      userInput, searchedArticlesText, now, draft, onProgress, stageTimings, primarySearches, early,
    )))
  } catch (error) {
    log.error({ err: error }, 'Failed to generate express prediction')
    throw error
  }

  // Normalize outcomeType — fall back to BINARY for unrecognized values
  const validOutcomeTypes = ['BINARY', 'MULTIPLE_CHOICE'] as const
  if (!validOutcomeTypes.includes(prediction.outcomeType as typeof validOutcomeTypes[number])) {
    prediction.outcomeType = 'BINARY'
    prediction.options = []
  }

  // Ensure MULTIPLE_CHOICE has at least 2 options, otherwise fall back to BINARY
  if (prediction.outcomeType === 'MULTIPLE_CHOICE') {
    prediction.options = (prediction.options || []).filter(o => o.trim())
    if (prediction.options.length < 2) {
      prediction.outcomeType = 'BINARY'
      prediction.options = []
    }
  } else {
    prediction.options = []
  }

  onProgress?.('prediction_formed', {
    message: 'Forecast drafted — attaching sources…',
    preview: {
      claim: prediction.claimText,
      resolveBy: prediction.resolveByDatetime,
      outcomeType: prediction.outcomeType,
      options: prediction.options,
    }
  })

  // Step 4: Relevance gate — only keep articles the model judged on-topic for the
  // claim, so an irrelevant top search result never gets bound as the news anchor.
  // An absent judgment means "no opinion" → trust retrieval order (prior behavior);
  // an explicit empty list means "none are relevant" → create the forecast source-free.
  const hasRelevanceJudgment = Array.isArray(prediction.relevantArticleIndices)
  const relevantIdx = new Set(
    (prediction.relevantArticleIndices ?? [])
      .map(i => i - 1) // 1-based ([Article N]) → 0-based
      .filter(i => i >= 0 && i < searchResults.length),
  )

  let anchorArticle: SearchResult | null
  let linkPool: SearchResult[]
  if (primaryArticle) {
    // URL flow: the user's own article is the anchor by definition.
    anchorArticle = primaryArticle
    linkPool = searchResults.filter(
      (a, i) => a !== primaryArticle && (!hasRelevanceJudgment || relevantIdx.has(i)),
    )
  } else if (market) {
    // Market flow: the linked market is the anchor (surfaced via `market`, not
    // `newsAnchor`) — every search result is supporting context, never the anchor.
    anchorArticle = null
    linkPool = searchResults.filter((_, i) => !hasRelevanceJudgment || relevantIdx.has(i))
  } else if (!hasRelevanceJudgment) {
    // No judgment available — fall back to prior behavior (most relevant = first result).
    anchorArticle = searchResults[0] ?? null
    linkPool = searchResults.slice(1)
  } else {
    const relevantArticles = searchResults.filter((_, i) => relevantIdx.has(i))
    anchorArticle = relevantArticles[0] ?? null
    linkPool = relevantArticles.slice(1)
    if (anchorArticle === null) {
      log.info(
        { searchResultCount: searchResults.length },
        'express: no relevant articles — creating forecast source-free (no anchor)',
      )
      // The draft summary was written from articles we just judged irrelevant; it
      // tends to be a meta "the articles don't contain info" sentence. Drop it
      // deterministically rather than ship a description that contradicts the
      // (now null) news anchor — the claim stands on its own.
      prediction.detailsText = ''
    }
  }

  // Step 5: Prepare additional links (relevant articles only)
  const additionalLinks = linkPool.slice(0, 3).map(article => ({
    url: article.url,
    title: article.title
  }))

  onProgress?.('finalizing', { message: 'Almost done — preparing your forecast for review…' })

  const { rulesDirection, localized, rulesStrength, definedness } = await checkRulesAndLocalize(prediction, userInput, stageTimings)

  const claimDeadlineMismatch = findClaimTextDeadlineMismatch(prediction.claimText, new Date(prediction.resolveByDatetime))

  return {
    ...prediction,
    dateBasis: normalizeDateBasis(prediction.dateBasis),
    isDefaultHorizonDate: !onUnsourcedLookup(groundedDate)
      && (prediction.resolveByDatetime === endOfYear || prediction.resolveByDatetime === fiveYearsFromNow),
    groundedDate,
    draftSearch,
    newsAnchor: anchorArticle
      ? {
        url: anchorArticle.url,
        urlHash: hashUrl(anchorArticle.url),
        title: anchorArticle.title,
        snippet: anchorArticle.snippet,
        source: anchorArticle.source,
        publishedAt: anchorArticle.publishedDate ? new Date(anchorArticle.publishedDate) : undefined
      }
      : null,
    additionalLinks,
    externalMarketId,
    market,
    ungroundedYears: findUngroundedYears(
      prediction.claimText,
      prediction.resolveByDatetime,
      `${userInput}\n${articlesText}`,
      now,
      { datesFromSearch: datesFromSearch(prediction, draftSearch) },
    ),
    claimDeadlineMismatch: claimDeadlineMismatch ? claimDeadlineMismatch.toISOString() : null,
    rulesDeadlineMismatch: rulesDeadlineMismatch(prediction),
    suggestedDeadline: suggestedDeadline(prediction),
    assumedYear: findAssumedYear(userInput, prediction.resolveByDatetime, now),
    rulesDirection,
    rulesStrength,
    definedness,
    localized,
    stageTimings: finish(),
  }
}

/**
 * daatan#2151: bounds for an ungrounded single LLM read. The "Analyze context"
 * fallback persists this value as an evidence snapshot, so it must never publish a
 * literal 0 or 100. It also must not sit above the settlement pin: one LLM reading
 * snippets is weaker evidence than a pinned settlement. These are therefore the pin's
 * own values.
 */
export const GUESS_PERCENT_MIN = PIN_LOW
export const GUESS_PERCENT_MAX = PIN_HIGH

/** Rounded and clamped to [GUESS_PERCENT_MIN, GUESS_PERCENT_MAX]. Null (abstain) and non-finite values become null. */
export function clampGuessedProbability(p: number | null | undefined): number | null {
  if (p == null || !Number.isFinite(p)) return null
  return Math.min(GUESS_PERCENT_MAX, Math.max(GUESS_PERCENT_MIN, Math.round(p)))
}

export async function guessChances(
  claimText: string,
  detailsText: string,
  articles: Array<{ title: string; source: string; snippet: string }>,
  marketProbability?: number | null,
): Promise<{ probability: number | null; reasoning: string }> {
  // Explicit prior alongside the articles, never in place of them — same
  // "one signal among the sources" framing generateExpressPrediction uses.
  const marketPriorBlock = marketProbability != null
    ? `[Market Prior]\nA linked prediction market currently prices this at ${marketProbability}% likely (YES). Treat this as one signal among the sources below, not a substitute for reading them.\n\n`
    : ''

  const articlesText = marketPriorBlock + articles
    .map((article, i) => `
[Article ${i + 1}]
Title: ${article.title}
Source: ${article.source}
Snippet: ${article.snippet}
`).join('\n')

  const template = await getPromptTemplate('guess-chances')
  const prompt = fillPrompt(template, {
    claimText,
    detailsText,
    articlesText,
  })

  try {
    const result = await llmService.generateContent({
      ...forStage('guess_chances'),
      prompt,
      schema: guessChancesSchema,
    })
    const parsed = JSON.parse(result.text) as { probability: number | null; reasoning: string }
    return { ...parsed, probability: clampGuessedProbability(parsed.probability) }
  } catch (error) {
    log.error({ err: error }, 'Failed to guess chances')
    throw error
  }
}

/**
 * Extract the first http(s) URL appearing anywhere in a string, or null.
 * Lets a source link pasted alongside free text ("<claim> https://site/article")
 * still be honored as the forecast's news anchor. Trailing sentence punctuation
 * and closing brackets/quotes that commonly abut a URL in prose are trimmed.
 */
export function extractFirstUrl(input: string): string | null {
  const match = input.match(/https?:\/\/[^\s<>"'`)\]}]+/i)
  if (!match) return null
  return match[0].replace(/[.,;:!?]+$/, '')
}

export function extractDomainFromUrl(url: string): string {
  try {
    const domain = new URL(url).hostname
    return domain.replace('www.', '')
  } catch {
    return 'Unknown'
  }
}

/**
 * Replace ISO 8601 timestamps (e.g. "2026-12-31T23:59:59Z") in a string
 * with a human-readable format like "December 31, 2026".
 * Uses the date portion of the ISO string directly to avoid timezone shifts.
 */
export function humanizeISODates(text: string): string {
  const MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ]

  // Matches ISO 8601 date-time strings like 2026-12-31T23:59:59Z or 2026-12-31T23:59:59.000Z
  return text.replace(
    /(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g,
    (_match, year: string, month: string, day: string) => {
      const monthIndex = parseInt(month, 10) - 1
      if (monthIndex < 0 || monthIndex > 11) return _match
      return `${MONTHS[monthIndex]} ${parseInt(day, 10)}, ${year}`
    }
  )
}
