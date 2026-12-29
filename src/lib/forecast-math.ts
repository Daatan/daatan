/** A binary commitment's implied P(YES) on 0–1, the `p` its Brier is scored on. */
export const stakeProbability = (cuCommitted: number): number => (cuCommitted + 100) / 200

/** Brier score of a 50/50 answer: a stake at it earns no RS, and one below it counts as correct. */
export const COIN_FLIP_BRIER = 0.25

export interface CommitmentScore {
  /** The stated probability on 0–1 that the Brier score judges. */
  p: number
  brierScore: number
  rsChange: number
  /** Brier of the community minus the user's; positive means the user did better. Null without a snapshot. */
  peerScore: number | null
  /** The same against the AI estimate. */
  aiScore: number | null
}

/**
 * Score one stake on a resolved forecast; `resolvePrediction` stores the result. On
 * MULTIPLE_CHOICE the stake is P(the picked option) in percent, and `outcome` is whether that
 * option won; every other type stakes −100..100 on the claim. The two snapshots were taken at
 * commit time, on 0–1.
 */
export function scoreCommitment({ isMultipleChoice, cuCommitted, outcome, communityProbability, aiProbability }: {
  isMultipleChoice: boolean
  cuCommitted: number
  outcome: 0 | 1
  communityProbability: number | null
  aiProbability: number | null
}): CommitmentScore {
  const p = isMultipleChoice ? cuCommitted / 100 : stakeProbability(cuCommitted)
  const brier = (probability: number) => Math.pow(probability - outcome, 2)
  const brierScore = brier(p)
  return {
    p,
    brierScore,
    rsChange: Math.round((COIN_FLIP_BRIER - brierScore) * 100),
    peerScore: communityProbability == null ? null : brier(communityProbability) - brierScore,
    aiScore: aiProbability == null ? null : brier(aiProbability) - brierScore,
  }
}

/**
 * Community probability for a binary forecast: the mean of committers' stated
 * estimates. Each commit's implied P(YES) is (cuCommitted + 100) / 200 — the
 * signed confidence stake (−100..100, so 0 → 50%, +100 → 100%, −100 → 0%).
 * This matches the canonical definition in commitment.ts
 * (communityProbabilityAtCommit). It is deliberately NOT a CU-weighted YES/NO
 * share, which over-reports consensus (a handful of all-YES stakes → 100%).
 * Returns a 0–100 integer, or null when there are no commitments.
 *
 * Single source of truth — the feed card and the forecast detail page both read
 * this so the same forecast never shows two different community numbers.
 */
export function communityProbability(commits: { cuCommitted: number }[]): number | null {
  if (commits.length === 0) return null
  const mean = commits.reduce((sum, c) => sum + stakeProbability(c.cuCommitted), 0) / commits.length
  return Math.round(mean * 100)
}

/**
 * Weight of a peer score in the time-weighted average: 0.95 for every 30 days since the
 * forecast resolved. After Metaculus's decay; 0.95 was chosen with the feature (2026-04-28)
 * and never tuned. The methodology page prints the same formula.
 */
export const peerScoreWeight = (daysSinceResolution: number): number => 0.95 ** (daysSinceResolution / 30)
