import { describe, it, expect } from 'vitest'
import { withIsraeliElectionsTag, ISRAELI_ELECTIONS_2026_TAG } from '../forecast-tags'

const T = ISRAELI_ELECTIONS_2026_TAG

describe('withIsraeliElectionsTag', () => {
  it('replaces generic Elections with the 2026 tag (the Joint List / Eisenkot case)', () => {
    expect(
      withIsraeliElectionsTag(
        ['politics', 'Elections', 'Israel'],
        'The Joint List will vote in favor of a government led by Gadi Eisenkot in a vote of confidence by December 31, 2026.',
      ),
    ).toEqual([T, 'politics', 'Israel'])
  })

  it.each([
    'Likud and Yesh Atid will agree on a coalition agreement by 2026-12-31',
    'Bennett will merge his party with Lapid before the Knesset election',
    'Netanyahu will form the next government after the election',
    'נתניהו יקים את הממשלה הבאה אחרי הבחירות',
  ])('adds the tag for Israeli election / coalition claims: %s', text => {
    expect(withIsraeliElectionsTag(['Politics'], text)).toContain(T)
  })

  it.each([
    'Bitcoin will reach $200k by the end of 2026',
    'France will hold snap elections by December 2026',
    'Israel will win Eurovision 2027',
    'The US Fed will cut rates in the next meeting',
  ])('leaves unrelated forecasts alone: %s', text => {
    expect(withIsraeliElectionsTag(['Elections'], text)).not.toContain(T)
  })

  it('keeps an existing 2026 tag and still drops generic Elections', () => {
    expect(withIsraeliElectionsTag([T, 'Elections'], 'anything')).toEqual([T])
  })

  it('stays within the tag cap', () => {
    const out = withIsraeliElectionsTag(['a', 'b', 'c', 'd', 'e'], 'Knesset election polls')
    expect(out).toHaveLength(5)
    expect(out[0]).toBe(T)
  })
})
