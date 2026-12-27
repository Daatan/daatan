import { describe, it, expect } from 'vitest'
import { cutoffFromOutcomeTime, needsOutcomeTime, outcomeTimeSchema } from '../outcome-time'

const now = new Date('2026-12-27T12:00:00Z')
const forecast = { claimDeadline: new Date('2026-12-20T23:59:59Z'), resolveByDatetime: new Date('2026-12-31T23:59:59Z') }

describe('cutoffFromOutcomeTime (daatan#2739)', () => {
  it('uses the reported time and its article', () => {
    expect(cutoffFromOutcomeTime({ kind: 'event', at: '2026-12-10T22:13:00+02:00', url: 'https://a/1' }, forecast, [], now)).toMatchObject({
      status: 'approved', cutoffAt: new Date('2026-12-10T20:13:00Z'), evidenceUrls: ['https://a/1'],
    })
  })
  it('refuses a time in the future', () => {
    expect(cutoffFromOutcomeTime({ kind: 'event', at: '2026-12-28T00:00:00Z', url: 'https://a/1' }, forecast, [], now)).toHaveProperty('error')
  })
  it('uses the claim deadline, the one the early-resolution gate uses', () => {
    expect(cutoffFromOutcomeTime({ kind: 'deadline' }, forecast, ['https://a/2'], now)).toMatchObject({
      status: 'approved', cutoffAt: forecast.claimDeadline, evidenceUrls: ['https://a/2'],
    })
  })
  it('refuses a deadline that is missing or has not passed', () => {
    expect(cutoffFromOutcomeTime({ kind: 'deadline' }, { resolveByDatetime: forecast.resolveByDatetime }, [], now)).toHaveProperty('error')
    expect(cutoffFromOutcomeTime({ kind: 'deadline' }, {}, [], now)).toHaveProperty('error')
  })
  it('records "cannot be established" without a time', () => {
    expect(cutoffFromOutcomeTime({ kind: 'unknown' }, forecast, [], now)).toMatchObject({ status: 'insufficient', cutoffAt: null })
  })
})

it('needs an answer only where sources are scored', () => {
  expect(needsOutcomeTime('BINARY', 'correct')).toBe(true)
  expect(needsOutcomeTime('BINARY', 'wrong')).toBe(true)
  expect(needsOutcomeTime('BINARY', 'void')).toBe(false)
  expect(needsOutcomeTime('MULTIPLE_CHOICE', 'correct')).toBe(false)
})

it('refuses a time without an offset', () => {
  expect(outcomeTimeSchema.safeParse({ kind: 'event', at: '2026-12-10T20:13:00', url: 'https://a/1' }).success).toBe(false)
})
