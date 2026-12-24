import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findMany: vi.fn(), count: vi.fn() },
    commitment: { groupBy: vi.fn().mockResolvedValue([]), findMany: vi.fn().mockResolvedValue([]) },
  },
}))
vi.mock('@/lib/services/moderation', () => ({ checkContent: vi.fn() }))

import { prisma } from '@/lib/prisma'
import { GET } from '../route'

const NOW = new Date('2026-12-24T09:00:00Z')
const findMany = vi.mocked(prisma.prediction.findMany)

/** The deadline filter the list was loaded with, when the 6th nearest forecast is due at `sixth`. */
async function windowFor(sixth: string | null, extra = '') {
  findMany.mockResolvedValueOnce((sixth ? [{ resolveByDatetime: new Date(sixth) }] : []) as never)
  await GET(new NextRequest(`http://localhost/api/forecasts?status=ACTIVE&closingSoon=true&sortOrder=asc${extra}`))
  return findMany.mock.calls[1][0]!.where!.resolveByDatetime
}

describe('GET /api/forecasts?closingSoon=true', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    findMany.mockReset().mockResolvedValue([])
    vi.mocked(prisma.prediction.count).mockResolvedValue(0)
  })
  afterEach(() => vi.useRealTimers())

  it('keeps the 7-day window when 6 forecasts are due inside it', async () => {
    expect(await windowFor('2026-12-26T12:00:00Z')).toEqual({ gte: NOW, lte: new Date('2026-12-31T09:00:00Z') })
  })

  it('stretches to the end of the day of the 6th nearest forecast', async () => {
    expect(await windowFor('2027-02-10T08:00:00Z')).toEqual({ gte: NOW, lte: new Date('2027-02-10T23:59:59.999Z') })
  })

  it('shows every open forecast when fewer than 6 are left', async () => {
    expect(await windowFor(null)).toEqual({ gte: NOW })
  })

  it('looks for the 6th nearest inside the chosen topic, public and active only', async () => {
    await windowFor(null, '&tags=Sports')
    expect(findMany.mock.calls[0][0]).toMatchObject({
      where: { status: 'ACTIVE', isPublic: true, tags: { some: { slug: { in: ['sports'] } } }, resolveByDatetime: { gte: NOW } },
      orderBy: { resolveByDatetime: 'asc' },
      skip: 5,
      take: 1,
    })
  })
})
