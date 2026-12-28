/**
 * The model registry (daatan#2287, umbrella Daatan/platform#60): every model this app calls,
 * on which provider, with which params. Changing one is an edit here, and
 * `__tests__/registry.test.ts` checks the edit (params a model can't take, eval pins,
 * Terraform grants for the panel's Bedrock members). Same shape as retro's and
 * news-indexer's `models.yaml`: model quirks, the main chain, stages, the panel.
 *
 * Deliberately NOT here — documented runtime choices:
 * - each bot's `modelPreference` (DB, admin-editable), read by `createBotLLMService`, and
 *   everything that runs on it: the bot runner and the admin bot-config generation call.
 *   New bots' default preference sits in `src/agents/bots/*`, the admin bots route and the
 *   Prisma schema; the bot chain's fallbacks are this file's chain models;
 * - the self-host edition's OpenRouter model (admin setting → `OPENROUTER_MODEL` →
 *   `SELF_HOST_OPENROUTER_DEFAULT` below), which replaces the chain's OpenRouter leg there;
 * - `primaryOnly`, a call-site argument, because it depends on the caller;
 * - embeddings (`services/embedding.ts`): changing that model means re-embedding every row.
 * No env variable overrides a stage's model or the second-opinion model.
 */
import type { PanelMember } from './panel/roster'
import type { QuirkHookName } from './quirks'
import type { LlmStage } from './stageModels'

// ─── Params and model quirks ────────────────────────────────────────────────────────────

/** A provider-neutral call param. Each adapter maps it to its own wire name. */
export type ModelParam = 'temperature' | 'reasoningBudget' | 'maxTokens' | 'googleSearch'

export type ThinkingLevel = 'LOW' | 'MEDIUM' | 'HIGH'

export interface ModelParams {
  temperature?: number
  /** Thinking / reasoning budget in tokens; 0 = off. Unset = the model's own default. */
  reasoningBudget?: number
  /** Thinking level, for models that take one instead of a token budget (Gemini 4 and Helium
   *  answer HTTP 400 to a budget). Google legs only; the fallback legs don't send it. */
  reasoningLevel?: ThinkingLevel
  /** Output token cap. */
  maxTokens?: number
  /** Ground the call with Google Search (daatan#2290). Only the Vertex leg has the tool;
   *  every other leg ignores it and sends the plain prompt. */
  googleSearch?: boolean
}

/**
 * What to do when a role sends `param` to a model that can't take it as is (Q5 of
 * daatan#2287). No entry = `ok`: sent unchanged. A role can override `ignore`, `rename`
 * and `hook` with `force: [param]`; `reject` can't be forced, and the registry test fails
 * on any role that would send a rejected param.
 * - `ignore`: dropped before the call.
 * - `reject`: never valid; the role must not set it.
 * - `rename`: sent as another neutral param instead.
 * - `hook`: a named function in `quirks.ts`, for what no rule can express.
 */
export type QuirkRule<Hook extends string = QuirkHookName> =
  | { rule: 'ok'; note: string }
  | { rule: 'ignore'; note: string }
  | { rule: 'reject'; note: string }
  | { rule: 'rename'; to: ModelParam; note: string }
  | { rule: 'hook'; hook: Hook; note: string }

const LEVEL_ONLY = {
  rule: 'reject',
  note: 'HTTP 400 "Thinking budget is not supported for this model. Use thinking level instead" (probed 2026-12-27). Set reasoningLevel.',
} as const

/**
 * Model quirks, keyed by the normalised id (see `normalizeModelId`): `bedrock/`,
 * `vertex_ai/`, `google/` and a `us.`/`eu.`/`apac.`/`global.` inference-profile prefix
 * removed, so one entry covers every route to the same model.
 */
export const MODEL_QUIRKS: Readonly<Record<string, Partial<Record<ModelParam, QuirkRule>>>> = {
  'gemini-2.5-flash': {
    googleSearch: {
      rule: 'ignore',
      note: 'Google Search together with a responseSchema answers HTTP 400 on 2.5 (probed 2026-11-23, daatan#2290); 3.5-flash, 3.5-flash-lite and 3.6–3.8-flash take both. Every chain stage that searches sends a schema, so on 2.5 the call runs without search. The grounded-date lookup searches on 2.5 without a schema, outside the chain.',
    },
  },
  'gemini-4-carbon': { reasoningBudget: LEVEL_ONLY },
  'gemini-4-neon': { reasoningBudget: LEVEL_ONLY },
  'gemini-helium': { reasoningBudget: LEVEL_ONLY },
  'xai.grok-4.7': {
    temperature: {
      rule: 'ignore',
      note: 'Bedrock Grok 4.6/4.7 answers HTTP 400 to `temperature` (measured 2026-11-23, daatan#2283). It also cannot turn reasoning off, which is why the panel does not use it.',
    },
  },
}

