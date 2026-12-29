import { z } from 'zod'
import { createLogger } from '@/lib/logger'
import type {
  OracleAuthorShadowResponse,
  OracleExpertResolutionsResponse,
  OracleForecastResponse,
  OracleHealthResponse,
  OracleLeaderboardResponse,
} from '@/lib/services/oracle'
import type { IngestResolutionApiResponse, PoolAggregateApiResponse } from '@/lib/services/evidence-pool'
import type { NewsBeforeArticle, NewsIndexerUnresolveResponse } from '@/lib/services/news-indexer'

/**
 * Shape checks for what daatan reads off the Oracul and news-indexer (daatan#2386).
 *
 * Every response used to be a bare `res.json()` cast to a hand-mirrored interface, so a field
 * that drifted on the producer side surfaced as `undefined` arithmetic, a NaN, or a reader that
 * silently never fired (#2251: five weeks). A validator here checks only the fields daatan
 * computes or branches on, typed as the producer declares them (pydantic `Optional` arrives as
 * `null`, hence `.nullish()`), and leaves everything else alone:
 *
 * - **Validate, never transform.** On success the ORIGINAL value comes back, not zod's parse
 *   output, so a field no schema lists — a shadow field, `claims_detail`, a provenance key retro
 *   added last week — is carried exactly as before. Unknown keys never fail a check (no strict
 *   objects anywhere).
 * - **Closed enums are not checked.** `evidence_class`, `facet`, `consensus_view`… are persisted
 *   verbatim; checking them would turn a new retro enum member into an outage.
 * - **On mismatch** one structured warning (`event=upstream_shape_mismatch`, the endpoint and the
 *   first few field paths, never values) and the caller takes the error path it already had.
 *   Nothing here throws.
 *
 * Kept out of `oracle.ts`/`news-indexer.ts` on purpose: many tests mock those modules wholesale.
 */

const log = createLogger('upstream-shape')

/** A 1,000-row array can fail on every row; the first few paths say what drifted. */
const MAX_LOGGED_ISSUES = 5

const optNum = z.number().nullish()
const optStr = z.string().nullish()
const optBool = z.boolean().nullish()

/** True when `raw` carries what daatan reads from `endpoint`; logs the mismatch otherwise. */
function conforms(schema: z.ZodType, raw: unknown, endpoint: string): boolean {
  const result = schema.safeParse(raw)
  if (result.success) return true
  log.warn(
    {
      endpoint,
      issueCount: result.error.issues.length,
      issues: result.error.issues.slice(0, MAX_LOGGED_ISSUES).map((i) => ({
        path: i.path.map(String).join('.'),
        code: i.code,
        message: i.message,
      })),
    },
    'event=upstream_shape_mismatch',
  )
  return false
}

/**
 * Binds a schema to the documented interface it checks. `T` must extend the schema's output, so
 * a schema can never contradict the interface its callers are typed against; the interface stays
 * the documentation. The cast is the one place the validated value takes that type.
 */
function validator<T>() {
  return <S extends z.ZodType>(endpoint: string, schema: S & ([T] extends [z.output<S>] ? unknown : never)) =>
    (raw: unknown): T | null =>
      conforms(schema, raw, endpoint) ? (raw as T) : null
}

// ── Oracul ──────────────────────────────────────────────────────────────────

/** retro `SourceSignal`: the identity and the pooling inputs. The seven required fields are
 *  required there too; the per-claim layer and every shadow field ride unchecked. */
const oracleSourceSchema = z.object({
  source_id: z.string(),
  source_name: z.string(),
  url: z.string(),
  stance: z.number(),
  certainty: z.number(),
  credibility_weight: z.number(),
  claims: z.array(z.string()),
  published_date: optStr,
  recency_weight: optNum,
  relevance_score: optNum,
  evidence_weight: optNum,
  quantitative_estimate: optNum,
  settled: optBool,
  settlement_event_date: optStr,
})

/**
 * retro `ForecastResponse`. `mean` stays nullish on purpose: `getOraculForecast` already
 * classifies a response without a numeric mean (`oracle_no_articles`), and that branch keeps
 * owning the case. Flags retro defaults (`placeholder`, `insufficient_data`, `settled`) are
 * optional — the published example omits `placeholder` — and read as falsy, as before.
 */
const oracleForecastResponseSchema = z.object({
  mean: optNum,
  std: z.number(),
  ci_low: z.number(),
  ci_high: z.number(),
  articles_used: z.number(),
  sources: z.array(oracleSourceSchema),
  placeholder: optBool,
  insufficient_data: optBool,
  reason: optStr,
  provider: optStr,
  provider_chain: z.array(z.string()).nullish(),
  settled: optBool,
  relevance_bar: optNum,
  outcome_counts: z.record(z.string(), z.number()).nullish(),
  evidence_mass: optNum,
  n_eff: optNum,
  age_adjusted_mass: optNum,
  token_usage: z
    .object({
      prompt_tokens: optNum,
      completion_tokens: optNum,
      total_tokens: optNum,
      cache_read_tokens: optNum,
      cache_write_tokens: optNum,
    })
    .nullish(),
  provenance: z
    .object({
      schema_version: optStr,
      models: z
        .object({
          gatekeeper: optStr,
          extractor: optStr,
          gatekeeper_prompt_version: optStr,
          gatekeeper_prompt_hash: optStr,
          extractor_prompt_version: optStr,
          extractor_prompt_hash: optStr,
        })
        .nullish(),
      oracle: z.object({ version: optStr, git_sha: optStr, built_at: optStr }).nullish(),
    })
    .nullish(),
})

