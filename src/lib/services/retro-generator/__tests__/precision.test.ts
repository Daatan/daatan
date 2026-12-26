import { describe, it, expect } from 'vitest'
import { draftFigures, unneededFigures } from '../precision'
import type { PoolReport } from '../types'
import { PRECISION_CASES } from './precision.cases'

const report = (publishedDate: string | null, claim: string, quote: string | null = null): PoolReport =>
  ({ url: 'https://a.com/1', source: 'a.com', publishedDate, claim, quote })

const EVENT_DAY = '2026-11-17'

describe('unneededFigures on the recorded cases (daatan#2237)', () => {
  it.each(PRECISION_CASES)('$id', ({ claim, flagged }) => {
    expect(unneededFigures(claim, [], EVENT_DAY)).toEqual(flagged)
  })

  it('flags no question the issue reads as good, apart from the one threshold code cannot know', () => {
    const lost = PRECISION_CASES.filter((c) => c.wanted === 'keep' && c.flagged.length > 0).map((c) => c.id)
    expect(lost).toEqual(['correction_10'])
  })
})

describe('unneededFigures', () => {
  const claim = 'The index will enter a 10% correction by {DEADLINE}.'

  it('keeps a figure a report carried before the event day', () => {
    expect(unneededFigures(claim, [report('2026-11-12', 'Analysts expect a 10% fall')], EVENT_DAY)).toEqual([])
    expect(unneededFigures(claim, [report('2026-11-12', 'Analysts speak', 'a fall of ten percent')], EVENT_DAY)).toEqual([])
  })

  it('does not count a report from the event day or an undated one', () => {
    const reports = [report('2026-11-17T09:00:00Z', 'The index fell 10%'), report(null, 'The index fell 10%')]
    expect(unneededFigures(claim, reports, EVENT_DAY)).toEqual(['10'])
  })

  it('keeps a figure beside a threshold that matters by itself', () => {
    expect(unneededFigures('The bill will pass with a majority of 61 by {DEADLINE}.', [], EVENT_DAY)).toEqual([])
  })

  it('does not read dates, ordinals or compounds as figures', () => {
    const text = 'On 24 November 2026 the 25th Knesset will back a two-state plan and F-35 sales at the G20 by {DEADLINE}.'
    expect(unneededFigures(text, [], EVENT_DAY)).toEqual([])
  })

  it('reads amounts with separators and decimals', () => {
    expect(unneededFigures('The deal will free 1,700 prisoners for $2.5 billion by {DEADLINE}.', [], EVENT_DAY)).toEqual(['1,700', '2.5'])
  })
})

describe('draftFigures', () => {
  // As frozenEvidence stores them, and with the deadline already written into the claim.
  const claim = 'The opposition will file a request with 67 MK signatures by November 30, 2026.'
  const stored = (publishedDate: string) => ({
    eventDate: new Date(`${EVENT_DAY}T00:00:00Z`),
    evidence: { reports: [{ url: 'https://a.com/1', source: 'a.com', publishedDate, claim: 'They have 67 signatures' }] },
  })

  it('reads the figure but not the deadline, and clears once the question is rewritten', () => {
    expect(draftFigures(claim, stored('2026-11-17T09:00:00Z'))).toEqual(['67'])
    expect(draftFigures('The opposition will file a request by November 30, 2026.', stored('2026-11-17T09:00:00Z'))).toEqual([])
  })

  it('keeps a figure reported before the event day', () => {
    expect(draftFigures(claim, stored('2026-11-12T09:00:00Z'))).toEqual([])
  })

  it.each([null, {}, { reports: 'x' }])('says nothing about a row without readable reports: %j', (evidence) => {
    expect(draftFigures(claim, { eventDate: new Date(), evidence })).toEqual([])
    expect(draftFigures(claim, { eventDate: null, evidence: { reports: [] } })).toEqual([])
  })
})
