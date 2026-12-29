import { ClaimArchetype, ClaimDirection } from '@prisma/client'
import { createLogger } from '@/lib/logger'
import { withBaseRate } from './base-rate'
import { withQuestionQuantity } from './question-quantity'
import {
  getOracleBaseUrl,
  getOracleConfig,
  oracleFetch,
  logOracleCall,
  type OracleCallMeta,
  type OracleTokenUsage,
} from '@/lib/services/oracleClient'
import {
  parseAuthorShadowResponse,
  parseExpertResolutionsResponse,
  parseOracleForecastResponse,
  parseOracleHealthResponse,
  parseOracleLeaderboardResponse,
} from '@/lib/services/upstream-schemas'

export { recordOraculFallback } from '@/lib/services/oracleClient'

const log = createLogger('oracle')

/** Accepted leading components of retro's `/health` `version`. Compared against
 *  the LEADING component only, not a string prefix — a literal '0.1' prefix check
 *  broke silently the moment retro passed 0.2.0 (daatan#1563).
 *
 *  Generation-based versioning (umbrella Daatan/retro#742): retro reports 1.4.x
 *  for the live v1 engine; 1.5.x / 2.x are reserved for the Oracle 1.5 programme
 *  and the graph engine and each flip is an explicit decision that lands here
 *  first. The transitional '0' (daatan#1668) was dropped in daatan#1673 once
 *  retro#745 put 1.4.0 on the box. Response-shape compatibility is gated on
 *  `provenance.schema_version`, not on this number. */
const EXPECTED_API_MAJOR_VERSIONS = ['1']

/**
 * Default Oracul budget: server-to-server and background callers (the news-indexer
 * push route, the retry sweep). A client budget must be strictly LARGER than the
 * server budget it waits on, and retro does not cancel on client disconnect —
 * `_run_forecast_inner` runs to completion and writes into `forecast_cache`. Aborting
 * early therefore saves nothing: we pay for the extraction, discard the answer, and
 * label the row a failure.
 *
 * Derived from retro's OWN server-side `phase=total` log (Oracul box
 * i-00ac444b94c5ff9b2, n=17,006 over 93 days), NOT from daatan's numbers — those are
 * censored by this very timeout and cannot show what they truncate. On the push path
 * (`provider=caller`, n=13,688):
 *
 *   all-time   p50 7.8s · p95 23.1s · p99 25.0s   >12s 17.31%  >30s 0.32%
 *   last 7d    p50 5.7s · p95 12.4s · p99 25.0s   >12s  5.59%  >30s 0.00%  max 25.6s
 *
 * The knee just above 25s was retro's `per_article_timeout_seconds = 25`; its declared
 * `forecast_timeout_seconds = 90` had fired exactly once in those 93 days, so 90 was
 * the wrong number to size against. 30s cleared that clamp with headroom and covered
 * 99.7% of all-time / 100% of the last 7 days — AT THE TIME.
 *
 * What the old 12s cost: 2,106 ERROR/`timeout` rows at a mean of 12,002ms in 30 days of
 * prod `oracle_call_logs` — 15.3% of all news-indexer forecasts — with a 2,236-row spike
 * in the [12000,12183] bucket against 673 in [11000,11999]. That is right-censoring, not
 * failure: the work completed on retro's side. See daatan#1254.
 *
 * retro#760 (2026-08-30) raised `per_article_timeout_seconds` 25 -> 35 after the v11
 * extractor (#697/#759) started losing whole batches to the old 25s clamp; retro's own
 * PR notes 35s "keeps primary + relaxed retry inside the 90s forecast budget." The knee
 * this constant was sized against moved with it, so 30s now clips exactly what it was
 * built to clear. Confirmed against prod `oracle_call_logs` (5d, `source=context-update`,
 * background/no-userId): OK calls already ran up to a right-censored 29.0s (p95 23.6s,
 * n=31), while 283 of the 380 background calls in that window landed ERROR at ~30.0s —
 * an 83% timeout rate on the dominant (non-interactive) lane, up from the near-zero rate
 * this constant was tuned for. Re-applying the same margin (30s over a 25s clamp) to the
 * new 35s clamp gives 40s. This is a first-order correction, not a fresh derivation from
 * retro's server-side `phase=total` log — re-run that measurement (as in the block above)
 * next time this needs retuning.
 *
 * Callers that outlast this one must move with it: news-indexer's push client
 * (`matcher.PUSH_TIMEOUT_SECONDS`, 45s) wraps this whole route. 40s stays under that with
 * 5s of margin; do not raise this past ~40s without raising `PUSH_TIMEOUT_SECONDS` too.
 */
export const FORECAST_TIMEOUT_MS = 40_000

/**
 * Interactive budget: a user's request is blocked on the answer, so this stays short
 * and the caller falls back to the LLM instead of waiting. It is NOT the default —
 * a new background caller silently discarding completed work (the bug above, invisible
 * for months) is worse than a new interactive caller waiting too long (visible at once).
 *
 * Both current interactive callers race the Oracul against their own wall-clock budget,
 * so a longer Oracul wait would only be abandoned one level up: `forecasts/[id]/context`
 * races the whole estimation at `ESTIMATION_TIMEOUT_MS` (23s), and `express/guess`
 * answers a user typing a claim.
 *
 * 12s -> 19s (daatan#2033): after the Haiku 5.5 switch (retro#921) Oracul `/forecast`
 * p50 went 7.3 -> 12.9s (retro#1004), so 12s cut off the median call — on 2026-10-26 both
 * interactive calls for a new forecast timed out at ~12.0s while the background
 * `creation-estimate` call succeeded at 37.9s. 19s keeps interactive < bot (20s).
 */
export const INTERACTIVE_FORECAST_TIMEOUT_MS = 19_000

// Bot voting runs in a background cron (bots.yml, ~270s budget) where latency is
// not user-facing, so it tolerates a longer Oracul wait than the interactive
// paths. Consultations are sequential and capped per run (see voting.ts); that
// cap is lowered in step so cap × timeout stays within the run budget. Deliberately
// left at 20s rather than raised to FORECAST_TIMEOUT_MS: cap × timeout must stay
// inside the run budget, so raising it means lowering the cap in voting.ts too.
export const BOT_FORECAST_TIMEOUT_MS = 20_000
const HEALTH_TIMEOUT_MS = 5_000
/**
 * Maximum articles fetched per search query and passed to the oracle for forecasting.
 * Used by: context/route.ts, expressPrediction.ts, and the /forecast max_articles param.
 * To change the budget for all these callers, edit this one value.
 */
export const DEFAULT_MAX_ARTICLES = 15

