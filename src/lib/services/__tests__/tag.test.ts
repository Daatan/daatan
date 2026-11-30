import { describe, it, expect, vi } from 'vitest'
import { getTagBySlug, getVisibleTagPredictionCount, VISIBLE_TAG_PREDICTION_WHERE } from '@/lib/services/tag'
import { isForecastViewableByVisitor } from '@/lib/forecast-visibility'

const { mockFindUnique, mockCount } = vi.hoisted(() => ({
  mockFindUnique: vi.fn(),
  mockCount: vi.fn(),
}))

vi.mock('@/lib/prisma', () => ({
  prisma: {
    tag: {
      findUnique: mockFindUnique,
    },
    prediction: {
      count: mockCount,
    },
  },
}))

describe('getTagBySlug', () => {
  it('returns the tag with its count of forecasts an anonymous visitor may view', async () => {
    mockFindUnique.mockResolvedValue({
      id: 'tag1',
      name: 'Chess',
      slug: 'chess',
      _count: { predictions: 5 },
    })

    const result = await getTagBySlug('chess')

    expect(result).toEqual({ id: 'tag1', name: 'Chess', slug: 'chess', count: 5 })
    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { slug: 'chess' },
      select: {
        id: true,
        name: true,
        slug: true,
        _count: { select: { predictions: { where: { isPublic: true, status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] } } } } },
      },
    })
  })

  it('returns null when no tag matches the slug', async () => {
    mockFindUnique.mockResolvedValue(null)

    const result = await getTagBySlug('nonexistent')

    expect(result).toBeNull()
  })
})

describe('getVisibleTagPredictionCount', () => {
  it('counts only active, public predictions for the given tag', async () => {
    mockCount.mockResolvedValue(7)

    const result = await getVisibleTagPredictionCount('tag1')

    expect(result).toBe(7)
    expect(mockCount).toHaveBeenCalledWith({
      where: { status: 'ACTIVE', isPublic: true, tags: { some: { id: 'tag1' } } },
    })
  })
})

// Narrower than the shared rule on purpose (ACTIVE only): everything a tag page lists is
// viewable by an anonymous visitor (#2218).
describe('VISIBLE_TAG_PREDICTION_WHERE', () => {
  it('matches only forecasts an anonymous visitor may view', () => {
    const statuses = ['DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'PENDING', 'RESOLVED_CORRECT', 'RESOLVED_WRONG', 'VOID', 'UNRESOLVABLE']
    const matched: string[] = []
    for (const status of statuses) {
      for (const isPublic of [true, false]) {
        const f = { status, isPublic, authorId: 'author-1' }
        if (f.status !== VISIBLE_TAG_PREDICTION_WHERE.status || f.isPublic !== VISIBLE_TAG_PREDICTION_WHERE.isPublic) continue
        matched.push(status)
        expect(isForecastViewableByVisitor(f, {})).toBe(true)
      }
    }
    expect(matched).toEqual(['ACTIVE'])
  })
})
