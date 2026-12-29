import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findUnique: vi.fn() },
    retroSimulation: { findUnique: vi.fn() },
    predictionOutcomeCutoff: { create: vi.fn() },
  },
}))
vi.mock('@/lib/services/evidence-pool', () => ({ refreshCredibilityFeedback: vi.fn() }))

import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'
import { refreshCredibilityFeedback } from '@/lib/services/evidence-pool'
import { POST } from '../[id]/outcome-cutoff/route'

const refresh = vi.mocked(refreshCredibilityFeedback)
const create = vi.mocked(prisma.predictionOutcomeCutoff.create)

const call = () =>
  POST(
    new NextRequest('http://localhost/api/admin/forecasts/p1/outcome-cutoff', {
      method: 'POST',
      body: JSON.stringify({
        status: 'approved',
        cutoffAt: '2026-07-10T00:00:00Z',
        basis: 'First agency report of the signed agreement',
        evidenceUrls: ['https://example.com/a'],
      }),
    }),
    { params: Promise.resolve({ id: 'p1' }) },
  )

describe('POST /api/admin/forecasts/[id]/outcome-cutoff', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(auth).mockResolvedValue({ user: { id: 'admin-1', role: 'ADMIN' } } as never)
    vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ id: 'p1' } as never)
    vi.mocked(prisma.retroSimulation.findUnique).mockResolvedValue(null)
    create.mockResolvedValue({ id: 'c1' } as never)
  })

  it('refreshes the ledger after saving the cutoff', async () => {
    refresh.mockResolvedValue('refreshed')
    const res = await call()
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ cutoff: { id: 'c1' }, ledger: 'refreshed' })
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(refresh.mock.invocationCallOrder[0])
  })

  it('keeps the saved cutoff when the refresh throws', async () => {
    refresh.mockRejectedValue(new Error('db down'))
    const res = await call()
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ ledger: 'failed' })
  })

  it('leaves the ledger alone for a retro simulation', async () => {
    vi.mocked(prisma.retroSimulation.findUnique).mockResolvedValue({ predictionId: 'p1' } as never)
    expect((await call()).status).toBe(409)
    expect(refresh).not.toHaveBeenCalled()
  })
})