export interface ArticleInput {
  url: string
  title: string
  snippet: string
  source?: string
  publishedDate?: string
  /** Pre-fetched article body. The Oracul's `ArticleInput.text` — "if omitted, oracle fetches
   *  via trafilatura" — has been wired to its extractor from the start and was never populated
   *  by anything: only 1.5% of its 88,033 article reads were pre-fetched, and 19.0% fell through
   *  to `return fallback`, i.e. the extractor running over title+snippet (~215 chars) instead of
   *  a body news-indexer already holds in S3. ~50% on `t.me`; `lemonde.fr` 100% and `aa.com.tr`
   *  99.8% degraded — publishers that serve the text at ingest and then block a re-fetch.
   *  Degraded articles yield 2.9× fewer claims, so the article-level scalars every lane reduces
   *  from are computed off one sentence.
   *
   *  Only the news-indexer push path fills this (news-indexer#201); search-derived articles have
   *  no archived body to offer. Absent ⇒ the Oracul fetches the origin, exactly as today. */
  text?: string
  /** The article's language (short tag, e.g. ISO 639-1 "he", "ru"). news-indexer knows it
   *  per-source (sources.yaml / telegram config) but never sent it, so the Oracul stances raw
   *  Hebrew/Russian with English prompts and no signal about the input language (daatan#1290).
   *  Forwarded on the wire as `language`; retro's ArticleInput ignores unknown fields until
   *  retro#417 adds it, so sending it now is inert there and safe. */
  language?: string
  /** Gatekeeper verdict news-indexer already computed for this article (its POST /relevance
   *  result). When both are set AND the Oracul's reuse_supplied_relevance flag is on, the Oracul
   *  reuses them instead of re-judging (kills the double-judge; see MATCHING_ARCHITECTURE.md §3).
   *  Only the trigger article carries a verdict; both together or neither. */
  relevance?: number | null
  isPrediction?: boolean | null
}

/** Stored claim metadata, as read off `Prediction`. Optional on every
 *  Oracul call site — retro's direction guard (#244) is fail-open without it.
 *  `claimCreatedAt`/`claimArchetype` bound the settlement window on retro's
 *  side (a 'scheduled' claim can't be settled by an event predating its own
 *  creation — an earlier instance of the recurring event); fail-open too.
 *  `resolutionRules` is not temporal — it tells the extractor what the question
 *  actually means (retro#353), e.g. that only an official announcement counts. */
export interface ClaimMeta {
  claimDirection?: ClaimDirection | null
  claimDeadline?: Date | null
  claimCreatedAt?: Date | null
  claimArchetype?: ClaimArchetype | null
  resolutionRules?: string | null
}

/** Map to retro's `ForecastRequest.claim_direction` — a strict
 *  `Literal["arrival", "survival"]`. NONE/null must be omitted entirely, not
 *  sent as the literal string "none": retro 422s on any other value. Same
 *  mapping `PoolAggregateRequest.claim_direction` expects (see evidence-pool.ts). */
export function claimDirectionParam(direction: ClaimDirection | null | undefined): 'arrival' | 'survival' | undefined {
  if (direction === ClaimDirection.ARRIVAL) return 'arrival'
  if (direction === ClaimDirection.SURVIVAL) return 'survival'
  return undefined
}

/** Map to retro's `claim_archetype` — a strict lowercase
 *  `Literal["scheduled", "diffuse", "threshold", "none"]`. Unclassified (null)
 *  must be omitted entirely, same contract as `claimDirectionParam`. */
export function claimArchetypeParam(
  archetype: ClaimArchetype | null | undefined,
): 'scheduled' | 'diffuse' | 'threshold' | 'none' | undefined {
  if (archetype === ClaimArchetype.SCHEDULED) return 'scheduled'
  if (archetype === ClaimArchetype.DIFFUSE) return 'diffuse'
  if (archetype === ClaimArchetype.THRESHOLD) return 'threshold'
  if (archetype === ClaimArchetype.NONE) return 'none'
  return undefined
}

/** Per-source signal returned by the Oracul's /forecast endpoint. */
/** One extracted claim as the Oracul emits it (retro's `ClaimDetail`, retro#364) —
 *  the per-claim layer every article-level scalar on `OracleSource` is a reduction
 *  OF. Values are post-resolution: the numbers retro's fusion actually consumed,
 *  so the article-level scalars stay derivable from them.
 *
 *  Stored verbatim on the evidence-pool row (`claimsDetail`, daatan#1235).
 *  Nothing in daatan computes on it yet, and it is never sent back to
 *  `/pool/aggregate` — the estimator keeps its eight-scalar whitelist. */
// A `type` alias, not an `interface`, on purpose: interfaces have no implicit
// index signature, so an interface-typed field would make the whole
// `EnrichedOracleSource` un-assignable to Prisma's `InputJsonValue` — and that
// snapshot is written to a Json column (`ContextSnapshot.oracleSnapshot`).
export type OracleClaimDetail = {
  /** One-sentence neutral summary of the claim. */
  claim: string
  /** The article's verbatim sentence(s) behind the claim, so a persisted claim
   *  stands alone and stays auditable later. */
  quote?: string | null
  /** This claim's own stance [-1, 1]. */
  stance: number
  /** This claim's own certainty [0, 1] — its weight in the within-article mean. */
  certainty: number
  /** Multiplies certainty in the within-article reduction; null ⇒ a neutral 1.0. */
  specificity?: number | null
  /** binary | continuous | range | trend. */
  prediction_type?: string | null
  /** EXPERIMENTAL shadow (retro#686): does the claim report the standing SITUATION
   *  (`level`) or a MOVEMENT in it (`change`)? Nothing in the estimate reads it. */
  report_kind?: 'level' | 'change' | null
  /** This claim's OWN evidence class — the article-level field is only the most
   *  common one, so mixed-class articles are unattributable above this layer. */
  evidence_class?: 'reported_fact' | 'cited_probability' | 'cited_share' | 'reporting' | 'opinion' | null
  /** An explicit modeled/poll/market probability [0,1] cited for the event. */
  quantitative_estimate?: number | null
  /** The extractor's settlement flag for THIS claim — a lower bar than the
   *  article-level `settled`, which additionally requires settlement grade. */
  settled?: boolean | null
  /** ISO date the article gives for the event itself (or the foreclosing event). */
  event_date?: string | null
  /** This claim's fact-lane value [-1, 1], already precursor-capped in retro. */
  fact_signal?: number | null
  /** Per-claim fact facets. The article-level equivalents ride from the single
   *  dominant claim only, which is why an over-cap interested-party claim diluted
   *  by in-contract siblings is invisible above this layer (retro#378). */
  event_actors?: string | null
  event_target?: string | null
  is_occurrence?: boolean | null
  verified?: boolean | null
  /** Whether THIS claim's fact ANNOUNCES the event, DENIES it, or is NEITHER
   *  (retro#354 D2a). Per-claim: `OracleSource.facet` is the dominant claim's only. */
  facet?: 'announcement' | 'denial' | 'neither' | null
  /** EXPERIMENTAL shadow (retro#681): the extractor's confidence in its OWN reading
   *  of this claim, as against `certainty`, which is the SOURCE's confidence in the
   *  claim. `trap` is the informative half — it names which known misreading applied,
   *  and it is null far more often than `level` is. */
  reader_confidence?: { level: 'high' | 'medium' | 'low'; trap?: string | null } | null
  /** EXPERIMENTAL shadow (retro#683): the number this claim reports about the event,
   *  with the relation the ARTICLE asserts about it — never whether it satisfies the
   *  question, which retro decides in code. Render what is stored and do NOT normalise:
   *  the same figure comes back as `452 / "thousand active US Army personnel"` and as
   *  `452000 / "active US Army personnel"`, both obeying the field description, and
   *  folding one into the other would invent a precision the article did not give. */
  quantity?: {
    value: number
    unit: string
    comparator: '=' | '<' | '<=' | '>' | '>=' | 'between'
    value_hi?: number | null
    as_of?: string | null
  } | null
  /** EXPERIMENTAL shadow (retro#763): what this claim's position RESTS ON — the reason,
   *  not the direction. `kind` is a closed pick (an event, an authority's statement, a
   *  market or poll number, an expert inference, a historical base rate, the writer's own
   *  assertion); `basis` is the short phrase naming it, and is the half that lets two
   *  "authority_asserted" claims be recognised as the SAME statement. Not `evidence_class`:
   *  that is the route the information took, this is what was seen. Renamed from
   *  `observed_milestone`/`official_statement`/etc. in v12d — the old names collided
   *  lexically with `evidence_class` and leaked into it on the live rater. */
  grounds?: {
    kind:
      | 'event_observed'
      | 'authority_asserted'
      | 'market_or_poll_number'
      | 'expert_inference'
      | 'historical_base_rate'
      | 'writer_assertion'
    basis?: string | null
  } | null
}

