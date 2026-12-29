import { describe, it, expect } from 'vitest'
import { findTextDateConflict, textDateConflictMessage } from '../text-date-conflict'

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

  it('accepts missing rules', () => {
    expect(findTextDateConflict({ claimText: null, resolutionRules: null, resolveByDatetime: endOf2027 }, now)).toBeNull()
  })
})
