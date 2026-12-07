import { ATTRIBUTABLE_NULL_REASONS } from '@/lib/services/oracle'

/**
 * Reading the Oracul's per-run `outcome_counts` histogram (retro `forecaster.py`: one label per
 * article, plus the null run's aggregate labels). The histogram is per RUN, not per URL.
 */

/** Outcomes that judge an article under the claim's current text. */
const VERDICT_OUTCOMES = new Set([
  'ok',
  'gate_rejected',
  'low_relevance',
  'subject_absent',
  'no_predictions',
  'jev_gated',
  'no_matching_antecedent',
  'all_low_relevance',
  'zero_weight_pool',
  'low_evidence_mass',
])
/** Outcomes that say nothing about the article: the Oracul never finished with it. They arrive
 *  as an ordinary abstention (`insufficient_data`) or inside a run that otherwise succeeded, so
 *  the failure class cannot tell them apart. */
const NOT_A_VERDICT_OUTCOMES = new Set(['timeout', 'gate_error', 'extract_error', 'unhandled_error', 'empty_text', 'unknown'])

/**
 * True when the histogram shows the Oracul JUDGED what it was sent: at least one verdict outcome
 * and no outcome that means it never finished an article. Anything else (no histogram, a timeout,
 * an extractor/gate error, a label this list does not know) is not a verdict. Positive
 * identification only: a Vertex outage comes back as HTTP 200 with `extract_error` (daatan#2159).
 */
export function isOraculVerdict(counts: Record<string, number> | null | undefined): boolean {
  if (!counts) return false
  const seen = Object.keys(counts).filter((k) => counts[k] > 0)
  return seen.some((k) => VERDICT_OUTCOMES.has(k)) && !seen.some((k) => NOT_A_VERDICT_OUTCOMES.has(k))
}

/**
 * The subset of {@link NOT_A_VERDICT_OUTCOMES} that a later run can plausibly get past: the
 * Oracul ran out of time on the article (retro's 35 s per-article limit) or an LLM call for it
 * failed. Deliberately narrower than the verdict check, because here "not a verdict" means
 * asking again rather than keeping a row. `empty_text` is out: it is the page fetch coming back
 * empty, which a re-ask repeats for the same URL. `unknown` is out: an unrecognised label is no
 * evidence of a transient miss. Measured on the Oracul log 2026-12-05..07: 136 `timeout` events,
 * and no gate, extractor or unhandled errors at all.
 */
const TRANSIENT_UNFINISHED_OUTCOMES = new Set(['timeout', 'gate_error', 'extract_error', 'unhandled_error'])

/** True when the run reports at least one article the Oracul did not finish for a reason a
 *  re-ask can get past: a per-article timeout, or a failed gatekeeper/extractor call. */
export function hasUnfinishedArticles(counts: Record<string, number> | null | undefined): boolean {
  if (!counts) return false
  return Object.keys(counts).some((k) => counts[k] > 0 && TRANSIENT_UNFINISHED_OUTCOMES.has(k))
}

/**
 * `statusReason` for a claim the Oracul may never have looked at (daatan#2485). Retryable: not in
 * `TERMINAL_POOL_REASONS`, so the sweep re-asks it after 24 h, and not an attributable null, so
 * pool-retry's second-strike rule does not count it.
 */
export const UNFINISHED_POOL_REASON = 'oracle_unfinished'

/**
 * The reason to stamp on a run's claimed-but-not-returned articles (daatan#2485).
 *
 * A verdict reason (`oracle_omitted`: the gatekeeper dropped it; `oracle_abstain` /
 * `oracle_no_articles`: the Oracul ran and declined) becomes `oracle_unfinished` when the run's
 * histogram shows an article it did not finish ({@link hasUnfinishedArticles}). The histogram
 * cannot say WHICH article, so a genuinely rejected leftover of such a run is re-asked too, and
 * lands on its verdict at the next run that finishes every article. Without this, an article that
 * timed out on the Oracul's 35 s per-article limit was stamped terminal `oracle_omitted` and never
 * re-asked (retro#1178: 94 of 96 such rows in two days). Transport and other reasons pass through.
 *
 * No attempt cap: an article that times out on every run is re-asked by each sweep and each 24 h
 * organic re-claim for as long as its forecast is ACTIVE, the policy `oracle_timeout` rows already
 * have (an extra look costs a fraction of a cent; a wrongly retired article is lost for good).
 */
export function leftoverReason(reason: string, counts: Record<string, number> | null | undefined): string {
  const verdict = reason === 'oracle_omitted' || ATTRIBUTABLE_NULL_REASONS.includes(reason)
  return verdict && hasUnfinishedArticles(counts) ? UNFINISHED_POOL_REASON : reason
}
