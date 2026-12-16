import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { findFirst, voters, authMock } = vi.hoisted(() => ({ findFirst: vi.fn(), voters: vi.fn(), authMock: vi.fn() }))

vi.mock('@/auth', () => ({ auth: authMock }))
vi.mock('@/lib/prisma', () => ({ prisma: { prediction: { findFirst } } }))
vi.mock('@/lib/services/forecast-sources', () => ({ getForecastVoters: voters }))

import { GET } from '../route'

const call = (query: string) =>
  GET(new NextRequest(`http://localhost/api/forecasts/slug/outlet-articles${query}`), { params: Promise.resolve({ id: 'slug' }) })

const forecast = (over: Record<string, unknown> = {}) => ({ id: 'p1', isPublic: true, authorId: 'author', status: 'ACTIVE', ...over })
const voter = (url: string, stance: number | null) => ({ url, stance, certainty: 0.5, claim: 'not sent' })

describe('GET /api/forecasts/[id]/outlet-articles', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authMock.mockResolvedValue(null)
  })

  it('returns the voting articles of the asked outlet only, strongest first', async () => {
    findFirst.mockResolvedValue(forecast())
    voters.mockResolvedValue([
      voter('https://www.ynet.co.il/1', 0.2), voter('https://bbc.com/1', 1),
      voter('https://ynet.co.il/2', -0.9), voter('https://ynet.co.il/3', null),
    ])
    const res = await call('?outlet=ynet.co.il')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      articles: [
        { url: 'https://ynet.co.il/2', stance: -0.9, certainty: 0.5 },
        { url: 'https://www.ynet.co.il/1', stance: 0.2, certainty: 0.5 },
      ],
    })
    expect(voters).toHaveBeenCalledWith('p1')
  })

  it('400s without an outlet', async () => {
    expect((await call('')).status).toBe(400)
    expect(findFirst).not.toHaveBeenCalled()
  })

  it.each([
    ['unknown', null],
    ['private', forecast({ isPublic: false })],
    ['draft', forecast({ status: 'DRAFT' })],
    ['pending approval', forecast({ status: 'PENDING_APPROVAL' })],
  ])('404s a %s forecast for strangers without reading its articles', async (_label, row) => {
    findFirst.mockResolvedValue(row)
    expect((await call('?outlet=ynet.co.il')).status).toBe(404)
    authMock.mockResolvedValue({ user: { id: 'someone-else', role: 'USER' } })
    expect((await call('?outlet=ynet.co.il')).status).toBe(404)
    expect(voters).not.toHaveBeenCalled()
  })
})
