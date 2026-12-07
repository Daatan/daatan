import { describe, it, expect } from 'vitest'
import {
  isOraculVerdict,
  hasUnfinishedArticles,
  leftoverReason,
  UNFINISHED_POOL_REASON,
} from '../oracle-outcomes'
import { TERMINAL_POOL_REASONS } from '../evidence-pool'
import { ATTRIBUTABLE_NULL_REASONS, ORACLE_NULL_REASONS } from '../oracle'

type Counts = Record<string, number> | null | undefined

describe('isOraculVerdict', () => {
  it.each([
    [{ ok: 1 }, true],
    [{ subject_absent: 1 }, true],
    [{ no_predictions: 1 }, true],
    [{ ok: 1, low_relevance: 0, thin_evidence: 1 }, true],
    [{ ok: 1, timeout: 14 }, false],
    [{ extract_error: 1 }, false],
    [{ gate_error: 1 }, false],
    [{ empty_text: 1 }, false],
    [{ some_new_label: 1 }, false],
    [{}, false],
    [null, false],
    [undefined, false],
  ])('%j → %s', (counts, expected) => {
    expect(isOraculVerdict(counts as Counts)).toBe(expected)
  })
})

describe('hasUnfinishedArticles', () => {
  it.each([
    [{ ok: 3, timeout: 1 }, true],
    [{ gate_rejected: 2, unhandled_error: 1 }, true],
    [{ ok: 2, extract_error: 1 }, true],
    [{ gate_error: 1 }, true],
    [{ ok: 3, gate_rejected: 2 }, false],
    // A failed fetch repeats for the same URL; an unknown label is no evidence of a transient miss.
    [{ ok: 3, empty_text: 1 }, false],
    [{ unknown: 1 }, false],
    [{ ok: 3, timeout: 0 }, false],
    [{ some_new_label: 1 }, false],
    [{}, false],
    [null, false],
    [undefined, false],
  ])('%j → %s', (counts, expected) => {
    expect(hasUnfinishedArticles(counts as Counts)).toBe(expected)
  })
})

describe('leftoverReason', () => {
  it.each([
    ['oracle_omitted', { ok: 4, timeout: 1 }, UNFINISHED_POOL_REASON],
    ['oracle_abstain', { low_relevance: 2, timeout: 1 }, UNFINISHED_POOL_REASON],
    ['oracle_no_articles', { extract_error: 2 }, UNFINISHED_POOL_REASON],
    ['oracle_omitted', { ok: 4, gate_rejected: 1 }, 'oracle_omitted'],
    ['oracle_omitted', { ok: 4, empty_text: 1 }, 'oracle_omitted'],
    ['oracle_no_articles', { empty_text: 2 }, 'oracle_no_articles'],
    ['oracle_abstain', { all_low_relevance: 3 }, 'oracle_abstain'],
    ['oracle_omitted', null, 'oracle_omitted'],
    // Transport and other non-verdict reasons are already retryable: left as they are.
    ['oracle_timeout', { timeout: 2 }, 'oracle_timeout'],
    ['oracle_network', null, 'oracle_network'],
    ['oracle_placeholder', { timeout: 1 }, 'oracle_placeholder'],
  ])('%s with %j → %s', (reason, counts, expected) => {
    expect(leftoverReason(reason, counts as Counts)).toBe(expected)
  })

  it('stamps a reason the sweep retries and never retires', () => {
    // Not terminal: pool-retry and the organic 24 h re-claim both pick it up.
    expect(TERMINAL_POOL_REASONS).not.toContain(UNFINISHED_POOL_REASON)
    // Not a null class: pool-retry's second-strike rule never counts it toward oracle_null_final.
    expect(ORACLE_NULL_REASONS).not.toContain(UNFINISHED_POOL_REASON)
    expect(ATTRIBUTABLE_NULL_REASONS).not.toContain(UNFINISHED_POOL_REASON)
  })
})