export const parseOracleForecastResponse = validator<OracleForecastResponse>()('oracle /forecast', oracleForecastResponseSchema)

/** retro `PoolAggregateResponse`, as `recomputeFromPool` maps it onto `PoolRecompute`. */
const poolAggregateResponseSchema = z.object({
  mean: z.number(),
  std: z.number(),
  ci_low: z.number(),
  ci_high: z.number(),
  articles_used: z.number(),
  settled: z.boolean().optional(),
  insufficient_data: z.boolean().optional(),
  reason: optStr,
  evidence_mass: optNum,
  n_eff: optNum,
  age_adjusted_mass: optNum,
  mean_evidence_age_days: optNum,
  unpinned_mean: optNum,
  unpinned_std: optNum,
  unpinned_ci_low: optNum,
  unpinned_ci_high: optNum,
  settlement_suppressed: z.boolean().nullish(),
  settlement_suppression_reason: optStr,
  credibility_weights: z.record(z.string(), z.number()).nullish(),
})

export const parsePoolAggregateResponse = validator<PoolAggregateApiResponse>()(
  'oracle /pool/aggregate',
  poolAggregateResponseSchema,
)

/** retro `IngestResolutionResponse`; daatan only logs it. */
export const parseIngestResolutionResponse = validator<IngestResolutionApiResponse>()(
  'oracle /leaderboard/ingest',
  z.object({ already_ingested: z.boolean(), sources_recorded: z.number(), author_signals_recorded: optNum }),
)

/** retro `UningestResolutionResponse`. daatan logs it and hands it back to the admin route as
 *  is, so the only thing it relies on is that it is an object. */
export const parseRetractResponse = validator<Record<string, unknown>>()(
  'oracle DELETE /leaderboard/ingest',
  z.record(z.string(), z.unknown()),
)

/** `GET /health` — read by the version gate. Both fields are compared, not dereferenced, so an
 *  absent one keeps meaning what it meant before (not ok / no version to gate on). */
export const parseOracleHealthResponse = validator<OracleHealthResponse>()(
  'oracle /health',
  z.object({ status: optStr, version: optStr }),
)

// The three leaderboard responses below leave `count` unchecked: it only goes on the call log,
// and a drifted log field must not blank a board.

/** `GET /leaderboard` — nothing reads its rows. */
export const parseOracleLeaderboardResponse = validator<OracleLeaderboardResponse>()(
  'oracle /leaderboard',
  z.object({ sources: z.array(z.unknown()) }),
)

/** `GET /leaderboard/author-shadow` rows as retro's `_score_author_board` writes them, minus the
 *  `skill_mu`/`skill_sigma` daatan never reads. `outlet_name` is `outlet or None` there: a byline
 *  with no outlet is a real row. */
export const parseAuthorShadowResponse = validator<OracleAuthorShadowResponse>()(
  'oracle /leaderboard/author-shadow',
  z.object({
    authors: z.array(
      z.object({
        id: z.string(),
        author: z.string(),
        outlet_name: optStr,
        brier_score: z.number(),
        skill_conservative: z.number(),
        bits: optNum,
        predictions: z.number(),
        articles: z.number(),
      }),
    ),
  }),
)

/** `GET /leaderboard/author-shadow/resolutions` — the versus board reads id + probability. */
export const parseExpertResolutionsResponse = validator<OracleExpertResolutionsResponse>()(
  'oracle /leaderboard/author-shadow/resolutions',
  z.object({
    resolutions: z.array(z.object({ prediction_id: z.string(), experts_prob: z.number() })),
  }),
)

// ── news-indexer ────────────────────────────────────────────────────────────

/** news-indexer `POST /unresolve`: the clamped sources are logged. */
export const parseNewsIndexerUnresolveResponse = validator<NewsIndexerUnresolveResponse>()(
  'news-indexer /unresolve',
  z.object({ clampedSources: z.array(z.string()) }),
)

/** news-indexer `POST /search/before` rows (`search_before.py`): title/snippet/source are
 *  `x or ""` there, so always strings; language/text may be null. */
export const parseNewsBeforeArticles = validator<NewsBeforeArticle[]>()(
  'news-indexer /search/before',
  z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      snippet: optStr,
      source: optStr,
      language: optStr,
      published_at: z.string(),
      similarity: z.number(),
      text: optStr,
    }),
  ),
)
