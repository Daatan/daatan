import { describe, it, expect } from 'vitest'
import { COIN_FLIP_BRIER, communityProbability, scoreCommitment } from '@/lib/forecast-math'

describe('communityProbability', () => {
  it('returns null with no commitments', () => {
    expect(communityProbability([])).toBeNull()
  })

  it('maps a single stake to its stated P(YES), not a 100% YES share', () => {
    // The bug this fixes: one YES voter staking +30 is 65%, not 100%.
    expect(communityProbability([{ cuCommitted: 30 }])).toBe(65)
  })

  it('treats 0 as 50%, +100 as 100%, -100 as 0%', () => {
    expect(communityProbability([{ cuCommitted: 0 }])).toBe(50)
    expect(communityProbability([{ cuCommitted: 100 }])).toBe(100)
    expect(communityProbability([{ cuCommitted: -100 }])).toBe(0)
  })

  it('averages across committers', () => {
    // (90% + 10%) / 2 = 50%
    expect(communityProbability([{ cuCommitted: 80 }, { cuCommitted: -80 }])).toBe(50)
  })
})

describe('scoreCommitment', () => {
  const NO_SNAPSHOTS = { communityProbability: null, aiProbability: null }

  it.each([
    // cuCommitted, outcome, p, brierScore, rsChange
    [-100, 1, 0, 1, -75],
    [-100, 0, 0, 0, 25],
    [0, 1, 0.5, 0.25, 0],
    [0, 0, 0.5, 0.25, 0],
    [100, 1, 1, 0, 25],
    [100, 0, 1, 1, -75],
  ] as const)('binary: a stake of %i with outcome %i', (cuCommitted, outcome, p, brierScore, rsChange) => {
    expect(scoreCommitment({ isMultipleChoice: false, cuCommitted, outcome, ...NO_SNAPSHOTS })).toEqual({
      p, brierScore, rsChange, peerScore: null, aiScore: null,
    })
  })

  it.each([
    [0, 1, 0, 1, -75],
    [0, 0, 0, 0, 25],
    [50, 1, 0.5, 0.25, 0],
    [50, 0, 0.5, 0.25, 0],
    [100, 1, 1, 0, 25],
    [100, 0, 1, 1, -75],
  ] as const)('multiple choice: a stake of %i with outcome %i', (cuCommitted, outcome, p, brierScore, rsChange) => {
    expect(scoreCommitment({ isMultipleChoice: true, cuCommitted, outcome, ...NO_SNAPSHOTS })).toEqual({
      p, brierScore, rsChange, peerScore: null, aiScore: null,
    })
  })

  it.each([
    [1, 0.1875, 0.24],
    [0, -0.3125, -0.36],
  ] as const)('scores against the community and the AI, outcome %i', (outcome, peerScore, aiScore) => {
    const score = scoreCommitment({
      isMultipleChoice: false, cuCommitted: 50, outcome, communityProbability: 0.5, aiProbability: 0.45,
    })
    // The user is at 75%: Brier 0.0625 when it happened, 0.5625 when it did not.
    expect(score.peerScore).toBeCloseTo(peerScore, 12)
    expect(score.aiScore).toBeCloseTo(aiScore, 12)
  })

  it('handles each snapshot on its own, and a snapshot of 0 is not a missing one', () => {
    const base = { isMultipleChoice: true, cuCommitted: 100, outcome: 1 } as const
    expect(scoreCommitment({ ...base, communityProbability: 0, aiProbability: null })).toMatchObject({ peerScore: 1, aiScore: null })
    expect(scoreCommitment({ ...base, communityProbability: null, aiProbability: 0 })).toMatchObject({ peerScore: null, aiScore: 1 })
  })

  it('gives bit-identical results to the formulas it replaced in resolvePrediction', () => {
    for (const isMultipleChoice of [false, true]) {
      for (let cu = isMultipleChoice ? 0 : -100; cu <= 100; cu++) {
        for (const outcome of [0, 1] as const) {
          for (const snapshot of [0, 0.07, 1 / 3, 0.5, 0.83, 1]) {
            const p = isMultipleChoice ? cu / 100 : (cu + 100) / 200
            const brierScore = Math.pow(p - outcome, 2)
            const against = Math.pow(snapshot - outcome, 2) - brierScore
            const score = scoreCommitment({
              isMultipleChoice, cuCommitted: cu, outcome, communityProbability: snapshot, aiProbability: snapshot,
            })
            expect(score).toStrictEqual({
              p, brierScore, rsChange: Math.round((0.25 - brierScore) * 100), peerScore: against, aiScore: against,
            })
          }
        }
      }
    }
  })

  it('a coin-flip stake scores exactly the baseline, so it is not counted as correct', () => {
    const { brierScore } = scoreCommitment({ isMultipleChoice: false, cuCommitted: 0, outcome: 1, ...NO_SNAPSHOTS })
    expect(brierScore < COIN_FLIP_BRIER).toBe(false)
  })
})
