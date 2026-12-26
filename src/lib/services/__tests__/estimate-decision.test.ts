import { describe, expect, it } from 'vitest'
import { CLEARING_ABSTAIN_REASONS, decideEstimateWrite, type EstimateState, type RecordEstimateInput } from '@/lib/services/context'

/** `decideEstimateWrite` is pure: no mocks here. The write itself is in record-estimate*.test.ts. */

const NOW = new Date('2026-12-01T00:00:00.000Z')
const pool = (settling: number, total: number) => ({
  articlesUsed: total,
  sources: Array.from({ length: total }, (_, i) => ({
    sourceName: `Outlet ${i}`, url: `https://example.com/${i}`, stance: 1, settled: i < settling,
    publishedAt: '2026-11-30T00:00:00.000Z',
  })),
})
const input = (over: Partial<RecordEstimateInput> = {}): RecordEstimateInput => ({
  predictionId: 'p', origin: 'news-indexer', probability: 62, ciLow: 52, ciHigh: 72,
  oracleSnapshot: pool(0, 3), meanEvidenceAgeDays: 1, ...over,
})
const state = (over: Partial<NonNullable<EstimateState['prev']>> = {}, rest: Partial<EstimateState> = {}): EstimateState => ({
  prev: {
    confidence: 50, claimText: 'Claim', slug: 'claim', settled: false,
    awaitingDismissedAt: null, awaitingDismissedConfidence: null, ...over,
  },
  lastEvidence: null, glideTarget: null, heldPin: null, ...rest,
})

describe('decideEstimateWrite', () => {
  it('publishes the pool number with its band', () => {
    const d = decideEstimateWrite(input(), state(), NOW)
    expect(d.prediction).toEqual({ confidence: 62, aiCiLow: 52, aiCiHigh: 72, awaitingAiResolution: false })
    expect(d.snapshot).toMatchObject({ externalProbability: 62, publishedProbability: 62, publishCause: 'evidence' })
    expect(d.latchWrite).toBe(false)
  })

  it('an abstention changes nothing on the page', () => {
    const d = decideEstimateWrite(input({ insufficientData: true, insufficientReason: 'too_thin' }), state(), NOW)
    expect(d.prediction).toEqual({})
    expect(d.snapshot).toMatchObject({ publishedProbability: null, publishCause: null, meta: { abstain: { reason: 'too_thin' } } })
    expect(d.alert).toBeNull()
  })

  it('a backed pin latches the forecast and announces it', () => {
    const d = decideEstimateWrite(input({ probability: 97, settled: true, oracleSnapshot: pool(3, 3) }), state(), NOW)
    expect(d.prediction).toMatchObject({ confidence: 97, settled: true, settledAt: NOW, awaitingAiResolution: true })
    expect(d.snapshot.publishCause).toBe('pin')
    expect(d.alert).toMatchObject({ kind: 'settled', probability: 97, sideChanged: false })
  })

  it('a latched forecast stays on its pin when the pool says something else', () => {
    const d = decideEstimateWrite(input(), state({ confidence: 97, settled: true }, { heldPin: 97 }), NOW)
    expect(d.prediction).toEqual({ confidence: 97, awaitingAiResolution: true })
    expect(d.snapshot).toMatchObject({ externalProbability: 62, publishedProbability: 97, publishCause: 'held' })
    expect(d.alert).toBeNull()
  })

  it('a dismissal holds while the number stays close to what the human saw', () => {
    const dismissed = { awaitingDismissedAt: NOW, awaitingDismissedConfidence: 93 }
    expect(decideEstimateWrite(input({ probability: 95 }), state(dismissed), NOW).prediction).toMatchObject({ awaitingAiResolution: false })
    expect(decideEstimateWrite(input({ probability: 99 }), state(dismissed), NOW).prediction).toMatchObject({
      awaitingAiResolution: true, awaitingDismissedAt: null, awaitingDismissedConfidence: null,
    })
  })
})

const DAY = new Date('2026-11-30T00:00:00.000Z')
const openEnded = {
  claimDirection: 'ARRIVAL' as const, claimArchetype: 'DIFFUSE' as const, claimDeadline: new Date('2026-12-31T00:00:00.000Z'),
  claimStart: null, resolveByDatetime: new Date('2026-12-31T00:00:00.000Z'), tauLeadDays: 0, confidence: 50,
  status: 'ACTIVE' as const, outcomeType: 'BINARY' as const, settled: false,
}
const pinInput = (over: Partial<RecordEstimateInput> = {}) =>
  input({ probability: 97, settled: true, oracleSnapshot: pool(3, 3), ...over })
const messages = (d: ReturnType<typeof decideEstimateWrite>) => d.notes.map((n) => n.message)

describe('decideEstimateWrite: what the snapshot records', () => {
  it('a move under 3 points from the last material write is not material', () => {
    expect(decideEstimateWrite(input(), state({}, { lastEvidence: 60 }), NOW).snapshot.materialChange).toBe(false)
    expect(decideEstimateWrite(input(), state({}, { lastEvidence: 59 }), NOW).snapshot.materialChange).toBe(true)
  })

  it('dates the evidence by the newest source, and a clock write by none', () => {
    expect(decideEstimateWrite(input(), state(), NOW).snapshot).toMatchObject({ kind: 'evidence', evidenceAt: DAY, articlesUsed: 3 })
    const clock = decideEstimateWrite(input({ origin: 'clock', meta: { cause: 'glide' } }), state(), NOW)
    expect(clock.snapshot).toMatchObject({ kind: 'clock', evidenceAt: null, publishCause: 'clock', meta: { cause: 'glide' } })
    expect(clock.alert).toBeNull()
  })

  it('keeps the pool diagnostics and leaves the engine to the column default', () => {
    const d = decideEstimateWrite(input({ evidenceMass: 3, nEff: 2 }), state(), NOW)
    expect(d.snapshot.meta).toEqual({ pool: { evidenceMass: 3, nEff: 2, ageAdjustedMass: null } })
    expect(d.snapshot.engine).toBeUndefined()
    expect(d.snapshot.schemaVersion).toBeUndefined()
  })
})

