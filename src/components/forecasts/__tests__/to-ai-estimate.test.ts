import { describe, it, expect } from 'vitest'
import { toAiEstimate, type Snapshot } from '@/components/forecasts/ContextTimeline'

const snap = (over: Partial<Snapshot>): Snapshot => ({
  id: 's1',
  summary: '',
  sources: [],
  createdAt: '2026-12-12T00:00:00.000Z',
  externalProbability: 67,
  oracleSnapshot: { mean: 67, std: 10, ciLow: 55, ciHigh: 78, articlesUsed: 12 } as Snapshot['oracleSnapshot'],
  ...over,
})

// daatan#2525: on an open-ended forecast the write publishes the pool glided by its evidence
// age, so the row's own number and CI are the raw pool's, not what the page shows.
describe('toAiEstimate — the gauge gets the published number', () => {
  it('uses the row as is when the write published its own number', () => {
    expect(toAiEstimate(snap({ publishedProbability: 67 }))).toMatchObject({ probability: 67, ciLow: 55, ciHigh: 78 })
    expect(toAiEstimate(snap({}))).toMatchObject({ probability: 67, ciLow: 55, ciHigh: 78 })
  })

  it('uses the published number and the band published with it on a glided write', () => {
    const est = toAiEstimate(snap({ publishedProbability: 28, meta: { glide: { c: 0.3, ciLow: 21, ciHigh: 36 } } }))
    expect(est).toMatchObject({ probability: 28, ciLow: 21, ciHigh: 36 })
  })

  it('gives no band when the published number differs and none was recorded (a held write)', () => {
    const est = toAiEstimate(snap({ publishedProbability: 41, meta: { glide: { cause: 'held' } } }))
    expect(est).toMatchObject({ probability: 41 })
    expect(est).not.toHaveProperty('ciLow')
    expect(est).not.toHaveProperty('ciHigh')
  })

  it('reads a write that kept the pin as settled, at the pin (daatan#2558)', () => {
    const est = toAiEstimate(snap({ externalProbability: 12, publishedProbability: 3, meta: { latchHold: { pool: 12, pin: 3 } } }))
    expect(est).toMatchObject({ probability: 3, settled: true })
    expect(toAiEstimate(snap({}))).toMatchObject({ settled: false })
  })
})
