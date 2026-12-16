import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { visibility, previous, authMock } = vi.hoisted(() => ({ visibility: vi.fn(), previous: vi.fn(), authMock: vi.fn() }))

vi.mock('@/auth', () => ({ auth: authMock }))
vi.mock('@/lib/services/context', () => ({ getForecastVisibility: visibility, getPreviousUpdates: previous }))

import { GET } from '../route'

const call = (query: string) =>
  GET(new NextRequest(`http://localhost/api/forecasts/slug/context/previous${query}`), { params: Promise.resolve({ id: 'slug' }) })

const forecast = (over: Record<string, unknown> = {}) => ({ id: 'p1', isPublic: true, authorId: 'author', status: 'ACTIVE', ...over })

describe('GET /api/forecasts/[id]/context/previous', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authMock.mockResolvedValue(null)
  })

  it('returns the updates before the given one, of the forecast the slug names', async () => {
    visibility.mockResolvedValue(forecast())
    previous.mockResolvedValue([{ id: 's2', summary: 'x', sources: [], createdAt: new Date('2026-12-01T00:00:00Z') }])
    const res = await call('?before=s3')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ snapshots: [{ id: 's2', summary: 'x', sources: [], createdAt: '2026-12-01T00:00:00.000Z' }] })
    expect(previous).toHaveBeenCalledWith('p1', 's3')
  })

  it('400s without the update to start from', async () => {
    expect((await call('')).status).toBe(400)
    expect(visibility).not.toHaveBeenCalled()
  })

  it.each([
    ['unknown', null],
    ['private', forecast({ isPublic: false })],
    ['draft', forecast({ status: 'DRAFT' })],
    ['pending approval', forecast({ status: 'PENDING_APPROVAL' })],
  ])('404s a %s forecast for strangers without reading its updates', async (_label, row) => {
    visibility.mockResolvedValue(row)
    expect((await call('?before=s3')).status).toBe(404)
    authMock.mockResolvedValue({ user: { id: 'someone-else', role: 'USER' } })
    expect((await call('?before=s3')).status).toBe(404)
    expect(previous).not.toHaveBeenCalled()
  })
})
