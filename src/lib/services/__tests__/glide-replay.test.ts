import { describe, it, expect } from 'vitest'
import { parseReplayExport, replayRow, summarizeReplay, type ReplayRow } from '@/lib/services/glide-replay'
import { glideFromEvidenceAge } from '@/lib/services/evidence-glide'

const row = (over: Partial<ReplayRow> = {}): ReplayRow => ({
  id: 'f1',
  slug: 'a-forecast',
  at: '2026-12-01T00:00:00.000Z',
  direction: 'ARRIVAL',
  claimDeadline: '2026-12-31T00:00:00.000Z',
  resolveByDatetime: '2026-12-31T00:00:00.000Z',
  tauLeadDays: 0,
  pool: 60,
  evidenceAgeDays: 10,
  ...over,
})

/** What the app's own function publishes for the default row: 30 days left, 10 days of age. */
const expected = glideFromEvidenceAge({
  pool: 60,
  evidenceAgeDays: 10,
  now: new Date('2026-12-01T00:00:00.000Z'),
  claimDeadline: new Date('2026-12-31T00:00:00.000Z'),
  claimStart: null,
  resolveByDatetime: new Date('2026-12-31T00:00:00.000Z'),
  tauLeadDays: 0,
  direction: 'ARRIVAL',
})!

describe('replayRow', () => {
  it('recomputes the number the app publishes and calls an equal stored number the same', () => {
    const r = replayRow(row({ published: expected.p, storedTEff: expected.tEff.toISOString() }))
    expect(r.recomputed).toBe(expected.p)
    expect(r.c).toBeCloseTo(0.75, 10)
    expect(r.cause).toBe('glide')
    expect(r).toMatchObject({ delta: 0, verdict: 'same' })
  })

  it('reports a stored number the math no longer gives as a difference', () => {
    const r = replayRow(row({ published: expected.p + 7, storedTEff: expected.tEff.toISOString() }))
    expect(r).toMatchObject({ delta: -7, verdict: 'differs' })
  })

  it('blames an edited forecast, not the math, when the stored tEff is not the current one', () => {
    // The row was written when the deadline was a month earlier.
    const r = replayRow(row({ published: 5, storedTEff: '2026-12-01T00:00:00.000Z' }))
    expect(r.verdict).toBe('forecast-edited')
  })

  it('prices a row with the window start stored in it', () => {
    const r = replayRow(row({ claimStart: '2026-12-10T00:00:00.000Z', published: 60 }))
    expect(r).toMatchObject({ recomputed: 60, c: 1, verdict: 'same' })
  })

  it('only prices a row that has no stored number', () => {
    const r = replayRow(row())
    expect(r).toMatchObject({ recomputed: expected.p, stored: null, delta: null, verdict: 'no-stored-number' })
  })

  it('a held write keeps the standing number', () => {
    const r = replayRow(row({ evidenceAgeDays: null, standing: 23, published: 23 }))
    expect(r).toMatchObject({ recomputed: 23, cause: 'held', c: null, verdict: 'same' })
  })

  it('does not invent a difference for a held write whose standing number is not in the export', () => {
    const r = replayRow(row({ evidenceAgeDays: null, published: 23 }))
    expect(r).toMatchObject({ recomputed: null, delta: null, verdict: 'held-no-standing' })
  })

  it('publishes the raw pool once the horizon has passed and the evidence is newer than it', () => {
    const r = replayRow(row({ at: '2027-01-10T00:00:00.000Z', evidenceAgeDays: 2, published: 60 }))
    expect(r).toMatchObject({ recomputed: 60, cause: 'raw-pool', c: null, verdict: 'same' })
  })

  it('pins when the horizon has passed and the evidence is older than it', () => {
    const r = replayRow(row({ at: '2027-01-10T00:00:00.000Z', evidenceAgeDays: 30 }))
    expect(r).toMatchObject({ recomputed: 3, cause: 'pin', c: 0 })
  })

  it('glides the pool band with the point', () => {
    const r = replayRow(row({ ciLow: 40, ciHigh: 80 }))
    expect(r.band!.aiCiLow!).toBeLessThanOrEqual(r.recomputed!)
    expect(r.band!.aiCiHigh!).toBeGreaterThanOrEqual(r.recomputed!)
    expect(r.band!.aiCiHigh!).toBeLessThan(80)
  })

  it('--now prices the same pool later, with the evidence older by the time elapsed', () => {
    const now = new Date('2026-12-16T00:00:00.000Z')
    const r = replayRow(row(), { now })
    // 15 days left, 25 days of age.
    expect(r.evidenceAgeDays).toBeCloseTo(25, 10)
    expect(r.c).toBeCloseTo(15 / 40, 10)
    expect(r.recomputed!).toBeLessThan(expected.p)
    expect(r.pricedAt).toBe(now.toISOString())
  })
})

describe('summarizeReplay', () => {
  it('counts verdicts, causes and the size of the moves', () => {
    const results = [
      replayRow(row({ published: expected.p })),
      replayRow(row({ published: expected.p + 12 })),
      replayRow(row({ published: expected.p - 2 })),
      replayRow(row()),
    ]
    const s = summarizeReplay(results)
    expect(s.rows).toBe(4)
    expect(s.byVerdict).toMatchObject({ same: 1, differs: 2, 'no-stored-number': 1 })
    expect(s.byCause.glide).toBe(4)
    expect(s).toMatchObject({ compared: 3, lower: 1, higher: 1, maxAbsDelta: 12, movedTenOrMore: 1 })
    expect(s.meanDelta).toBeCloseTo(-10 / 3, 10)
  })

  it('has no deltas to report when nothing was stored', () => {
    expect(summarizeReplay([replayRow(row())])).toMatchObject({ compared: 0, meanDelta: null, maxAbsDelta: null })
  })
})

describe('parseReplayExport', () => {
  const good = JSON.stringify(row())

  it('reads one row per line and skips psql framing', () => {
    expect(parseReplayExport(`BEGIN\n${good}\n\n${good}\nROLLBACK\n`)).toHaveLength(2)
  })

  it('refuses a row it cannot use instead of dropping it', () => {
    expect(() => parseReplayExport('{"id": "f1"')).toThrow('line 1: not valid JSON')
    expect(() => parseReplayExport(JSON.stringify({ ...row(), direction: 'arrival' }))).toThrow('direction')
    expect(() => parseReplayExport(JSON.stringify({ ...row(), pool: undefined }))).toThrow('"pool"')
    expect(() => parseReplayExport(JSON.stringify({ ...row(), evidenceAgeDays: undefined }))).toThrow('"evidenceAgeDays"')
    expect(() => parseReplayExport(JSON.stringify({ ...row(), at: 'yesterday' }))).toThrow('"at" is not a date')
  })
})