describe('decideEstimateWrite: runs with no number', () => {
  it('a run with no probability leaves the estimate alone', () => {
    const d = decideEstimateWrite(input({ probability: null }), state(), NOW)
    expect(d.prediction).toEqual({})
    expect(d.snapshot).toMatchObject({ publishedProbability: null, publishCause: null })
    expect(d.alert).toBeNull()
  })

  it('an abstention for a condemning reason clears the estimate', () => {
    CLEARING_ABSTAIN_REASONS.add('condemned')
    try {
      const d = decideEstimateWrite(input({ insufficientData: true, insufficientReason: 'condemned' }), state(), NOW)
      expect(d.prediction).toEqual({ confidence: null, aiCiLow: null, aiCiHigh: null, awaitingAiResolution: false })
    } finally {
      CLEARING_ABSTAIN_REASONS.delete('condemned')
    }
  })
})

describe('decideEstimateWrite: the glide', () => {
  it('publishes the glided number and records how it was derived', () => {
    const d = decideEstimateWrite(input({ probability: 60, meanEvidenceAgeDays: 10 }), state({}, { glideTarget: openEnded }), NOW)
    const published = d.prediction.confidence as number
    expect(published).toBeLessThan(60)
    expect(d.snapshot).toMatchObject({
      externalProbability: 60, publishedProbability: published, publishCause: 'evidence',
      meta: { glide: { pool: 60, evidenceAgeDays: 10, direction: 'ARRIVAL' } },
    })
  })

  it('holds the standing number when the pool has no dated row', () => {
    const d = decideEstimateWrite(input({ meanEvidenceAgeDays: null }), state({}, { glideTarget: openEnded }), NOW)
    expect(d.prediction).toEqual({})
    expect(d.snapshot).toMatchObject({ publishedProbability: 50, publishCause: 'held', meta: { glide: { pool: 62 } } })
    expect(d.alert).toBeNull()
    expect(messages(d)).toEqual([expect.stringContaining('no dated row')])
  })
})

describe('decideEstimateWrite: pins and the latch', () => {
  it('a pin the pool does not back is published but does not latch', () => {
    const d = decideEstimateWrite(pinInput({ oracleSnapshot: pool(1, 3) }), state(), NOW)
    expect(d.latchWrite).toBe(false)
    expect(d.prediction).toMatchObject({ confidence: 97, awaitingAiResolution: false })
    expect(d.alert).toMatchObject({ kind: 'crossing', pinned: true, backed: false })
    expect(messages(d)).toEqual([expect.stringContaining('pool does not back')])
  })

  it('a backed pin from a single-run fallback does not latch', () => {
    const d = decideEstimateWrite(pinInput({ meanEvidenceAgeDays: undefined }), state(), NOW)
    expect(d.latchWrite).toBe(false)
    expect(messages(d)).toEqual([expect.stringContaining('single-run fallback')])
  })

  it('an origin that may not settle cannot latch', () => {
    const d = decideEstimateWrite(pinInput({ origin: 'republish' }), state(), NOW)
    expect(d.latchWrite).toBe(false)
    expect(d.prediction).not.toHaveProperty('settled')
  })

  it('a backed pin on the other side replaces the held number and says so', () => {
    const d = decideEstimateWrite(pinInput({ probability: 3 }), state({ confidence: 97, settled: true }), NOW)
    expect(d.prediction).toMatchObject({ confidence: 3, settledAt: NOW })
    expect(d.alert).toMatchObject({ kind: 'settled', probability: 3, sideChanged: true })
  })

  it('a drifted latched forecast goes back to its pin without the drifted band', () => {
    const d = decideEstimateWrite(input(), state({ confidence: 60, settled: true }, { heldPin: 97 }), NOW)
    expect(d.prediction).toEqual({ confidence: 97, aiCiLow: null, aiCiHigh: null, awaitingAiResolution: true })
  })

  it('with no stored pin, a latched forecast stays on the number it shows', () => {
    const d = decideEstimateWrite(input(), state({ confidence: 96, settled: true }), NOW)
    expect(d.prediction).toEqual({ confidence: 96, awaitingAiResolution: true })
  })
})

describe('decideEstimateWrite: the user-facing text', () => {
  it('only a user-triggered run touches it, and an empty summary leaves it', () => {
    const rewrite = decideEstimateWrite(input({ origin: 'analyze', summary: 'S' }), state(), NOW)
    expect(rewrite.prediction).toMatchObject({ contextUpdatedAt: NOW, detailsText: 'S' })
    expect(rewrite.rewritesUserText).toBe(true)

    const empty = decideEstimateWrite(input({ origin: 'analyze', summary: '' }), state(), NOW)
    expect(empty.prediction).toMatchObject({ contextUpdatedAt: NOW })
    expect(empty.prediction).not.toHaveProperty('detailsText')
    expect(empty.rewritesUserText).toBe(false)

    expect(decideEstimateWrite(input({ summary: 'S' }), state(), NOW).prediction).not.toHaveProperty('detailsText')
  })
})
