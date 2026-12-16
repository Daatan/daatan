import { describe, it, expect } from 'vitest'
import { PROMPTS } from '../bedrock-prompts'
import { keepStartDate } from '../startDate'

const DATED = 'Resolves YES if Bitcoin trades at or above $100,000 at any time on or after 2026-12-16 and by December 31, 2027.'

describe('keepStartDate (#2589)', () => {
  it('puts back a start date the rewrite dropped', () => {
    expect(keepStartDate(DATED, 'Resolves YES if it trades there by December 31, 2027.'))
      .toBe('Resolves YES if it trades there by December 31, 2027. Only an occurrence on or after 2026-12-16 counts; earlier ones do not.')
  })

  it('reads a written-out date too', () => {
    expect(keepStartDate('A strike on or after December 16, 2026 counts.', 'A strike counts.'))
      .toBe('A strike counts. Only an occurrence on or after December 16, 2026 counts; earlier ones do not.')
  })

  it('leaves a rewrite alone when it kept the date, is empty, or had none to keep', () => {
    const kept = 'YES if it trades there on or after December 16, 2026.'
    expect(keepStartDate(DATED, kept)).toBe(kept)
    expect(keepStartDate(DATED, '')).toBe('')
    expect(keepStartDate('YES if it trades there by 2027-12-31.', 'YES if it does.')).toBe('YES if it does.')
  })
})

// Live case cmllhfvni0001lgvjteteitgd, "Bitcoin will reach $100k by end of 2026": above $100k in
// October 2025, so true on the day it was created. scripts/check-start-date.ts measures the rule.
describe('express-prediction: rule 9b, the day the event counts from (#2589)', () => {
  const rule = PROMPTS['express-prediction'].split('\n9b. ')[1].split('\n9c. ')[0]

  it('asks for a start date without repeat wording in the claim', () => {
    expect(rule).toMatch(/only an occurrence on or after \{\{currentDate\}\} counts/)
    expect(rule).toMatch(/even when the claim has no word like "new" or "again"/)
  })

  it('gives the Bitcoin example a start date', () => {
    expect(rule).toMatch(/Bitcoin trades at or above \$200,000 at any time on or after \{\{currentDate\}\}/)
  })

  it('excepts claims where earlier results are part of the answer', () => {
    expect(rule).toMatch(/any count, total or average\. Then the rules must not mention \{\{currentDate\}\} at all/)
  })
})