export interface OracleSource {
  source_id: string
  source_name: string
  url: string
  /** Stance in [-1, 1]: positive = supports YES, negative = supports NO. */
  stance: number
  /** Certainty in [0, 1]: how confident this source is. */
  certainty: number
  /** Credibility weight from the leaderboard; 1.0 = neutral. */
  credibility_weight: number
  claims: string[]
  /** The Oracul's date for the article (YYYY-MM-DD); drives `recency_weight`. */
  published_date?: string | null
  /** Time-decay factor of this source's pooling weight, relative to the request's as-of date. */
  recency_weight?: number | null
  /** True when this source reports the event's outcome as an accomplished fact. */
  settled?: boolean | null
  /** Explicit modeled/poll/market probability this source cited for the event
   *  itself, if any (retro's cited_probability evidence class). */
  quantitative_estimate?: number | null
  /** This source's resolved evidence_class weight (retro S2 cutover) — the
   *  `class_weight[evidence_class]`/certainty-fallback value. */
  evidence_weight?: number | null
  /** Graded topic relevance [0,1] from the gatekeeper; its square multiplies
   *  this source's aggregation weight (Layer C of retro's weight formula). */
  relevance_score?: number | null
  /** This article's most common evidence_class among its extracted claims
   *  (retro #255) — used by the credibility feedback loop to exclude
   *  opinion-class articles from the resolution-outcome signal. */
  evidence_class?: 'reported_fact' | 'cited_probability' | 'cited_share' | 'reporting' | 'opinion' | null
  /** When settled: the ISO date anchoring the settlement (retro #291) — the
   *  outcome's occurrence for a positive settlement, the foreclosing event for
   *  a negative one; null when legitimately undated (post-deadline expiry).
   *  Persisted next to `settled` so pool recomputes can re-validate the vote. */
  settlement_event_date?: string | null
  /** The byline author's OWN directional forecast of the event (retro #308/#309):
   *  +1 the author expects it to happen, -1 they expect it will NOT, 0 they weigh
   *  both sides; null when the author only reports facts. Deliberately SEPARATE
   *  from `stance`/the estimate — carried only for daatan's author-scoring lane;
   *  nothing in the Oracul's aggregation reads it. */
  author_lean?: number | null
  /** How firmly the author commits to `author_lean` [0,1]; null when it is null. */
  author_lean_certainty?: number | null
  /** What THIS ARTICLE reports that most OTHERS expect for the event (retro#686,
   *  extractor v8) — article-level, which is why it rides beside `author_lean`:
   *  that is what the byline thinks, this is what the byline says everyone else
   *  thinks. Consumer is Phase 3 S2's shared-information detector — the GAP
   *  between a source's stated consensus and the pool is the shared component
   *  (Palley & Satopää 2023). Nothing in the Oracul's aggregation reads it. */
  consensus_view?: 'expects_yes' | 'expects_no' | 'divided' | null
  /** The FACT-lane counterpart of `stance` (retro #313, Phase 2 un-fusing): what
   *  the REPORTED FACTS alone imply about the event [-1,1], un-fused from author
   *  assertion/framing — a claim-weighted MEAN over the article's fact-bearing
   *  claims (same reduction as `stance`). null on pure opinion. Deliberately
   *  SEPARATE from the estimate: carried only for daatan persistence + the offline
   *  backtest; nothing in the Oracul's aggregation reads it. */
  fact_signal?: number | null
  /** WHO acts in the fact behind `fact_signal`, from the dominant (max |fact_signal|)
   *  claim — for the estimator's actor-pair (dyad) check. null when `fact_signal` is. */
  event_actors?: string | null
  /** The TARGET of the action in the fact behind `fact_signal`, from the dominant
   *  claim; with `event_actors` this is the fact's dyad. null when `fact_signal` is. */
  event_target?: string | null
  /** true when the dominant fact IS the event itself (or its definitive outcome),
   *  false when only a precursor/precondition/escalation. null when `fact_signal` is. */
  is_occurrence?: boolean | null
  /** true when the dominant fact is independently reported, false when only claimed
   *  by an interested party. null when `fact_signal` is. */
  verified?: boolean | null
  /** Whether the dominant fact ANNOUNCES the event happening/happened, DENIES it
   *  will/did, or is NEITHER (retro#354 D2a) — from the dominant claim. null when
   *  `fact_signal` is. */
  facet?: 'announcement' | 'denial' | 'neither' | null
  /** The article's claims with their per-claim fields intact (retro#364) — the layer
   *  every scalar above is a reduction of. Same order as `claims`, except that
   *  `claims` drops empty summaries while this does not. Persisted as-is
   *  (daatan#1235); nothing in the estimate reads it. */
  claims_detail?: OracleClaimDetail[] | null
}

