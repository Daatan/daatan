import { describe, it, expect, vi } from 'vitest'
import { prisma } from '@/lib/prisma'
import { isExpectedClaimCollision } from '@/lib/prisma-log'
import { createForecast } from '@/lib/services/forecast'

/**
 * The shape of a real unique-constraint error, from Postgres through the pg adapter.
 * The unit tests build that error by hand, so they kept passing after a Prisma upgrade
 * changed it: the claim-collision log filter (#1502) and the slug retry both went dead.
 */

let seq = 0
const makeUser = () => {
  seq++
  return prisma.user.create({ data: { email: `uv${seq}@example.com`, name: `U${seq}`, rs: 100 } })
}

const rejection = async (write: Promise<unknown>): Promise<{ code?: string; message: string }> => {
  try {
    await write
  } catch (err) {
    return err as { code?: string; message: string }
  }
  throw new Error('the write was accepted')
}

describe('unique violations against a real Postgres', () => {
  it('the log filter knows the claim collision on the evidence pool from any other', async () => {
    const user = await makeUser()
    const prediction = await prisma.prediction.create({
      data: {
        claimText: 'Something happens by the end of 2027', slug: 'uv-claim', authorId: user.id, status: 'ACTIVE',
        outcomeType: 'BINARY', resolveByDatetime: new Date('2027-12-31T00:00:00.000Z'), shareToken: 'uv-token',
      },
    })
    const row = { predictionId: prediction.id, url: 'https://example.com/a', urlHash: 'hash-a', title: 'A', status: 'PENDING' as const, origin: 'initial' }
    await prisma.evidencePoolArticle.create({ data: row })
    const collision = await rejection(prisma.evidencePoolArticle.create({ data: row }))
    expect(collision.code).toBe('P2002')
    expect(isExpectedClaimCollision(collision.message)).toBe(true)

    const other = await rejection(prisma.user.create({ data: { email: user.email, name: 'Dup' } }))
    expect(other.code).toBe('P2002')
    expect(isExpectedClaimCollision(other.message)).toBe(false)
  })

  it('gives a second slug when the first is taken between the check and the write', async () => {
    const user = await makeUser()
    const claimText = 'Bitcoin will exceed one hundred thousand dollars by the end of 2027'
    const input = {
      authorId: user.id, claimText, outcomeType: 'BINARY', resolveByDatetime: '2027-12-31T23:59:59Z',
      resolutionRules: 'Resolves YES if CoinMarketCap shows BTC above $100k on that date.',
      normalized: { english: { claimText, detailsText: null, resolutionRules: null }, language: 'en', isEnglish: true },
    } as unknown as Parameters<typeof createForecast>[0]
    const first = await createForecast(input)
    // The other request's read, taken before the first forecast was stored.
    const read = vi.spyOn(prisma.prediction, 'findMany').mockResolvedValueOnce([])
    const second = await createForecast(input)
    read.mockRestore()

    const slugs = (await prisma.prediction.findMany({ select: { id: true, slug: true } })).map((p) => p.slug)
    expect(first?.id).not.toBe(second?.id)
    expect(new Set(slugs).size).toBe(2)
  })
})