export function normalizeModelId(id: string): string {
  return id.replace(/^(bedrock|vertex_ai|google)\//, '').replace(/^(us|eu|apac|global)\./, '')
}

// ─── Main chain (`llmService`) ──────────────────────────────────────────────────────────

/**
 * `google` is the Vertex leg, then the Gemini API-key leg (self-host); each registers only
 * when configured, like every leg here.
 */
export type ChainProvider = 'google' | 'openrouter' | 'ollama'

export interface ChainLeg {
  provider: ChainProvider
  model: string
  note: string
}

/**
 * The shared chain, in the order it is tried. A failing leg falls through to the next.
 * Until 2026-12-13 a second leg sat after Google: the Oracul's /llm on Bedrock Nova Pro. It
 * served 8 calls in its last 9 days and was the Oracul's last reason to call AWS, so it was
 * dropped (Daatan/platform#69); OpenRouter is the non-Google backstop.
 */
export const CHAIN: readonly ChainLeg[] = [
  {
    provider: 'google',
    model: 'gemini-3.8-flash',
    note: 'Both Google legs use this model, so they cannot silently diverge. Every stage sets its own (`primary` below), so this one serves the bots and any call that names no stage. On 2.5-flash until 2026-12-25 (daatan#1763).',
  },
  {
    provider: 'openrouter',
    // Paid id: the `:free` tier of this model was withdrawn and its old id is no longer
    // served (daatan#2282). At this leg's volume (0 calls in the 30 days to 2026-11-20)
    // the cost is negligible; it shares the OpenRouter key and its balance with Jev.
    model: 'meta-llama/llama-3.3-70b-instruct',
    note: 'SaaS last-resort backstop, and the bots\' fallback too. Must not be a Google model: it would die in the same outage. Self-host replaces it with the admin-chosen model.',
  },
  {
    provider: 'ollama',
    model: 'qwen2.5:7b',
    note: 'Only when OLLAMA_BASE_URL is set, so hosts without Ollama carry no dead leg.',
  },
]

/** The self-host edition's OpenRouter model when neither the admin setting nor
 *  `OPENROUTER_MODEL` names one (`getOpenRouterModel`). */
export const SELF_HOST_OPENROUTER_DEFAULT = 'openai/gpt-5-mini'

/** The model of the chain's `provider` leg. */
export function chainModel(provider: ChainProvider): string {
  const leg = CHAIN.find((l) => l.provider === provider)
  if (!leg) throw new Error(`model registry: the chain has no ${provider} leg`)
  return leg.model
}

// ─── Stages ─────────────────────────────────────────────────────────────────────────────

export interface StageEntry {
  /**
   * The stage's own primary model. On `google` it replaces the chain's Google model. On
   * another provider it is a leg of its own ahead of the whole chain (`stageLeg.ts`), and
   * this stage's params and timeout are translated for it. A setting the provider can't
   * take stops the app at startup (`validateStages.ts`).
   */
  primary?: { provider: ChainProvider; model: string }
  params: Pick<ModelParams, 'temperature' | 'reasoningBudget' | 'reasoningLevel' | 'maxTokens' | 'googleSearch'>
  /** Params sent even where a model quirk says otherwise. */
  force?: ModelParam[]
  /** The primary leg's timeout in ms; unset = the provider default (30 s). The chain's Google
   *  legs take it too. */
  timeoutMs?: number
  note?: string
  /** How to re-measure the stage after a model change. */
  eval?: string
  /** The model the last eval ran on. The registry test fails once the stage's model differs. */
  evalResult?: { model: string; ref: string }
}

/**
 * The replacement for `gemini-2.5-flash` and `gemini-2.5-pro`, which Vertex serves until
 * 2027-03-31 (daatan#1763). Stages move one by one, each after its eval passed on this model
 * (from 2026-12-22); the chain default moved last, on 2026-12-25. `gemini-3.5-flash-lite` failed the moderation
 * and rules-direction evals.
 * `express_topic` and `search_query` moved to `gemini-3.5-flash-lite` instead: see their notes.
 *
 * Since 2026-12-25 nothing in this registry runs on 2.5. `research_verdict` moved on to
 * `gemini-helium` on 2026-12-27 (daatan#2737).
 * `gemini-3.5-flash-lite` also failed on five more stages that day: it calls 10 ordinary claims of
 * 168 compound, flags sound translations, leaves the wrong party name in 5 of 20 searching retries, changes
 * the claim's meaning in 20 of 40 sets of rules, and finds 0-2 questions in a week of news.
 */
const NEXT_GEMINI = { provider: 'google', model: 'gemini-3.8-flash' } as const

/** Every `llmService` call site by stage (#1800). `temperature: 0` = deterministic. */
export const STAGES: Readonly<Record<LlmStage, StageEntry>> = {
  express_draft: {
    primary: NEXT_GEMINI,
    params: { temperature: 0.2, reasoningBudget: 512 },
    note:
      "Thinking capped for the draft (#1890 option B). Default (dynamic) thinking spent ~1,300 tokens and made the draft the slowest creation stage: bench on 16 polarity cases x 3, p50 7.5 s / p90 16.4 s / max 26.6 s. At 512: p50 4.6 s / p90 5.4 s / max 6.0 s, no polarity flips, every claim in English (all on 2.5-flash; 3.8-flash at 512 thinks 0 tokens on this prompt and is as fast: p50 5.0 s against 4.5 s side by side, daatan#1763). 0 is faster still but copied 9 of 48 non-English inputs verbatim instead of translating them. A searching draft (daatan#2290: `gemini-3.5-flash-lite` with `googleSearch`, one call, no lookup) is wired but off: in confirm runs 2 and 3 (scripts/eval-express-grounded.ts, its `search` arm vs this entry, 55 date drafts each) it was 4-5x faster (p90 ~3.5 s vs 15 s) with as many dates in range (44 vs 40, 44 vs 44) but more confidently wrong ones (3 vs 0, 5 vs 4), nearly all a government-formation deadline taken from the first mandate. To switch: `primary` Flash-Lite, `googleSearch: true`, drop `reasoningBudget` (512 made Flash-Lite skip search), re-run that eval, `UPDATE_GOLDENS=1`.",
    eval: 'scripts/eval-express-grounded.ts, scripts/check-express-polarity.ts',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-22: check-express-polarity, -event-deadline, -brand-names and check-start-date' },
  },
  express_topic: {
    primary: { provider: 'google', model: 'gemini-3.5-flash-lite' },
    params: { temperature: 0 },
    note:
      "On 53 pasted articles (daatan#1763, 2026-12-25), each query run on news-indexer's own search and the top 15 articles graded blind by a model: 5.6 on the same story, against 4.9 and 4.6 in two runs on 2.5-flash. It writes the query in the article's language more often (17 of 55, against 7-8), and on the 28 non-Latin articles that costs nothing: 5.4 against 4.8-5.0. p50 0.7 s / p90 1.0 s, against 1.5 / 2.7 s.",
    evalResult: { model: 'gemini-3.5-flash-lite', ref: 'daatan#1763, 2026-12-25: 53 articles, see the note' },
  },
  guess_chances: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    note:
      'Moved for speed and the retirement date, not accuracy (daatan#1763, 2026-12-25, approved by Mark). On 55 resolved forecasts Brier 0.269 and 0.258 in two runs, against 0.265 and 0.262 on 2.5-flash; always saying 50% gives 0.25. Single numbers move by 15-17 points on average. No answer on 7 of 138 against 23-26; p50 5.1-5.3 to 2.5 s, p90 9.5-11.9 to 4.5-4.8 s. The cases had article titles without snippets.',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-25: 55 resolved forecasts, see the note' },
  },
  moderation: {
    primary: NEXT_GEMINI,
    params: { temperature: 0 },
    eval: 'scripts/check-moderation-regression.ts',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-22: all cases pass' },
  },
  tags: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    note:
      'On 168 active claims (daatan#1763, 2026-12-24): never a claim without a tag on either model, and 2.6 tags a claim against 2.3 on 2.5-flash. One claim shares no tag between the two. p50 1.9 s / p90 2.9 s, against 1.7 / 3.7 s; default thinking took p50 3.2 s.',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-24: 168 claims, see the note' },
  },
  prediction_extract: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    note:
      'On 55 articles (daatan#1763, 2026-12-24), with the prompt that names the date: p50 2.7 s / p90 3.8 s, against 8.0 / 17.2 s on 2.5-flash.',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-24: 55 articles, see the note' },
  },
  translation: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    note:
      'On 150 texts into Hebrew and Russian (daatan#1763, 2026-12-24): translation_check on either model flags 3-5 of them, against 5 on 2.5-flash, and p50 is 1.7 s against 4.0 s. One Hebrew place name came out half in Latin letters once in two runs (300 texts); 2.5-flash broke another word the same way once in 150.',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-24: 150 texts, see the note' },
  },
  translation_detect: {
    primary: NEXT_GEMINI,
    params: { temperature: 0 },
    note:
      "On the originals of 48 non-English forecasts (daatan#1763, 2026-12-24): every answer parses and translation_check flags none. 2.5-flash returned broken JSON for 3 and named the wrong party in 1 (ישר as Yisrael). No thinking cap: at 512 it spells Eisenkot as Eizenkot in 3 of 7 texts, without a cap in 0-1. p50 6.0-6.7 s, against 4.8 s.",
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-24: 48 originals, see the note' },
  },
  translation_check: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 2048 },
    timeoutMs: 15_000,
    note:
      "On 3.8-flash since daatan#1763 (2026-12-25): of 96 labelled pairs it catches all 48 planted errors and flags none of the 48 sound ones, as 2.5-flash does; p50 1.7 s / p90 2.8 s against 2.7 / 5.1 s. The thinking cap is for the 15 s: without it 16 of 687 calls ran past them, with it 0 of 489 (max 14.9 s). A cap of 512 flags sound translations. daatan#2473: before a non-English forecast is saved (created, or edited in its original language), compares the author's text with the English canonical and lists every change of meaning (another, an added or a dropped entity; a changed number, date, condition or negation). Inline, so the author waits for it: primary leg only, and the 15 s caps the whole call (checkTranslation); a failure leaves the translation unchecked. Measured 2026-12-06 with the shipped prompt and schema on gemini-2.5-flash, over the stored translations of all 66 translated public forecasts: 1 flagged, the one real error (Eisenkot's ישר rendered as Yisrael Beiteinu), none failed; p50 5.7 s / p90 7.5 s / max 12.9 s. Without the schema 2 of 66 answers had no JSON; without the do-not-report list and the unknown-name line it flagged 7, then 3. An earlier prompt on gemini-2.5-pro flagged the same error at p50 12.7 s.",
    eval: 'scripts/eval-translation-check.ts',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-25: 48/48 planted errors, 0/48 false alarms' },
  },
  translation_grounded: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    timeoutMs: 20_000,
    note:
      'Not on the chain: one Vertex call with the googleSearch tool (`groundedTranslateToEnglish` in translation.ts), only after translation_check flags the first translation. It is told what the check found and to search names it is unsure of; without that instruction it did not search (2026-12-06). With the shipped prompt it fixed the stored Eisenkot translation 4/4 (`MODE=retry` of scripts/eval-translation-check.ts), and in the full create path a first translation that wrote "Yisrael party" 2/2 (`MODE=e2e`). A create that needs it took 36–38 s in all, against 10–15 s for one that passes the first check. On 3.8-flash since daatan#1763 (2026-12-25): the stored Eisenkot translation fixed 20/20 (2.5-flash 15/16, one timeout), 48 other retries p50 3.9 s / p90 5.4 s against 6.7 / 10.7 s. Without the cap 3.8-flash takes p50 13 s / p90 22 s, past the 20 s.',
    eval: 'scripts/eval-translation-check.ts',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-25: MODE=retry fixed 20/20' },
  },
  search_query: {
    primary: { provider: 'google', model: 'gemini-3.5-flash-lite' },
    params: { temperature: 0, reasoningBudget: 0 },
    note:
      "Thinking off for the query extraction (daatan#1890). On 216 claims (daatan#1763, 2026-12-25), each query run on news-indexer's own search and the top 15 articles graded blind by a model: 3.79 useful articles a claim, the same as on 2.5-flash (95% interval of the difference -0.18 to +0.18), and p50 0.7 s / p90 0.9 s / max 1.6 s against 0.6 / 0.7 / 2.4 s. 3.8-flash found 4.08, but it thinks even at a budget of 0: p50 1.6 s / p90 3.5 s, and 6 of 216 ran past the 5 s in searchQuery.ts.",
    evalResult: { model: 'gemini-3.5-flash-lite', ref: 'daatan#1763, 2026-12-25: 216 claims, see the note' },
  },
  context_summary: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 1024 },
    note:
      "Prompt v3 and this model go together: on v2, 3.8-flash adds statements that something has not happened which no article makes. On the 22 updates run in production in 60 days and 50 claims with their latest pool articles (daatan#1763, 2026-12-24), v3 answers NO_RELEVANT_FACTS for 9 and 11 of 72 in two runs, against 8 on 2.5-flash with v2. The \"9 against 3 of 16\" of 2026-12-22 came from inputs without article snippets. The cap is for the reader, who waits for the text: p50 2.6 s, against 7-9 s.",
    eval: 'scripts/eval-context-summary.ts',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-24: 72 cases, see the note' },
  },
  ai_estimate: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    note:
      'Moved with guess_chances, for the same reasons. On 73 resolved forecasts Brier 0.360 against 0.343 on 2.5-flash (95% interval of the difference -0.03 to +0.06). p50 10 to 3.7 s, p90 19-20 to 5.8 s.',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-25: 73 resolved forecasts, see the note' },
  },
  temporal_classifier: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    note:
      'Prompt v4 and this model go together: on gemini-2.5-flash v4 calls events that can happen on any day (a declaration of war, leaving NATO) scheduled, on 51 of 251 production claims in both runs. Thinking capped because the call is cut off at 15 s: default thinking took up to 15.9 s and 22.2 s, 512 up to 9.3 s, with the same score on the labelled claims.',
    eval: 'scripts/eval-temporal-classifier.ts, plus a comparison on all active claims (daatan#1763)',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-23: 17/23 labelled claims, against 15-16 for 2.5-flash on v3' },
  },
  relation_typer: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    note:
      'On 119 production pairs (daatan#1763, 2026-12-24) it agrees with 2.5-flash on 89. Read one by one, most of the other 30 are 2.5-flash taking a likely link for a logical one; all 50 pairs confirmed as unrelated stay unrelated, against 46. Without the cap it misses real implications.',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-24: 119 pairs, see the note' },
  },
  backfill_rules: {
    primary: NEXT_GEMINI,
    params: { temperature: 0 },
    note:
      'Moved together with prompt v2 (daatan#1763, 2026-12-25). Rules for 40 production claims, graded by a model: the rules change when the claim comes true in 6 of 40, against 14 on 2.5-flash with prompt v1 and 9 on 2.5-flash with v2. A reading of all 40 pairs agrees on the direction.',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-25: 40 claims, see the note' },
  },
  research_queries: {
    primary: NEXT_GEMINI,
    params: { temperature: 0 },
    eval: 'scripts/check-conjunction-resolution.ts',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-22: all cases pass' },
  },
  research_verdict: {
    primary: { provider: 'google', model: 'gemini-helium' },
    // The model ignores temperature (fixed at 1.0); it stays for the fallback leg.
    params: { temperature: 0, reasoningLevel: 'MEDIUM' },
    timeoutMs: 75_000,
    note:
      "gemini-3.8-flash until daatan#2737 (2026-12-27). On 97 cases rebuilt from resolved production forecasts, 3 runs each, 3.8-flash closed 9 of 66 too early and Helium MEDIUM 2, with the same agreement with the recorded outcomes (179 of 225). HIGH closed none too early, but 5 of 291 answers took over 75 s; the slowest on MEDIUM took 37 s. gemini-4-carbon LOW failed a plain single-condition case. Timeout #2096: nginx allows 120 s for /api/, and this has to leave room for the search before it.",
    eval: 'scripts/check-conjunction-resolution.ts, scripts/check-repeat-wording.ts',
    evalResult: { model: 'gemini-helium', ref: 'daatan#2737, 2026-12-27: all cases pass' },
  },
  outcome_time: {
    primary: { provider: 'google', model: 'gemini-helium' },
    params: { reasoningLevel: 'MEDIUM' },
    timeoutMs: 60_000,
    note:
      'Picks the article that first reported the outcome, for the resolve form (daatan#2739). Against 30 cutoffs recorded by hand, 2 runs: within a day on 16; with its times 11% of the post-outcome readings would still score and 3-4% of the good ones would be lost. Taking the earliest settled article instead lost 21%. So it only prefills the field and a human confirms. 114 calls, slowest 20.5 s.',
    evalResult: { model: 'gemini-helium', ref: 'daatan#2739, 2026-12-27: 30 recorded cutoffs, see the note' },
  },
  grounded_date: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    timeoutMs: 15_000,
    note:
      'Not on the chain: one Vertex call with the googleSearch tool (groundedDateLookup.ts). Timeout measured 4.4–10.4 s (2026-09-18); p50 4.4 s / p90 8.4 s on 28 calls (2026-11-02, #1890). Raised from 10 s (daatan#2199): every `unavailable` in prod 2026-10-16..11-15 (4/4) was this timeout. A thinking cap cost accuracy for ~0.3 s, so the slow tail is cut by the timeout instead. On 3.8-flash (daatan#1763, 2026-12-22, 12 questions) default thinking took p50 7.3 s / p90 17.4 s, past the timeout; at 512 it took p50 4.2 s / p90 5.0 s and every date set by a calendar matched 2.5-flash or corrected it (the 2028 Olympics end on 07-30, 2.5 often said 08-13).',
  },
  grounded_date_release: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 0 },
    timeoutMs: 5_000,
    note:
      "daatan#2297: after the grounded lookup finds a date within 100 days, is it one edition of a recurring publication (an index, a jobs report) that the forecast doesn't pin? No search, primary leg only, and `timeoutMs` caps the whole call (groundedDateRelease.ts): on a failure the date is dropped, as on a lookup timeout. Measured 2026-12-01 on 98 labelled cases (31 of them held out): 0 of 64 dates that should stay dropped, 2 of 34 that should go kept; p50 0.8 s / p90 1.3 s / max 1.9 s.",
    eval: 'scripts/eval-grounded-date-release.ts',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-22: 94/98 (2.5-flash 96/98); the two extra misses are a year out, past the 100-day gate' },
  },
  headline: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    note:
      'On 168 active claims (daatan#1763, 2026-12-24): of 88 claims with an end-of-year deadline it shortens 30 to a bare "by 2026", which reads as "before 2026"; 2.5-flash does that to 77 (since #2644 the prompt and `sayEndOfYear` say "by end of 2026": 35 bare of 100 became 4). The guards reject 3-5 headlines, against 4-6. Its slow tail needs the 20 s in headline.ts: at 10 s it lost 5 and 2 headlines in two runs, at 20 s none.',
    eval: 'scripts/check-headline-tense.ts',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-24: 168 claims, see the note' },
  },
  rules_direction: {
    primary: NEXT_GEMINI,
    params: { temperature: 0 },
    eval: 'scripts/check-rules-direction.ts',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-22: one case fails, `unclear` for `consistent`; both leave the rules untouched' },
  },
  rules_strength: { primary: NEXT_GEMINI, params: { temperature: 0 }, eval: 'scripts/check-start-date.ts' },
  claim_definedness: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    note:
      'Thinking capped (daatan#1890): this check was the slowest creation stage. On 208 production claims, 2026-12-23: p50 5.5 s / p90 9.2 s / max 36.2 s with default thinking, 2.3 / 3.5 / 7.2 s at 512. The verdict differs on 4 claims, against 3 between two default runs. On 13 faulty pairs x 4 it blocks 29 against 22, and none of 4 sound pairs either way.',
    eval: 'scripts/check-claim-definedness.ts',
  },
  claim_compound: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 1024 },
    timeoutMs: 10_000,
    note:
      'On 3.8-flash since daatan#1763 (2026-12-25), same prompt. On 321 claims labelled by Claude before the runs (291 public forecasts, 30 written for the test), what the author is shown (`compoundShown`): 19-20 of 23 real compounds in three runs, as on 2.5-flash in two, and 4-7 ordinary claims against 11. Three rewordings of the question found no more and showed more ordinary claims. p50 1.8 s / p90 2.8 s against 2.0 / 4.4 s, but 2 of 963 calls ran past 10 s (one 51 s) and the author waits, hence the timeout; the next leg answers then. Runs beside claim_definedness, so creation waits for the slower of the two. The cap cuts the tail (208 production claims, 2026-12-23: p90 7.3 to 4.7 s, max 44 to 6 s, on 2.5-flash) and leaves p50 at 2.2 s. 512 is no faster at p50 and changes more verdicts (daatan#1890).',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-25: 321 labelled claims, see the note' },
  },
  retro_event_judge: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    note:
      'Keeps fewer clusters than 2.5-flash did: 111 and 109 of 200 production clusters in two runs, against 141 and 142 (2026-12-25, daatan#1763). Most of the 33 it alone drops are what the prompt rules out: another strike on a city, talks still going on, talks that ended with nothing. p50 5.6 to 2.7 s, p90 9.5-10.8 to 3.6-4.3 s. Without the cap it keeps 89-91 and one or two calls in 200 pass 30 s.',
  },
  retro_event_check: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 512 },
    timeoutMs: 25_000,
    note:
      "The Google leg's own limit, below its 30 s default, so the fallback (which also stops at CHECK_TIMEOUT_MS, 35 s) keeps about twice the 5 s it took (daatan#2229). The thinking cap is what keeps 3.8-flash inside it: without one 8-13 of 94 calls passed 25 s, with it none, p50 3.7 s, p90 4.7 s (2.5-flash: 1-2 calls, p50 12.4 s). Verdicts on 47 production drafts: fewer false matches to an existing forecast (2-3 against 10); reports of the event planted in the evidence are caught as often, 27 of 47 (2026-12-25, daatan#1763).",
  },
  retro_event_truth: {
    primary: NEXT_GEMINI,
    params: { temperature: 0 },
    timeoutMs: 15_000,
    note:
      'Runs beside retro_event_check and must not outlast it: 15 s for the Google leg, 25 s with the fallback (TRUTH_TIMEOUT_MS). Measured 2026-12-21 on 305 Vertex calls: p50 1.6 s, p95 3.1 s, max 4.7 s (daatan#2619). 3.8-flash, 2026-12-22, 122 calls: 60 of 61 cases right, the miss is `neither` for `true`, which keeps the draft; p50 3.0 s, p95 4.4 s (daatan#1763).',
  },
  topic_suggest: {
    primary: NEXT_GEMINI,
    params: { temperature: 0, reasoningBudget: 1024 },
    timeoutMs: 60_000,
    note:
      'One call a run over every multi-source cluster of the week plus the open forecasts they touch (daatan#2308), so the input is large (~15k tokens) and the answer long. 60 s on Vertex; the service caps the whole run at 100 s (RUN_BUDGET_MS), so a fallback leg after a Vertex timeout is cut short before the 118 s curl limit of the workflow. On 3.8-flash since daatan#1763 (2026-12-25), three runs over one frozen November week: 3-4 questions on 3 stories in 10-13 s, against 5 on 3 stories in 29-30 s on 2.5-flash. A larger cap finds no more (4096: 35-40 s, 8192: 45-51 s), and without a cap a run takes 50-55 of the 60 s.',
    eval: 'scripts/replay-topic-suggest.ts',
    evalResult: { model: 'gemini-3.8-flash', ref: 'daatan#1763, 2026-12-25: one frozen week, 3 runs' },
  },
}

