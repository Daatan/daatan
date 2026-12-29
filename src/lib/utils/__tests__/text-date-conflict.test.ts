import { describe, it, expect } from 'vitest'
import { deadlineThatAgrees, findTextDateConflict, textDateConflictMessage } from '../text-date-conflict'

const now = new Date('2026-12-01T00:00:00Z')
const endOf2027 = new Date('2027-12-31T23:59:00Z')
const conflict = (resolutionRules: string, resolveByDatetime = endOf2027, claimText = 'Carlsen will return by December 31, 2027.') =>
  findTextDateConflict({ claimText, resolutionRules, resolveByDatetime }, now)

describe('findTextDateConflict (daatan#2734)', () => {
  it('finds rules that name another year than the claim and the resolution date', () => {
    const found = conflict('Resolved YES if, by December 31, 2026, Carlsen announces his return.')
    expect(found).toEqual({ field: 'rules', date: new Date('2026-12-31T23:59:59.999Z') })
    expect(textDateConflictMessage(found!, endOf2027)).toMatch(/resolution rules say.*2026.*resolution date is.*2027/)
  })

  it('finds a claim that names another date', () => {
    expect(conflict('Resolves YES on an official report.', endOf2027, 'It happens by June 15, 2027.')?.field).toBe('claim')
  })

  it.each([
    'Resolves YES if it happens before December 31, 2027.',
    'Resolves YES if it happens on or before December 31, 2027.',
    'Resolves YES if it happens before January 1, 2028.',
    'Resolves YES if a deal signed by June 1, 2027 is in force by December 31, 2027.',
    'Resolves YES if the winner of the October 27, 2026 election is sworn in.',
    'Resolves YES on an official report.',
  ])('accepts: %s', (rules) => expect(conflict(rules)).toBeNull())

  // daatan#2762: the start date was the only one read, so a correct draft was refused.
  it.each([
    'Resolves YES if a cut is announced between 2026-12-28 and December 31, 2027.',
    'ייקבע ככן אם יקרה בין 2026-12-29 ל-31 בדצמבר 2027.',
    'ייקבע ככן אם יקרה החל מ-2026-12-29 ועד 31 בדצמבר 2027.',
    'Resolves YES if it happens on or after 2026-12-29 and by December 31, 2027. Earlier events do not count.',
  ])('accepts a start date in the rules: %s', (rules) => expect(conflict(rules)).toBeNull())

  it('still finds a wrong deadline next to a start date', () => {
    expect(conflict('Resolves YES if it happens on or after 2026-12-29 and by June 30, 2027.')?.date)
      .toEqual(new Date('2027-06-30T23:59:59.999Z'))
  })

  it('accepts missing rules', () => {
    expect(findTextDateConflict({ claimText: null, resolutionRules: null, resolveByDatetime: endOf2027 }, now)).toBeNull()
  })
})

describe('deadlineThatAgrees (daatan#2762)', () => {
  const agrees = (claimText: string | null, resolutionRules: string | null) =>
    deadlineThatAgrees({ claimText, resolutionRules, resolveByDatetime: endOf2027 }, now)?.toISOString().slice(0, 10) ?? null

  it.each<[string, string | null, string | null, string | null]>([
    ['the date the rules name', 'It happens.', 'Resolves YES if it happens by June 30, 2027.', '2027-06-30'],
    ['the date both name', 'It happens by June 30, 2027.', 'Resolves YES if it happens by June 30, 2027.', '2027-06-30'],
    ['the claim\'s day when the rules are a day off', 'It happens by June 30, 2027.', 'Resolves YES if it happens before June 30, 2027.', '2027-06-30'],
    ['nothing when nothing is in conflict', 'It happens by December 31, 2027.', null, null],
    ['nothing when moving the date would contradict the claim', 'It happens by December 31, 2027.', 'Resolves YES if it happens by June 30, 2027.', null],
    ['nothing when several dates fit', null, 'A deal signed by June 1, 2027 and in force by September 1, 2027.', null],
    ['nothing when the date has passed', null, 'Resolves YES if it happens by June 30, 2026.', null],
  ])('offers %s', (_name, claimText, rules, expected) => expect(agrees(claimText, rules)).toBe(expected))
})
