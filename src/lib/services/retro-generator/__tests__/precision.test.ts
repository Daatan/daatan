import { describe, it, expect } from 'vitest'
import { unneededFigures } from '../precision'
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
