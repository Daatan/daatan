import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const { findFirst, auth, getGlickoHistory } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  auth: vi.fn(),
  getGlickoHistory: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findFirst } } }))
vi.mock('@/auth', () => ({ auth }))
vi.mock('@/lib/services/expertise', () => ({ getGlickoHistory }))

import { GET } from '../route'

const POINTS = [{ date: '2026-01-02', mu: 1540, sigma: 300 }]
const get = (id = 'dana', query = '') =>
  GET(new NextRequest(`http://localhost/api/profile/${id}/glicko-history${query}`), {
    params: Promise.resolve({ id }),
  })

describe('GET /api/profile/[id]/glicko-history', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getGlickoHistory.mockResolvedValue(POINTS)
    auth.mockResolvedValue(null)
  })

  it('returns a public profile to a signed-out visitor', async () => {
    findFirst.mockResolvedValue({ id: 'u1', isPublic: true })
    const res = await get('dana', '?tag=economy')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ points: POINTS })
    expect(getGlickoHistory).toHaveBeenCalledWith('u1', 'economy')
  })

  it.each([
    ['a signed-out visitor', null],
    ['another user', { user: { id: 'u2', role: 'USER' } }],
  ])('answers %s on a private profile exactly as for an unknown id', async (_who, session) => {
    auth.mockResolvedValue(session)
    findFirst.mockResolvedValue({ id: 'u1', isPublic: false })
    const refused = await get()
    findFirst.mockResolvedValue(null)
    const unknown = await get('nobody')

    expect(refused.status).toBe(404)
    expect(unknown.status).toBe(404)
    expect(await refused.json()).toEqual(await unknown.json())
    expect(getGlickoHistory).not.toHaveBeenCalled()
  })

  it('returns a private profile to its owner', async () => {
    auth.mockResolvedValue({ user: { id: 'u1', role: 'USER' } })
    findFirst.mockResolvedValue({ id: 'u1', isPublic: false })
    const res = await get()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ points: POINTS })
  })
})
