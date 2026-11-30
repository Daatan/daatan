import { describe, it, expect } from 'vitest'
import { isForecastViewableByVisitor, PUBLISHED_FORECAST_SQL, publishedForecastWhere, visibleForecastWhere } from '../forecast-visibility'

const baseForecast = {
  isPublic: true,
  status: 'ACTIVE',
  author: { id: 'author-1' },
}

describe('isForecastViewableByVisitor', () => {
  it('lets anyone view a public ACTIVE forecast', () => {
    expect(isForecastViewableByVisitor(baseForecast, {})).toBe(true)
    expect(isForecastViewableByVisitor(baseForecast, { userId: 'someone' })).toBe(true)
  })

  it('lets anyone view public RESOLVED_CORRECT/RESOLVED_WRONG/PENDING', () => {
    for (const status of ['RESOLVED_CORRECT', 'RESOLVED_WRONG', 'PENDING']) {
      expect(isForecastViewableByVisitor({ ...baseForecast, status }, {})).toBe(true)
    }
  })

  it('hides DRAFT and PENDING_APPROVAL from anonymous viewers', () => {
    for (const status of ['DRAFT', 'PENDING_APPROVAL']) {
      expect(isForecastViewableByVisitor({ ...baseForecast, status }, {})).toBe(false)
    }
  })

  it('still allows VOID and UNRESOLVABLE viewing — committed users may need to look back', () => {
    for (const status of ['VOID', 'UNRESOLVABLE']) {
      expect(isForecastViewableByVisitor({ ...baseForecast, status }, {})).toBe(true)
    }
  })

  it('hides non-public forecasts from anonymous viewers', () => {
    expect(isForecastViewableByVisitor({ ...baseForecast, isPublic: false }, {})).toBe(false)
  })

  it('lets the author view their own forecast in any state', () => {
    const visitor = { userId: 'author-1' }
    for (const status of ['DRAFT', 'PENDING_APPROVAL', 'VOID', 'UNRESOLVABLE', 'ACTIVE']) {
      expect(isForecastViewableByVisitor({ ...baseForecast, status, isPublic: false }, visitor))
        .toBe(true)
    }
  })

  it('lets ADMIN and APPROVER view any forecast', () => {
    const draft = { ...baseForecast, status: 'PENDING_APPROVAL', isPublic: false }
    expect(isForecastViewableByVisitor(draft, { role: 'ADMIN' })).toBe(true)
    expect(isForecastViewableByVisitor(draft, { role: 'APPROVER' })).toBe(true)
  })

  it('does not grant viewing to non-admin USER role', () => {
    const draft = { ...baseForecast, status: 'DRAFT' }
    expect(isForecastViewableByVisitor(draft, { userId: 'someone-else', role: 'USER' })).toBe(false)
  })

  it('accepts a bare authorId in place of author.id', () => {
    const draft = { isPublic: true, status: 'DRAFT', authorId: 'author-1' }
    expect(isForecastViewableByVisitor(draft, { userId: 'author-1' })).toBe(true)
    expect(isForecastViewableByVisitor(draft, { userId: 'someone-else' })).toBe(false)
  })
})

describe('visibleForecastWhere', () => {
  const published = { isPublic: true, status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] } }

  it('limits an anonymous visitor to public, published forecasts', () => {
    expect(visibleForecastWhere({})).toEqual(published)
    expect(publishedForecastWhere()).toEqual(published)
  })

  it('adds the signed-in user\'s own forecasts', () => {
    expect(visibleForecastWhere({ userId: 'u1', role: 'USER' })).toEqual({
      OR: [{ authorId: 'u1' }, published],
    })
  })

  it('applies no filter for ADMIN and APPROVER', () => {
    expect(visibleForecastWhere({ userId: 'a1', role: 'ADMIN' })).toBeUndefined()
    expect(visibleForecastWhere({ userId: 'a2', role: 'APPROVER' })).toBeUndefined()
  })

  // The filter and the per-forecast check are one rule: every combination agrees.
  it('agrees with isForecastViewableByVisitor on every status, flag and visitor', () => {
    const statuses = ['DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'PENDING', 'RESOLVED_CORRECT', 'RESOLVED_WRONG', 'VOID', 'UNRESOLVABLE']
    const visitors = [{}, { userId: 'author-1', role: 'USER' }, { userId: 'other', role: 'USER' }, { userId: 'r', role: 'RESOLVER' }]
    const matches = (where: ReturnType<typeof visibleForecastWhere>, f: { isPublic: boolean; status: string; authorId: string }): boolean => {
      if (!where) return true
      if (where.OR) return (where.OR as { authorId?: string }[]).some((c) => c.authorId ? c.authorId === f.authorId : matches(c, f))
      return f.isPublic === where.isPublic && !(where.status as { notIn: string[] }).notIn.includes(f.status)
    }
    for (const status of statuses) {
      for (const isPublic of [true, false]) {
        const f = { isPublic, status, authorId: 'author-1' }
        for (const v of visitors) {
          expect(matches(visibleForecastWhere(v), f)).toBe(isForecastViewableByVisitor(f, v))
        }
      }
    }
  })
})

describe('PUBLISHED_FORECAST_SQL', () => {
  it('is publishedForecastWhere as a raw-SQL condition on the `p` alias', () => {
    const where = publishedForecastWhere()
    expect(PUBLISHED_FORECAST_SQL.text).toBe('p."isPublic" AND p.status::text NOT IN ($1,$2)')
    expect(where.isPublic).toBe(true)
    expect(PUBLISHED_FORECAST_SQL.values).toEqual((where.status as { notIn: string[] }).notIn)
  })
})