// ─── One-off roles ──────────────────────────────────────────────────────────────────────

/**
 * The expensive re-extraction model for evidence second opinions, sent to the Oracul's
 * /forecast as `model` — retro's own registry then applies that model's quirks.
 */
export const EVIDENCE_SECOND_OPINION = {
  provider: 'oracle',
  model: 'bedrock/us.anthropic.claude-sonnet-5-5',
} as const

// ─── AI panel (docs/LASSO.md §5) ────────────────────────────────────────────────────────

/**
 * One cheap integer per member, deterministic, no hidden thinking: temperature 0, reasoning
 * off, and a 64-token cap so a model that ignores the off switch can't think out loud on
 * our bill (Gemini prices internal reasoning at the output rate). Bedrock Converse has no
 * generic reasoning switch, so every Bedrock member must be a model that doesn't reason.
 * On `vertex-maas`, reasoning off is `chat_template_kwargs.enable_thinking: false`; a model
 * that reasons anyway (gpt-oss) can't answer inside the cap and isn't on the panel.
 */
export const PANEL_PARAMS: Readonly<ModelParams> = { temperature: 0, maxTokens: 64, reasoningBudget: 0 }
export const PANEL_TIMEOUT_MS = 30_000

/**
 * The Vertex Gemini member's model, shared by the ungrounded member and its grounded
 * twin. Deliberately NOT a main-chain model constant: the main chain can use a thinking
 * model, the panel can't. Verified 2026-10-03 (daatan#1763): Flash-Lite answers inside
 * the 64-token cap with zero thought tokens; gemini-3.8-flash spends the whole cap
 * thinking and returns nothing. Price-identical to the gemini-2.5-flash it replaces
 * ($0.30 / $2.50 per 1M on Vertex global).
 */
