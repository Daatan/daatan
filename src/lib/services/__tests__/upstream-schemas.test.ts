import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockLog } = vi.hoisted(() => ({
  mockLog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('@/lib/logger', () => ({ createLogger: () => mockLog }))

import {
  parseAuthorShadowResponse,
  parseExpertResolutionsResponse,
  parseIngestResolutionResponse,
  parseNewsBeforeArticles,
  parseNewsIndexerUnresolveResponse,
  parseOracleForecastResponse,
  parseOracleHealthResponse,
  parseOracleLeaderboardResponse,
  parsePoolAggregateResponse,
  parseRetractResponse,
} from '../upstream-schemas'

// ── Fixtures ────────────────────────────────────────────────────────────────
// The Oracul API reference's published response examples, as given there.

const DOCS_FORECAST = {
  question: 'Will the Israeli coalition government collapse in 2025?',
  mean: 0.42,
  std: 0.18,
  ci_low: 0.14,
  ci_high: 0.7,
  articles_used: 4,
  confidence: 'medium',
  token_usage: {
    prompt_tokens: 41230,
    completion_tokens: 1874,
    total_tokens: 43104,
    cache_read_tokens: 35480,
    cache_write_tokens: 2210,
  },
  sources: [
    {
      source_id: 'haaretz',
      source_name: 'Haaretz',
      url: 'https://haaretz.com/...',
      stance: 0.6,
      certainty: 0.75,
      credibility_weight: 1.04,
      claims: ['Coalition crisis likely after Haredi draft bill fails'],
    },
  ],
}

const DOCS_POOL_AGGREGATE = {
  mean: 0.42,
  std: 0.18,
  ci_low: 0.14,
  ci_high: 0.7,
  articles_used: 4,
  confidence: 'medium',
  settled: false,
  insufficient_data: false,
  reason: null,
  settlement_suppressed: false,
  settlement_suppression_reason: null,
  settlement_votes_demoted: 0,
}

const DOCS_INGEST = { accepted: true, already_ingested: false, sources_recorded: 1, author_signals_recorded: 1 }
const DOCS_RETRACT = { feedback_removed: 1, settlement_pins_removed: 0, tags_removed: true }

const DOCS_HEALTH = {
  status: 'ok',
  version: '0.4.1+build.38912',
  build: 38912,
  git_sha: 'c335796afb3e25158c12a965dc05ac71b2e65346',
  git_branch: 'main',
  built_at: '2026-08-29T18:23:54Z',
  leaderboard_sources: 27,
  cache: { enabled: true, hits: 812, misses: 96, stores: 96, evictions: 4, size: 92 },
  batch_loop: {
    last_cycle_at: '2026-10-21T08:12:03Z',
    last_cycle_ok_at: '2026-10-21T08:12:03Z',
    last_cycle_ok: true,
    head: '9c528324ce...',
    oldest_unpushed_at: null,
    cells: { done: 1354, no_predictions: 655, failed: 0, pending: 0 },
  },
}

const DOCS_LEADERBOARD = {
  sources: [
    {
      id: 'haaretz',
      name: 'Haaretz',
      skill_mu: 26.3,
      skill_sigma: 7.8,
      skill_conservative: 2.9,
      elo: 1247.0,
      brier_score: 0.2134,
      accuracy: 0.61,
      predictions: 47,
      events: 31,
    },
  ],
  count: 27,
  snapshot_date: '2026-03-28',
}

const DOCS_AUTHOR_SHADOW = {
  authors: [
    {
      id: 'Ben Caspit — maariv',
      author: 'Ben Caspit',
      outlet_name: 'maariv',
      brier_score: 0.42,
      skill_mu: 22.1,
      skill_sigma: 8.0,
      skill_conservative: -1.9,
      bits: -1.284,
      predictions: 6,
      articles: 9,
    },
  ],
  count: 15,
}

const DOCS_EXPERT_RESOLUTIONS = {
  resolutions: [{ prediction_id: 'cmqtiawt7001201llxm76qt8m', outcome: true, experts_prob: 0.6, bylines: 2 }],
  count: 43,
}

/** news-indexer `/search/before` row as `search_before.py` builds it, `include_text` on. */
const NEWS_BEFORE_ROW = {
  title: 'Coalition talks stall',
  url: 'https://example.com/a',
  snippet: '',
  source: 'example',
  language: 'en',
  published_date: '2026-06-01',
  published_at: '2026-06-01T09:30:00+00:00',
  published_at_source: 'page',
  indexed_at: '2026-06-01T10:00:00+00:00',
  similarity: 0.8123,
  text: 'Body text',
}

/**
 * The full pydantic `ForecastResponse`: every `Optional` sent as null, every defaulted field at its
 * default, and a key daatan has never heard of at every nesting level.
 */
const PYDANTIC_FORECAST = {
  question: 'Will X happen?',
  mean: -0.2,
  std: 0.3,
  ci_low: -0.6,
  ci_high: 0.2,
  articles_used: 1,
  sources: [
    {
      source_id: 'reuters',
      source_name: 'Reuters',
      url: 'https://reuters.com/a',
      stance: -0.2,
      certainty: 0.5,
      credibility_weight: 1,
      claims: [],
      published_date: null,
      recency_weight: null,
      relevance_score: null,
      settled: null,
      quantitative_estimate: null,
      evidence_weight: null,
      evidence_class: 'a_class_retro_added_tomorrow',
      settlement_event_date: null,
      author_lean: null,
      author_lean_certainty: null,
      consensus_view: null,
      claims_detail: [{ claim: 'c', quote: 'q', stance: -0.2, brand_new_claim_field: { nested: [1, 2] } }],
      brand_new_source_field: 'x',
    },
  ],
  placeholder: false,
  insufficient_data: false,
  reason: null,
  articles_found: 0,
  outcome_counts: {},
  provider: '',
  provider_chain: [],
  distilled_query: null,
  settled: false,
  relevance_bar: 0,
  token_usage: null,
  debug: null,
  evidence_mass: 0,
  n_eff: 0,
  age_adjusted_mass: 0,
  provenance: {
    schema_version: '1.7',
    method: 'live',
    models: {
      gatekeeper: null,
      extractor: 'x',
      gatekeeper_prompt_version: null,
      gatekeeper_prompt_hash: null,
      extractor_prompt_version: null,
      extractor_prompt_hash: null,
      brand_new_model_role: 'y',
    },
    oracle: { version: '1.4.0', git_sha: null, built_at: null, brand_new_build_field: 1 },
  },
  diagnostics: { n_eff_event: null, echo_ratio: null, width_disagreement: null, width_strength: null, shape: null, movement: null },
  brand_new_top_level_field: { anything: true },
}

beforeEach(() => {
  mockLog.warn.mockClear()
})

function lastWarn(): { endpoint: string; issueCount: number; issues: { path: string; code: string; message: string }[] } {
  expect(mockLog.warn).toHaveBeenCalledTimes(1)
  const [fields, msg] = mockLog.warn.mock.calls[0]
  expect(msg).toBe('event=upstream_shape_mismatch')
  return fields
}

// ── Valid data: no behaviour change ─────────────────────────────────────────

describe('valid upstream bodies come back untouched', () => {
  // `toBe`, not `toEqual`: a validator hands back the very value the old `res.json() as T` cast
  // did, so every field no schema lists (shadow fields, claims_detail, provenance keys) survives.
  it.each([
    ['oracle /forecast (published example)', parseOracleForecastResponse, DOCS_FORECAST],
    ['oracle /forecast (full pydantic shape)', parseOracleForecastResponse, PYDANTIC_FORECAST],
    ['oracle /pool/aggregate', parsePoolAggregateResponse, DOCS_POOL_AGGREGATE],
    ['oracle /leaderboard/ingest', parseIngestResolutionResponse, DOCS_INGEST],
    ['oracle DELETE /leaderboard/ingest', parseRetractResponse, DOCS_RETRACT],
    ['oracle /health', parseOracleHealthResponse, DOCS_HEALTH],
    ['oracle /leaderboard', parseOracleLeaderboardResponse, DOCS_LEADERBOARD],
    ['oracle /leaderboard/author-shadow', parseAuthorShadowResponse, DOCS_AUTHOR_SHADOW],
    ['oracle /leaderboard/author-shadow/resolutions', parseExpertResolutionsResponse, DOCS_EXPERT_RESOLUTIONS],
    ['news-indexer /unresolve', parseNewsIndexerUnresolveResponse, { reverted: 2, clampedSources: ['ynet'] }],
    ['news-indexer /search/before', parseNewsBeforeArticles, [NEWS_BEFORE_ROW]],
  ] as const)('%s', (_name, parse, body) => {
    const before = structuredClone(body)
    expect((parse as (raw: unknown) => unknown)(body)).toBe(body)
    expect(body).toEqual(before)
    expect(mockLog.warn).not.toHaveBeenCalled()
  })

  it('accepts the shapes the producers really send beyond the published examples', () => {
    // retro writes `outlet or None` for a byline scored with no outlet, and a board scored before
    // `bits` existed lacks the key; news-indexer sends `indexed_at: null` and `language: null`, and
    // no `text` unless asked.
    const { bits: _bits, ...noBits } = DOCS_AUTHOR_SHADOW.authors[0]
    const authors = { authors: [{ ...noBits, outlet_name: null }], count: 1 }
    expect(parseAuthorShadowResponse(authors)).toBe(authors)

    // Fields daatan never reads (the board's `count`, `skill_mu`/`skill_sigma`) cannot blank it.
    const drifted = { authors: [{ ...DOCS_AUTHOR_SHADOW.authors[0], skill_mu: null, skill_sigma: 'n/a' }], count: '1' }
    expect(parseAuthorShadowResponse(drifted)).toBe(drifted)

    const { text: _text, ...noText } = NEWS_BEFORE_ROW
    const rows = [{ ...NEWS_BEFORE_ROW, indexed_at: null, language: null }, noText]
    expect(parseNewsBeforeArticles(rows)).toBe(rows)

    const health = { status: 'ok' }
    expect(parseOracleHealthResponse(health)).toBe(health)

    const ingest = { accepted: true, already_ingested: true, sources_recorded: 0 }
    expect(parseIngestResolutionResponse(ingest)).toBe(ingest)

    // No numeric mean is the abstention branch's to classify, not a shape failure.
    const abstain = { ...DOCS_FORECAST, mean: null, articles_used: 0, insufficient_data: true, reason: 'no_search_results' }
    expect(parseOracleForecastResponse(abstain)).toBe(abstain)

    expect(mockLog.warn).not.toHaveBeenCalled()
  })
})

// ── Mismatch: one warning, the caller's error value, never a throw ──────────

describe('a body daatan cannot read', () => {
  it.each([
    ['oracle /forecast', parseOracleForecastResponse, { ...DOCS_FORECAST, ci_low: '0.14' }, 'ci_low'],
    ['oracle /forecast', parseOracleForecastResponse, { ...DOCS_FORECAST, sources: [{ ...DOCS_FORECAST.sources[0], stance: null }] }, 'sources.0.stance'],
    ['oracle /pool/aggregate', parsePoolAggregateResponse, { ...DOCS_POOL_AGGREGATE, mean: null }, 'mean'],
    ['oracle /leaderboard/ingest', parseIngestResolutionResponse, { accepted: true }, 'already_ingested'],
    ['oracle DELETE /leaderboard/ingest', parseRetractResponse, 'removed', ''],
    ['oracle /health', parseOracleHealthResponse, { status: 200 }, 'status'],
    ['oracle /leaderboard', parseOracleLeaderboardResponse, { sources: {}, count: 0 }, 'sources'],
    ['oracle /leaderboard/author-shadow', parseAuthorShadowResponse, { authors: [{ ...DOCS_AUTHOR_SHADOW.authors[0], skill_conservative: 'NaN' }], count: 1 }, 'authors.0.skill_conservative'],
    ['oracle /leaderboard/author-shadow/resolutions', parseExpertResolutionsResponse, { resolutions: [{ prediction_id: 'p' }], count: 1 }, 'resolutions.0.experts_prob'],
    ['news-indexer /unresolve', parseNewsIndexerUnresolveResponse, { reverted: 1 }, 'clampedSources'],
    ['news-indexer /search/before', parseNewsBeforeArticles, { results: [] }, ''],
  ] as const)('%s → null, with the field path logged (%s)', (endpoint, parse, body, path) => {
    expect(() => (parse as (raw: unknown) => unknown)(body)).not.toThrow()
    mockLog.warn.mockClear()
    expect((parse as (raw: unknown) => unknown)(body)).toBeNull()
    const warn = lastWarn()
    expect(warn.endpoint).toBe(endpoint)
    expect(warn.issues.map((i) => i.path)).toContain(path)
  })

  it.each([undefined, null, 'not json', 42, []])('a non-object body (%s) is a mismatch, not a throw', (body) => {
    expect(parseOracleForecastResponse(body)).toBeNull()
    expect(parsePoolAggregateResponse(body)).toBeNull()
  })

  it('caps the logged issues so a wholly drifted array cannot flood the log', () => {
    const rows = Array.from({ length: 50 }, () => ({ ...NEWS_BEFORE_ROW, similarity: 'high' }))
    expect(parseNewsBeforeArticles(rows)).toBeNull()
    const warn = lastWarn()
    expect(warn.issueCount).toBe(50)
    expect(warn.issues).toHaveLength(5)
    expect(warn.issues[0]).toMatchObject({ path: '0.similarity', code: 'invalid_type' })
  })

  it('logs paths and codes, never the values it was handed', () => {
    const marker = 'value-that-must-not-reach-the-log'
    expect(parseOracleForecastResponse({ ...DOCS_FORECAST, std: marker })).toBeNull()
    expect(JSON.stringify(mockLog.warn.mock.calls)).not.toContain(marker)
  })
})