/** Full response from POST /forecast. */
export interface OracleForecastResponse {
  question: string
  /** Aggregated stance in [-1, 1]. Map to [0, 1] probability via (mean+1)/2. */
  mean: number
  std: number
  ci_low: number
  ci_high: number
  articles_used: number
  sources: OracleSource[]
  /** True if the Oracul couldn't produce a real forecast (stub response). */
  placeholder: boolean
  /** True when the Oracul ran but had no usable articles (mean/ci are not a real estimate). */
  insufficient_data?: boolean
  /** Why the Oracul couldn't answer; see the failure-reason vocabulary on OracleCallLog. */
  reason?: string
  /** Search provider that served the underlying article search (retro /forecast & /search; may be 'caller'/'search_cache'/'none'). */
  provider?: string
  /** Ordered search fallback chain retro tried, in order. */
  provider_chain?: string[]
  /** True when enough independent sources report the event's outcome as an
   *  accomplished fact: mean/ci are pinned near the boundary and the forecast
   *  is a resolution candidate. */
  settled?: boolean
  /** LLM token usage for this call (docs#57 item 3); nullable/omitted until the
   *  retro side that reports it is deployed, or when usage is unknown. */
  token_usage?: OracleTokenUsage | null
  /** The per-article relevance bar in force for THIS run (retro#393/#394,
   *  forecast_relevance_bar); 0.0 means no bar was applied, /forecast's
   *  historical behaviour. Response-level, not per-source — every source in
   *  this batch was judged under the same bar. Omitted on `/pool/aggregate`,
   *  which never re-judges anything. */
  relevance_bar?: number | null
  /**
   * Per-article outcome histogram for THIS run: which pipeline stage each
   * candidate article ended at. retro populates it on both the empty and the
   * success path (`ForecastResponse.outcome_counts`); keys are stage labels —
   * `gate_rejected`, `gate_error`, `empty_text`, `extract_error`,
   * `unhandled_error`, `ok`, … — and retro is free to add more, so treat this
   * as an open-ended map rather than a closed enum.
   *
   * This is the response-level answer to "why is the pool thin?" that
   * `reason` only summarises: `reason: 'no_usable_predictions'` says the
   * extractor produced nothing, but only the histogram distinguishes "the
   * gatekeeper rejected all 8" from "6 fetches came back empty and the other
   * 2 errored". Response-level, not per-source: it counts articles that never
   * became a source at all, which is exactly the population no per-source
   * field can describe.
   */
  outcome_counts?: Record<string, number> | null
  /** Floored, credibility/evidence-class/recency/relevance-weighted voting
   *  mass this pool carried (retro#458 Phase 2). 0.0 on an insufficient-data
   *  response. */
  evidence_mass?: number | null
  /** Kish's effective sample size of the voting weights — exactly
   *  `articles_used` for equal weights, shrinking toward 1 as one row
   *  dominates the pool (retro#458 Phase 2). 0.0 on an insufficient-data
   *  response. */
  n_eff?: number | null
  /** `evidence_mass` recomputed with recency decay switched off — how much
   *  this pool would weigh if nothing had aged; always >= `evidence_mass`
   *  (retro#458 Phase 2). 0.0 on an insufficient-data response. */
  age_adjusted_mass?: number | null
  /**
   * Provenance envelope (retro's `Provenance`, api/src/forecast_api/models.py).
   * `models` (daatan#1604/retro#627) was the first field read off it: null on a
   * pool recompute (no LLM call ran), populated on a live extraction. daatan#1617
   * adds the rest of the envelope as plumbing for the paired v1/v2 scoring plan
   * (`Daatan/docs planning/oracle-2-relations-graph.md` §8/§9) — nothing reads
   * `engine`/`schema_version`/`method` yet beyond persisting them.
   * `inputs`/`upstream` are v2-only (populated when v2 calls v1) and are not
   * declared here; daatan doesn't call v2 (gated on M4/daatan#1558), so they
   * would always be absent/empty on every response daatan actually receives.
   * Absent entirely on a response built before this envelope existed.
   */
  provenance?: {
    /** Gate on this, not `/version`'s free-form semver — retro has not reached
     *  a 1.0 release and bumps that string on any change. */
    schema_version?: string | null
    /** Which engine produced this result. Always 'v1' from daatan's perspective
     *  today — daatan never calls a v2 endpoint. */
    engine?: 'v1' | 'v2' | null
    /** How this result was produced: a live `/forecast` run, a `/pool/aggregate`
     *  read, a propagated (unresolved but reasoned) value, or a logical
     *  (rule-derived) one. */
    method?: 'live' | 'pool' | 'propagated' | 'logical' | null
    models?: OracleProvenanceModels | null
    /** Which Oracul BUILD produced this result (retro#593) — persisted per pool
     *  row as `oracleVersion`/`oracleGitSha` (daatan#1669) so a harvest can be
     *  sliced by build, not just by prompt version. */
    oracle?: OracleProvenanceOracle | null
  } | null
}

/** Mirrors retro's ProvenanceOracle (api/src/forecast_api/models.py). `version`
 *  is `/version`'s `{base}+build.{n}`; `git_sha` the deployed commit. */
export interface OracleProvenanceOracle {
  version?: string | null
  git_sha?: string | null
  built_at?: string | null
}

/** Mirrors retro's ProvenanceModels (api/src/forecast_api/models.py) — which
 *  model/prompt did the gatekeeper/extractor work, when an LLM call was
 *  involved (daatan#1604/retro#627). */
export interface OracleProvenanceModels {
  gatekeeper?: string | null
  extractor?: string | null
  gatekeeper_prompt_version?: string | null
  gatekeeper_prompt_hash?: string | null
  extractor_prompt_version?: string | null
  extractor_prompt_hash?: string | null
}

/**
 * WHY `forecast` came back null. Six distinct situations used to be indistinguishable
 * on the evidence-pool row, all stamped `oracle_null` (daatan#1231): 73% of the 200
 * most recent pool fetches (2026-07-31) carried that one string, and the real cause
 * survived only in `OracleCallLog.failureReason` — which the retry sweep never reads.
 *
 * They are not the same fact and they do not deserve the same retry:
 * - `oracle_abstain` — the Oracul RAN and deliberately declined (`insufficient_data`),
 *   most often the gatekeeper rejecting every article. Re-asking with identical input
 *   buys the same answer.
 * - `oracle_timeout` / `oracle_network` — we never got an answer. Worth retrying, but
 *   note what a timeout does NOT mean: retro does not cancel, so the forecast it was
 *   computing still finished. Until daatan#1254 this budget was 12s against a server
 *   whose p99 is 25s, and 15.3% of news-indexer forecasts were recorded as failures at
 *   exactly 12,002ms — a real share of what looked like "the extractor produced
 *   nothing" was pure latency. Now 40s (`FORECAST_TIMEOUT_MS`); expect this class to shrink sharply.
 * - `oracle_http` — retro answered non-OK, or answered 2xx with a body that fails the shape
 *   check (`upstream-schemas.ts`, daatan#2386). Worth retrying; a 4xx repeatedly is a bug.
 * - `oracle_unconfigured` — no Oracul URL/key here. Says nothing about the article.
 * - `oracle_placeholder` — retro returned its stub response.
 * - `oracle_no_articles` — ran, but no usable mean / zero articles used.
 *
 * Retry POLICY per class is deliberately NOT changed here — see daatan#1232. This
 * only makes the cause visible on the row, which is the precondition for that work
 * and for measuring whether any funnel fix helped at all.
 */
