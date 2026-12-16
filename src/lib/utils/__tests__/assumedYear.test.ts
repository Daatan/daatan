import { describe, it, expect } from 'vitest'
import { findAssumedYear } from '../assumedYear'

const now = new Date('2026-12-16T13:25:00Z')
const june2027 = '2027-06-30T23:59:59Z'

describe('findAssumedYear (daatan#2586)', () => {
  it('flags the input from the report and offers the following June', () => {
    expect(findAssumedYear('Israel will reopen its ambassy in Dublin - tin June', june2027, now))
      .toEqual({ month: 5, otherYear: 2028 })
  })

  it.each([
    ['Израиль откроет посольство в Дублине до конца июня'],
    ['ישראל תפתח מחדש את השגרירות בדבלין עד סוף יוני'],
    ['השגרירות תיפתח ביוני'],
    ['Israelo remalfermos sian ambasadon ĝis junio'],
  ])('reads the month in the other site languages: %s', (input) => {
    expect(findAssumedYear(input, june2027, now)).toEqual({ month: 5, otherYear: 2028 })
  })

  it('"before June" resolves on May 31 and still means June', () => {
    expect(findAssumedYear('The embassy reopens before June', '2027-05-31T23:59:59Z', now))
      .toEqual({ month: 5, otherYear: 2028 })
  })

  it('"before January" resolves in the year before the one it names', () => {
    expect(findAssumedYear('The embassy reopens before January', '2027-12-31T23:59:59Z', new Date('2027-03-01T00:00:00Z')))
      .toEqual({ month: 0, otherYear: 2029 })
  })

  it('offers the nearer year when the draft skipped it', () => {
    expect(findAssumedYear('The embassy reopens by June', '2028-06-30T23:59:59Z', now))
      .toEqual({ month: 5, otherYear: 2027 })
  })

  it.each([
    ['the year is written', 'The embassy reopens by June 30, 2027'],
    ['the year is short', "The embassy reopens by June '27"],
    ['the year is relative', 'The embassy reopens by June next year'],
    ['the year is relative, in Russian', 'Посольство откроют в июне следующего года'],
    ['the year is relative, in Hebrew', 'השגרירות תיפתח ביוני בשנה הבאה'],
    ['no month is named', 'The embassy reopens soon'],
    ['the month is not the one the date fell in', 'The October ceasefire will hold'],
    ['the name is part of another word', 'Juneau will get an embassy'],
  ])('stays silent when %s', (_why, input) => {
    expect(findAssumedYear(input, june2027, now)).toBeNull()
  })

  it('stays silent about a month that is nearly here', () => {
    expect(findAssumedYear('A new model in January', '2027-01-31T23:59:59Z', now)).toBeNull()
  })

  it('another year in the input does not count as the one for the deadline', () => {
    expect(findAssumedYear('The coalition formed after the 2026 election collapses by June', june2027, now))
      .toEqual({ month: 5, otherYear: 2028 })
  })

  it('returns null for an unreadable date', () => {
    expect(findAssumedYear('by June', 'not a date', now)).toBeNull()
  })
})
