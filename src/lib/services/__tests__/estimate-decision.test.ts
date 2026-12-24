import { describe, expect, it } from 'vitest'
import { decideEstimateWrite, type EstimateState, type RecordEstimateInput } from '@/lib/services/context'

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