export type OracleFailureClass =
  | 'oracle_abstain'
  | 'oracle_timeout'
  | 'oracle_network'
  | 'oracle_http'
  | 'oracle_unconfigured'
  | 'oracle_placeholder'
  | 'oracle_no_articles'

/**
 * Every reason that means "a run happened (or was attempted) and produced no
 * estimate" — the split-out descendants of the old single `oracle_null`, plus
 * `oracle_null` itself for rows written before the split.
 *
 * Consumers must match on this SET, never on the literal `'oracle_null'`. The
 * second-strike rule in `pool-retry.ts` did exactly that, so without this a
 * freshly-classified row would never reach `oracle_null_final` and the daily
 * sweep would re-drive it forever.
 */
export const ORACLE_NULL_REASONS: readonly string[] = [
  'oracle_null',
  'oracle_abstain',
  'oracle_timeout',
  'oracle_network',
  'oracle_http',
  'oracle_unconfigured',
  'oracle_placeholder',
  'oracle_no_articles',
]

/**
 * The subset of {@link ORACLE_NULL_REASONS} that says something about the ARTICLES
 * rather than about the wire: the Oracul received them, ran, and produced no
 * estimate anyway. Only these justify retiring a row (daatan#1253).
 *
 * Everything excluded here is a fact about us, not about the evidence:
 * `oracle_timeout` / `oracle_network` never got an answer at all (and retro does
 * not cancel, so the forecast probably completed after we hung up), `oracle_http`
 * is retro erroring, `oracle_unconfigured` means we never asked, and
 * `oracle_placeholder` is a stub. `oracle_null` is excluded too — it is the
 * pre-split string that CONFLATES all six causes, so a row carrying it has an
 * unknown cause, and "unknown" is not "attributable".
 *
 * Consequence worth knowing: pre-split rows can no longer reach
 * `oracle_null_final` through the sweep. They keep costing one Oracul look a day
 * until they earn a classified reason. That is the deliberate direction — an
 * extra look costs a fraction of a cent, a wrongly-retired article is lost
 * silently and forever.
 */
export const ATTRIBUTABLE_NULL_REASONS: readonly string[] = ['oracle_abstain', 'oracle_no_articles']

/**
 * The null classes where WE hung up (or the wire broke) on a run retro very likely
 * finished anyway — the exact opposite end of {@link ATTRIBUTABLE_NULL_REASONS}.
 *
 * retro does not cancel on client disconnect: `_run_forecast_inner` runs to
 * completion and `forecast_cache.set` stores the answer for `cache_ttl_seconds`
 * (3600). So a row carrying one of these has, with high probability, a finished
 * forecast sitting in retro's memory that we paid a Haiku 4.5 extraction for and
 * never read. Two things follow, and both live off this constant:
 *
 *  - **the label is not a verdict** (daatan#1261). `oracle_timeout` says nothing
 *    about the article, so it must not earn the 24h re-claim backoff that exists
 *    to stop us paying repeatedly for an article that genuinely always nulls. See
 *    `TRANSPORT_RECLAIM_BACKOFF_MS` in evidence-pool.ts.
 *  - **the work is recoverable** (daatan#1262). Re-asking with the IDENTICAL
 *    article set inside the TTL is served from `forecast_cache` at zero LLM cost.
 *    See `scheduleOraculReask` in oracle-backfill.ts.
 *
 * `oracle_http` and `oracle_unconfigured` are deliberately NOT here. They are also
 * facts about us rather than the article, but neither leaves a completed run behind
 * to collect: a 4xx/5xx means retro rejected or failed the request, and
 * unconfigured means we never sent one.
 */
export const TRANSPORT_NULL_REASONS: readonly OracleFailureClass[] = ['oracle_timeout', 'oracle_network']

/** True when `reason` names a run we never got an answer to, rather than a verdict
 *  about the articles. Accepts a raw `statusReason` string off a pool row. */
export function isTransportNullReason(reason: string | null | undefined): boolean {
  return reason != null && (TRANSPORT_NULL_REASONS as readonly string[]).includes(reason)
}

/** Result of {@link getOraculForecast}: the forecast (null when unusable) plus the
 *  id of the logged call, so a caller can attribute its LLM fallback to it. */
export interface OracleForecastResult {
  forecast: OracleForecastResponse | null
  logId: string | null
  /** True when the Oracul ran but deliberately abstained (insufficient_data): the
   *  evidence didn't bear on the claim. Distinct from `forecast: null` due to a
   *  transport error / not-configured. Callers should surface "insufficient
   *  evidence" rather than substituting an ungrounded estimate. */
  insufficientData?: boolean
  /** Why `forecast` is null — set on every null path, absent when a forecast came
   *  back. Callers stamp it onto the evidence-pool row so the cause survives where
   *  the retry sweep can see it. See {@link OracleFailureClass}. */
  failureClass?: OracleFailureClass
  /**
   * The run's per-article stage histogram, hoisted off the response so it
   * survives the null paths too (daatan#1457). `forecast` is null on exactly
   * the runs whose yield you most want to explain, so leaving this reachable
   * only via `forecast.outcome_counts` would keep it invisible in every case
   * that matters. Null when retro sent none (older builds, transport failures,
   * `oracle_unconfigured`) or when it sent an empty histogram.
   */
  outcomeCounts?: Record<string, number> | null
}

/**
 * Normalise a response's `outcome_counts` for logging: an absent or empty
 * histogram becomes null so the log line carries no `outcomeCounts` key at all
 * rather than a `{}` that reads like "zero articles at every stage".
 *
 * retro sends `{}` for real on the paths that never got as far as looking at an
 * article (no search results, a forecast-cache hit predating the field), and an
 * empty object is indistinguishable from a build too old to send one — neither
 * is a measurement, so neither should occupy a field.
 */
function outcomeCountsOf(data: OracleForecastResponse): Record<string, number> | null {
  const counts = data.outcome_counts
  if (!counts || Object.keys(counts).length === 0) return null
  return counts
}