export const VERTEX_PANEL_MODEL = 'google/gemini-3.5-flash-lite'

/** The second Bedrock region: models with no eu-central-1 deployment run here. Extraction
 *  and settlement verification already run in us-east-1 (retro#548), so this adds no new
 *  data-residency exposure. */
export const BEDROCK_US_REGION = 'us-east-1'

export const PANEL_MEMBERS: readonly PanelMember[] = [
  // All four members run on Google since daatan#2458 (the AWS exit, Daatan/platform#69):
  // the three open-weight ones on Vertex MaaS, Gemini on Vertex itself. Every model below
  // is a new member with a fresh Brier series; the retired Bedrock ids keep their history.
  // Each was checked on 2026-12-04 with the real panel prompt, temperature 0, the 64-token
  // cap and the strict schema: 12/12 parseable answers (6 claims x 2), `null` on the vague
  // claim, no reasoning tokens. Not on the panel, and why:
  // - Qwen: Vertex no longer serves any Qwen3 model as MaaS (404), so its slot is gone.
  // - gpt-oss-120b: always reasons, even at `reasoning_effort: low`, and ran out of the
  //   64 tokens before answering on 5–7 of 12 calls — the reason Grok 4.7 was left off
  //   in daatan#2283.
  // - Mistral: Large 3 is not MaaS on Vertex; Medium 3 is a Marketplace partner model
  //   that needs enabling (404 until then).
  // Temperature 0 is not fully deterministic on MaaS: DeepSeek and GLM gave a different
  // number on a repeat call for 2 of 6 claims.
  //
  // Order matters: chart colours are positional (roster.ts), and a grounded twin takes
  // the deeper shade at its own index in GROUNDED_PANEL_MEMBERS. Members with a twin
  // therefore come first, in the same order as their twins.

  // DeepSeek V4.1-Flash, successor to the V3.2 that ran on Bedrock (daatan#2283). DeepSeek
  // is a strong independent lineage (distinct from Google and Zhipu). 7 output tokens a
  // call, bare JSON. $0.30 / $1.20 per 1M tokens.
  {
    model: 'deepseek-ai/deepseek-v4.1-flash-maas',
    mode: 'ungrounded',
    route: 'vertex-maas',
  },

  // Direct Vertex (daatan#1513), not proxied through OpenRouter, authenticated with
  // the app's own service account. The id keeps the `google/` OpenRouter-style prefix
  // (client.ts strips it for the endpoint).
  //
  // Was google/gemini-2.5-flash until daatan#1763 (Vertex stops serving 2.5 on
  // 2027-03-31). Flash-LITE, not Flash, on purpose: Gemini 3.x Flash cannot turn its
  // thinking off (budget 0 ignored, MINIMAL rejected), and the panel is
  // no-hidden-thinking by construction — see VERTEX_PANEL_MODEL.
  {
    model: VERTEX_PANEL_MODEL,
    mode: 'ungrounded',
    route: 'vertex',
  },

  // GLM 5.2 (Zhipu) takes the slot Mistral Large 3 held, as a fourth lineage. It thinks
  // by default; `enable_thinking: false` turns that off (`"thinking": {"type":
  // "disabled"}` does not). $1.40 / $4.40 per 1M, the priciest member, which at 7
  // output tokens a call is still cents a month.
  {
    model: 'zai-org/glm-5.2-maas',
    mode: 'ungrounded',
    route: 'vertex-maas',
  },

  // The control is deliberately WEAK — if it ties the strong members on Brier, the
  // instrument is not measuring anything. Gemma 4 26B (4B active) replaces the Gemma 3
  // 4B that ran on Bedrock: the smallest Gemma Vertex serves as MaaS. It is stronger
  // than its predecessor, so watch whether it still trails the others on Brier. Answers
  // in a ```json fence without the schema, bare JSON with it. $0.15 / $0.60 per 1M.
  {
    model: 'google/gemma-4-26b-a4b-it-maas',
    mode: 'ungrounded',
    route: 'vertex-maas',
    control: true,
  },
] as const

/**
 * The grounded-indexer twins (docs/LASSO.md §9a): the same model + route + provider pin
 * as their ungrounded counterpart, differing ONLY in mode — so the grounded-vs-ungrounded
 * Brier delta per model isolates the value of the injected articles.
 *
 * Cheap by policy: the grounded prompt carries article snippets, so only the cheapest
 * strong members get a twin. GLM is left out for its price, and the control stays
 * ungrounded — a grounded control would no longer falsify the same instrument. Qwen's
 * twin left with Qwen (daatan#2458).
 *
 * These members join a forecast's roster only when grounding is configured AND the
 * forecast carries the scope tag — see `runPanelSweep`.
 */
export const GROUNDED_PANEL_MEMBERS: readonly PanelMember[] = [
  {
    model: 'deepseek-ai/deepseek-v4.1-flash-maas',
    mode: 'grounded-indexer',
    route: 'vertex-maas',
  },
  {
    model: VERTEX_PANEL_MODEL,
    mode: 'grounded-indexer',
    route: 'vertex',
  },
] as const
