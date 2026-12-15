import type { ContributingSource } from '@/lib/services/forecast-sources'

/** One article as the sources panel (`ContributingSources`) reads it. */
export type PanelSource = Omit<ContributingSource, 'similarity' | 'claim' | 'oracleProbability' | 'outcome'>

/**
 * The voter roster as it crosses the server→client boundary (daatan#2453): without the four
 * fields the panel never reads, and without the articles it never shows, the ones the Oracul
 * gate-rejected (no stance). The roster is the page's largest prop, about 600 bytes an article,
 * and a busy forecast has thousands.
 */
export function toPanelSources(sources: ContributingSource[]): PanelSource[] {
  return sources
    .filter((s) => s.stance != null)
    .map(({ similarity: _similarity, claim: _claim, oracleProbability: _oracleProbability, outcome: _outcome, ...shown }) => shown)
}