/**
 * Map the Oracul's `reason` (EMPTY responses) onto the OracleCallLog vocabulary.
 * Retro's internal `timeout` is renamed to `oracle_timeout` so it never collides
 * with a daatan-side client/transport timeout. */
function emptyFailureReason(reason: string | undefined): string {
  if (!reason) return 'insufficient_data'
  return reason === 'timeout' ? 'oracle_timeout' : reason
}

/** Classify a thrown fetch error into a transport failure reason. AbortSignal.timeout()
 *  rejects with a `TimeoutError`; everything else is treated as a network failure. */
function transportFailureReason(err: unknown): 'timeout' | 'network' {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    ? 'timeout'
    : 'network'
}

export interface OracleHealthResponse {
  status: string
  version?: string
  leaderboard_sources?: number
}

/** One entry in the Oracul leaderboard. */
export interface OracleLeaderboardEntry {
  id: string
  name?: string
  skill_conservative?: number
  /** @deprecated renamed to skill_conservative */
  trueskill_conservative?: number
  elo?: number
  brier_score?: number
  [key: string]: unknown
}

/** Response from GET /leaderboard. */
export interface OracleLeaderboardResponse {
  sources: OracleLeaderboardEntry[]
  count: number
}

/** One (byline author, outlet) row in the author-shadow scoring board. Shadow scoring —
 *  informational track record only, never consumed by the live forecast. */
export interface OracleAuthorShadowEntry {
  id: string
  author: string
  /** retro writes `outlet or None`, so a byline scored with no outlet arrives as null. The shape
   *  check accepts it (one such row must not blank the board); `aggregateByOutlet` and the
   *  author-row path in `sourceLeaderboard.ts` both skip it (daatan#2407). */
  outlet_name: string | null
  brier_score: number
  skill_mu: number
  skill_sigma: number
  skill_conservative: number
  /** Log score vs a coin flip, summed over scored resolutions (daatan#2259, retro#1088). Absent
   *  on a board scored before retro shipped it, until the next ingest replays the board. */
  bits?: number
  predictions: number
  articles: number
}

/** Response from GET /leaderboard/author-shadow. */
export interface OracleAuthorShadowResponse {
  authors: OracleAuthorShadowEntry[]
  count: number
}

/**
 * Call the TruthMachine Oracle API and return the full forecast payload plus the
 * id of the logged call.
 *
 * `forecast` is `null` if the Oracul is not configured, returned a placeholder
 * response, had no usable articles, or failed for any reason (timeout,
 * non-OK status, network error). `logId` is the OracleCallLog row id (null when
 * unconfigured or the log write failed) so a caller that then takes the LLM
 * fallback can attribute it via {@link recordOraculFallback}. Never throws.
 */
