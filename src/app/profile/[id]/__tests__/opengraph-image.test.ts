import { describe, it, expect, vi, beforeEach } from 'vitest'

const { findFirst } = vi.hoisted(() => ({ findFirst: vi.fn() }))

vi.mock('@/lib/prisma', () => ({ prisma: { user: { findFirst } } }))
vi.mock('next/og', () => ({
  ImageResponse: class {
    constructor(readonly element: unknown) {}
  },
}))

import Image from '../opengraph-image'

describe('/profile/[id]/opengraph-image counts', () => {
  beforeEach(() => vi.clearAllMocks())

  it('counts only forecasts an anonymous visitor may view, as the profile page does', async () => {
    findFirst.mockResolvedValue({ name: 'Alice', username: 'alice', isPublic: true, image: null, eloRating: 1500, _count: { predictions: 2, commitments: 7 } })

    await Image({ params: Promise.resolve({ id: 'alice' }) })

    const published = { isPublic: true, status: { notIn: ['DRAFT', 'PENDING_APPROVAL'] } }
    expect(findFirst.mock.calls[0][0].select._count).toEqual({
      select: { predictions: { where: published }, commitments: { where: { prediction: published } } },
    })
  })

  it('is a 404 for a non-public user', async () => {
    findFirst.mockResolvedValue({ name: 'Bob', username: 'bob', isPublic: false, image: null, eloRating: 1500, _count: { predictions: 2, commitments: 7 } })

    const res = await Image({ params: Promise.resolve({ id: 'bob' }) })

    expect((res as Response).status).toBe(404)
  })
})
