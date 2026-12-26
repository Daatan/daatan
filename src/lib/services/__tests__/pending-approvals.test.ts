import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/prisma', () => ({ prisma: { prediction: { findMany: vi.fn(), count: vi.fn() } } }))

import { prisma } from '@/lib/prisma'
import { listPendingApprovals } from '../forecast'

describe('listPendingApprovals', () => {
  beforeEach(() => vi.clearAllMocks())

  it('marks a retro draft with its figures and keeps the frozen evidence on the server', async () => {
    const evidence = { reports: [{ url: 'u', source: 's', publishedDate: '2026-11-17', claim: 'Request filed with 67 signatures' }] }
    vi.mocked(prisma.prediction.count).mockResolvedValue(2)
    vi.mocked(prisma.prediction.findMany).mockResolvedValue([
      { id: 'r', claimText: 'They will file a request with 67 signatures by November 30, 2026.', retroSimulation: { eventDate: new Date('2026-11-17'), articlesUsed: 4, evidence } },
      { id: 'p', claimText: 'Party X will win 20 seats.', retroSimulation: null },
    ] as never)

    const { predictions, total, pages } = await listPendingApprovals({ page: 1, limit: 20 })

    expect({ total, pages }).toEqual({ total: 2, pages: 1 })
    expect(predictions[0].retroSimulation).toEqual({ eventDate: new Date('2026-11-17'), articlesUsed: 4, figures: ['67'] })
    expect(predictions[1].retroSimulation).toBeNull()
  })
})