export const getOraculForecast = async (
  question: string,
  options?: {
    articles?: ArticleInput[]
    timeoutMs?: number
    /** Opt-in litellm model-id override for retro's extractor stage (retro#654,
     *  `ForecastRequest.model`). Absent ⇒ retro's own configured default, exactly
     *  as today. Used to get a second opinion on one already-pooled article from a
     *  stronger model without reaching the gatekeeper or settlement paths, which
     *  retro deliberately keeps unaffected by this field. */
    model?: string
    /** retro#1077: answer as of this past date instead of today (a retro simulation,
     *  daatan#2217). The Oracul requires `articles` with it, already filtered to before
     *  this date: its own search is not date-bounded. Sent as `as_of: YYYY-MM-DD`. */
    asOf?: Date
  } & ClaimMeta,
  meta: OracleCallMeta = { source: 'other' },
): Promise<OracleForecastResult> => {
  const cfg = getOracleConfig()
  if (!cfg) {
    log.debug('Oracul not configured — skipping')
    return { forecast: null, logId: null, failureClass: 'oracle_unconfigured' }
  }

  // A past-dated run must not carry a rate that counts questions resolved after its date.
  const baseRate = options?.asOf ? {} : await withBaseRate(options?.claimArchetype)

  const t0 = Date.now()
  try {
    const res = await oracleFetch(cfg, '/forecast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question,
        max_articles: DEFAULT_MAX_ARTICLES,
        ...(options?.model ? { model: options.model } : {}),
        ...(options?.asOf ? { as_of: options.asOf.toISOString().slice(0, 10) } : {}),
        // Log correlation only (retro #273) — lets gate_reused log lines join
        // directly to a context_snapshots row instead of by timestamp.
        ...(meta.predictionId ? { prediction_id: meta.predictionId } : {}),
        // Arms retro #244's direction guard. Both fail-open on retro's side
        // when absent — omit rather than send a value it would 422 on (NONE
        // is not a valid claim_direction).
        ...(claimDirectionParam(options?.claimDirection)
          ? { claim_direction: claimDirectionParam(options?.claimDirection) }
          : {}),
        ...(options?.claimDeadline ? { claim_deadline: options.claimDeadline.toISOString() } : {}),
        // Settlement-window metadata (retro #291) — bounds which events may
        // settle the claim; fail-open on retro's side when absent.
        ...(options?.claimCreatedAt ? { claim_created_at: options.claimCreatedAt.toISOString() } : {}),
        ...(claimArchetypeParam(options?.claimArchetype)
          ? { claim_archetype: claimArchetypeParam(options?.claimArchetype) }
          : {}),
        // The question's numeric bar (daatan#2176). Log-only on retro's side
        // (confusion-flag rule 2); omitted unless THRESHOLD and parseable.
        ...withQuestionQuantity(question, options?.claimArchetype, meta.predictionId),
        ...baseRate,
        // What the question actually means (retro #353) — e.g. that only an
        // official announcement settles it. Omitted when the claim has no rules
        // rather than defaulted, so retro's cache key (retro#510) separates
        // rules-bearing from rules-less traffic instead of merging them.
        ...(options?.resolutionRules ? { resolution_criteria: options.resolutionRules } : {}),
        // Oracul's ArticleInput uses snake_case `published_date`; map from our
        // camelCase `publishedDate` so recency weighting on the Oracul side
        // actually receives the date (otherwise it's dropped and treated as now).
        ...(options?.articles?.length
          ? {
              articles: options.articles.map(a => ({
                url: a.url,
                title: a.title,
                snippet: a.snippet,
                source: a.source,
                published_date: a.publishedDate,
                // Skips the Oracul's own trafilatura fetch for this article. Omitted (not sent
                // as null) when we have no body: the Oracul branches on falsiness, so either
                // spelling works, but omitting keeps an un-archived article's payload
                // byte-identical to what it sends today.
                ...(a.text ? { text: a.text } : {}),
                // Language hint for the Oracul's gatekeeper/extractor prompts. retro's pydantic
                // ArticleInput has no `language` field yet and ignores extras (default
                // extra="ignore"), so this is inert on the wire until retro#417 lands.
                ...(a.language ? { language: a.language } : {}),
                // Reuse the caller-supplied gatekeeper verdict (both fields, or neither) so the
                // Oracul can skip re-judging — see ArticleInput. Inert until the Oracul's
                // reuse_supplied_relevance flag is on; absent → the Oracul judges as today.
                ...(a.relevance != null && a.isPrediction != null
                  ? { relevance: a.relevance, is_prediction: a.isPrediction }
                  : {}),
              })),
            }
          : {}),
      }),
      timeoutMs: options?.timeoutMs ?? FORECAST_TIMEOUT_MS,
    })

    if (!res.ok) {
      const errorBody = await res.text().catch(() => '(unreadable)')
      log.warn({ status: res.status, body: errorBody, durationMs: Date.now() - t0 }, 'Oracul returned non-OK status')
      const logId = await logOracleCall({ callType: 'FORECAST', status: 'ERROR', meta, durationMs: Date.now() - t0, httpStatus: res.status, query: question, failureReason: res.status >= 500 ? 'http_5xx' : 'http_4xx' })
      return { forecast: null, logId, failureClass: 'oracle_http' }
    }

    const data = parseOracleForecastResponse(await res.json())
    if (!data) {
      // A 2xx body daatan can't read (the field paths are logged). Classed with a non-OK
      // answer: the daily sweep retries it, but it is never re-asked at once (a deterministic
      // mismatch would only repeat) and never retires the row.
      const logId = await logOracleCall({ callType: 'FORECAST', status: 'ERROR', meta, durationMs: Date.now() - t0, httpStatus: res.status, query: question, failureReason: 'invalid_response' })
      return { forecast: null, logId, failureClass: 'oracle_http' }
    }
    const searchEngine = data.provider ?? data.provider_chain?.join(', ') ?? null
    // Which stage each candidate article died at (daatan#1457). Emitted on every
    // path below at INFO, not DEBUG: prod's pino level is `info`, so a debug-only
    // histogram would be a field we parse and then throw away on exactly the
    // deployment that needs it.
    const outcomeCounts = outcomeCountsOf(data)
    // Without these the histogram is unattributable: a CloudWatch line saying
    // "6 gate_rejected" is only actionable if you can tell which claim, and via
    // which workflow, produced it.
    const logCtx = { predictionId: meta.predictionId ?? null, source: meta.source }

    // The Oracul deliberately abstained: it ran but the evidence didn't bear on
    // the claim (off-topic, all-hedged, or too thin). Signal this distinctly so
    // the caller can show "insufficient evidence" instead of guessing a number.
    if (data.insufficient_data) {
      log.info({ ...logCtx, reason: data.reason, articlesUsed: data.articles_used, outcomeCounts }, 'Oracul abstained — insufficient evidence')
      const logId = await logOracleCall({ callType: 'FORECAST', status: 'EMPTY', meta, durationMs: Date.now() - t0, httpStatus: res.status, query: question, searchEngine, resultCount: data.articles_used, failureReason: emptyFailureReason(data.reason), tokenUsage: data.token_usage })
      return { forecast: null, logId, insufficientData: true, failureClass: 'oracle_abstain', outcomeCounts }
    }

    if (data.placeholder) {
      log.info({ ...logCtx, reason: data.reason, outcomeCounts }, 'Oracul returned placeholder response — no real forecast available')
      const logId = await logOracleCall({ callType: 'FORECAST', status: 'EMPTY', meta, durationMs: Date.now() - t0, httpStatus: res.status, query: question, searchEngine, failureReason: emptyFailureReason(data.reason), tokenUsage: data.token_usage })
      return { forecast: null, logId, failureClass: 'oracle_placeholder', outcomeCounts }
    }

    if (typeof data.mean !== 'number' || data.articles_used === 0) {
      log.info({ ...logCtx, articlesUsed: data.articles_used, reason: data.reason, outcomeCounts }, 'Oracul returned no usable articles')
      const logId = await logOracleCall({ callType: 'FORECAST', status: 'EMPTY', meta, durationMs: Date.now() - t0, httpStatus: res.status, query: question, searchEngine, resultCount: data.articles_used, failureReason: emptyFailureReason(data.reason), tokenUsage: data.token_usage })
      return { forecast: null, logId, failureClass: 'oracle_no_articles', outcomeCounts }
    }

    log.info(
      {
        ...logCtx,
        question: question.slice(0, 80),
        mean: data.mean,
        articlesUsed: data.articles_used,
        sources: data.sources.length,
        durationMs: Date.now() - t0,
        // Also on the success path: yield is ok/total, and a forecast built on
        // 2 of 20 candidates is the interesting case, not just an empty one.
        outcomeCounts,
      },
      'Oracul forecast',
    )
    const logId = await logOracleCall({ callType: 'FORECAST', status: 'OK', meta, durationMs: Date.now() - t0, httpStatus: res.status, query: question, searchEngine, resultCount: data.articles_used, tokenUsage: data.token_usage })
    return { forecast: data, logId, outcomeCounts }
  } catch (err) {
    log.warn({ err, durationMs: Date.now() - t0 }, 'Oracul request failed')
    // 12s client budget against retro's own 90s — an unknown share of what the pool
    // recorded as "the extractor produced nothing" was this line, and nothing on the
    // row said so (daatan#1231).
    const reason = transportFailureReason(err)
    const logId = await logOracleCall({ callType: 'FORECAST', status: 'ERROR', meta, durationMs: Date.now() - t0, query: question, failureReason: reason })
    return { forecast: null, logId, failureClass: reason === 'timeout' ? 'oracle_timeout' : 'oracle_network' }
  }
}

/**
 * Thin back-compat wrapper: returns just the scaled probability in [0, 1],
 * or null if the Oracul path wasn't usable. Prefer `getOraculForecast` when
 * you also want the sources, confidence interval, or the log id.
 */
export const getOraculProbability = async (
  question: string,
  meta: OracleCallMeta = { source: 'other' },
  options?: { timeoutMs?: number } & ClaimMeta,
): Promise<number | null> => {
  const { forecast } = await getOraculForecast(
    question,
    {
      timeoutMs: options?.timeoutMs,
      claimDirection: options?.claimDirection,
      claimDeadline: options?.claimDeadline,
      resolutionRules: options?.resolutionRules,
    },
    meta,
  )
  if (!forecast) return null
  return (forecast.mean + 1) / 2
}

/**
 * Fetch the live source credibility leaderboard from the Oracul API.
 *
 * The Oracul refreshes this from disk every N seconds, so the data is always
 * current without requiring a server redeploy.  Returns null if the Oracul is
 * not configured or the request fails.  Never throws.
 */
