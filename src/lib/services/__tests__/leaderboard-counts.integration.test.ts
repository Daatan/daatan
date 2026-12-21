import { describe, it, expect } from 'vitest'
import { prisma } from '@/lib/prisma'
import { getTopReputation } from '../leaderboard'

// platform#64 leftover: the public boards counted a user's drafts, pending and unlisted forecasts
// and the stakes on them. Filtered relation counts only show up against a real database.
describe('getTopReputation counts (integration)', () => {
  it('counts only forecasts and stakes any visitor may see', async () => {
    const user = await prisma.user.create({ data: { email: 'counts@example.com', name: 'Counts', username: 'counts', rs: 150 } })
    const forecasts: Array<{ status: 'ACTIVE' | 'DRAFT' | 'PENDING_APPROVAL'; isPublic: boolean }> = [
      { status: 'ACTIVE', isPublic: true },
      { status: 'DRAFT', isPublic: true },
      { status: 'PENDING_APPROVAL', isPublic: true },
      { status: 'ACTIVE', isPublic: false },
    ]
    for (const [i, f] of forecasts.entries()) {
      const p = await prisma.prediction.create({
        data: {
          claimText: `Counts ${i}`,
          authorId: user.id,
          status: f.status,
          isPublic: f.isPublic,
          outcomeType: 'BINARY',
          resolveByDatetime: new Date('2030-01-01'),
          shareToken: `counts-${i}-${Date.now()}`,
        },
      })
      await prisma.commitment.create({
        data: { predictionId: p.id, userId: user.id, cuCommitted: 10, rsSnapshot: 100, binaryChoice: true } as never,
      })
    }

    const [row] = await getTopReputation(10)
    expect(row.id).toBe(user.id)
    expect(row._count).toEqual({ predictions: 1, commitments: 1 })
  })
})