export const getOraculLeaderboard = async (
  meta: OracleCallMeta = { source: 'leaderboard' },
): Promise<OracleLeaderboardResponse | null> => {
  const cfg = getOracleConfig()
  if (!cfg) return null

  const t0 = Date.now()
  try {
    const res = await oracleFetch(cfg, '/leaderboard', { timeoutMs: HEALTH_TIMEOUT_MS })
    if (!res.ok) {
      void logOracleCall({ callType: 'LEADERBOARD', status: 'ERROR', meta, durationMs: Date.now() - t0, httpStatus: res.status })
      return null
    }
    const data = parseOracleLeaderboardResponse(await res.json())
    if (!data) {
      void logOracleCall({ callType: 'LEADERBOARD', status: 'ERROR', meta, durationMs: Date.now() - t0, httpStatus: res.status, failureReason: 'invalid_response' })
      return null
    }
    void logOracleCall({ callType: 'LEADERBOARD', status: 'OK', meta, durationMs: Date.now() - t0, httpStatus: res.status, resultCount: data.count })
    return data
  } catch {
    void logOracleCall({ callType: 'LEADERBOARD', status: 'ERROR', meta, durationMs: Date.now() - t0 })
    return null
  }
}

/**
 * Author-shadow scoring board: per (byline author, outlet) Brier + TrueSkill-style rating
 * computed from `author_lean` extractions, resolved against outcomes (retro PR #315). Shadow
 * scoring — informational only, never feeds the live forecast estimate.
 *
 * Returns null if the Oracul is not configured or the request fails. Never throws.
 */
export const getAuthorShadowLeaderboard = async (
  meta: OracleCallMeta = { source: 'source-leaderboard' },
  tag?: string,
): Promise<OracleAuthorShadowResponse | null> => {
  const cfg = getOracleConfig()
  if (!cfg) return null

  const t0 = Date.now()
  try {
    const res = await oracleFetch(cfg, `/leaderboard/author-shadow${tag ? `?tag=${encodeURIComponent(tag)}` : ''}`, {
      timeoutMs: HEALTH_TIMEOUT_MS,
    })
    if (!res.ok) {
      void logOracleCall({ callType: 'LEADERBOARD', status: 'ERROR', meta, durationMs: Date.now() - t0, httpStatus: res.status })
      return null
    }
    const data = parseAuthorShadowResponse(await res.json())
    if (!data) {
      void logOracleCall({ callType: 'LEADERBOARD', status: 'ERROR', meta, durationMs: Date.now() - t0, httpStatus: res.status, failureReason: 'invalid_response' })
      return null
    }
    void logOracleCall({ callType: 'LEADERBOARD', status: 'OK', meta, durationMs: Date.now() - t0, httpStatus: res.status, resultCount: data.count })
    return data
  } catch {
    void logOracleCall({ callType: 'LEADERBOARD', status: 'ERROR', meta, durationMs: Date.now() - t0 })
    return null
  }
}

export interface OracleExpertResolution {
  prediction_id: string
  outcome: boolean
  /** The experts as one forecaster: each byline's mean lean as (lean + 1) / 2, averaged over bylines. */
  experts_prob: number
  bylines: number
}

export interface OracleExpertResolutionsResponse {
  resolutions: OracleExpertResolution[]
  count: number
}

/**
 * Per-resolution experts probability from the author lane's ledger (retro#1094), for the
 * people / AI / experts board (#2266). It has to come from retro: the ledger keeps what each
 * push stored, and daatan's current pool has drifted from it.
 *
 * Returns null if the Oracul is not configured or the request fails. Never throws.
 */
export const getExpertResolutions = async (
  meta: OracleCallMeta = { source: 'leaderboard' },
): Promise<OracleExpertResolutionsResponse | null> => {
  const cfg = getOracleConfig()
  if (!cfg) return null

  const t0 = Date.now()
  try {
    const res = await oracleFetch(cfg, '/leaderboard/author-shadow/resolutions', { timeoutMs: HEALTH_TIMEOUT_MS })
    if (!res.ok) {
      void logOracleCall({ callType: 'LEADERBOARD', status: 'ERROR', meta, durationMs: Date.now() - t0, httpStatus: res.status })
      return null
    }
    const data = parseExpertResolutionsResponse(await res.json())
    if (!data) {
      void logOracleCall({ callType: 'LEADERBOARD', status: 'ERROR', meta, durationMs: Date.now() - t0, httpStatus: res.status, failureReason: 'invalid_response' })
      return null
    }
    void logOracleCall({ callType: 'LEADERBOARD', status: 'OK', meta, durationMs: Date.now() - t0, httpStatus: res.status, resultCount: data.count })
    return data
  } catch {
    void logOracleCall({ callType: 'LEADERBOARD', status: 'ERROR', meta, durationMs: Date.now() - t0 })
    return null
  }
}

/**
 * Check Oracul API health and version compatibility.
 * Returns true if Oracul is reachable and version-compatible.
 * Never throws.
 */
export const checkOracleHealth = async (
  meta: OracleCallMeta = { source: 'health-cron' },
): Promise<boolean> => {
  const baseUrl = getOracleBaseUrl()
  if (!baseUrl) return false

  const t0 = Date.now()
  try {
    const res = await fetch(`${baseUrl}/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    })
    if (!res.ok) {
      void logOracleCall({ callType: 'HEALTH', status: 'ERROR', meta, durationMs: Date.now() - t0, httpStatus: res.status })
      return false
    }

    const data = parseOracleHealthResponse(await res.json())
    if (!data) {
      void logOracleCall({ callType: 'HEALTH', status: 'ERROR', meta, durationMs: Date.now() - t0, httpStatus: res.status, failureReason: 'invalid_response' })
      return false
    }
    if (data.status !== 'ok') {
      void logOracleCall({ callType: 'HEALTH', status: 'EMPTY', meta, durationMs: Date.now() - t0, httpStatus: res.status })
      return false
    }

    if (data.version && !EXPECTED_API_MAJOR_VERSIONS.includes(data.version.split('.')[0])) {
      log.warn(
        { expectedMajors: EXPECTED_API_MAJOR_VERSIONS, actual: data.version },
        'Oracul API major version mismatch — falling back to LLM',
      )
      void logOracleCall({ callType: 'HEALTH', status: 'EMPTY', meta, durationMs: Date.now() - t0, httpStatus: res.status })
      return false
    }

    void logOracleCall({ callType: 'HEALTH', status: 'OK', meta, durationMs: Date.now() - t0, httpStatus: res.status })
    return true
  } catch {
    void logOracleCall({ callType: 'HEALTH', status: 'ERROR', meta, durationMs: Date.now() - t0 })
    return false
  }
}
