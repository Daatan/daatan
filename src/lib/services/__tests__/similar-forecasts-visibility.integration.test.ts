import { describe, expect, it, vi, beforeEach } from 'vitest'

const VECTOR = Array.from({ length: 768 }, (_, i) => ((i % 11) + 1) / 11)

vi.mock('@/lib/services/embedding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/embedding')>()),
  embedText: vi.fn(async () => VECTOR),
}))

import { prisma } from '@/lib/prisma'
import { findSimilarForecasts } from '@/lib/services/forecast'
import type { VisitorContext } from '@/lib/forecast-visibility'

let seq = 0
const unique = () => `${Date.now()}-${++seq}`

async function makeUser() {
  return prisma.user.create({ data: { email: `sim-${unique()}@example.com`, name: 'U' } })
}

async function makePrediction(authorId: string, label: string, data: Record<string, unknown>) {
  const p = await prisma.prediction.create({
    data: {
      claimText: label,
      authorId,
      outcomeType: 'BINARY',
      resolveByDatetime: new Date('2030-01-01'),
      shareToken: `sim-${unique()}`,
      ...data,
    } as never,
  })
  await prisma.$executeRawUnsafe(`UPDATE predictions SET embedding = '[${VECTOR.join(',')}]'::vector WHERE id = $1`, p.id)
  return p
}

describe('findSimilarForecasts — visibility rule against Postgres', () => {
  let ownerId: string
  let otherId: string

  beforeEach(async () => {
    ownerId = (await makeUser()).id
    otherId = (await makeUser()).id
    await makePrediction(otherId, 'public', { status: 'ACTIVE', isPublic: true })
    await makePrediction(ownerId, 'pending', { status: 'PENDING_APPROVAL', isPublic: true })
    await makePrediction(ownerId, 'unlisted', { status: 'ACTIVE', isPublic: false })
  })

  const labels = async (visibleTo: VisitorContext | undefined) =>
    (await findSimilarForecasts({ claimText: 'q', tags: [], limit: 10, visibleTo })).map((s) => s.claimText).sort()

  it('anonymous and another signed-in user see only the public forecast', async () => {
    expect(await labels({})).toEqual(['public'])
    expect(await labels({ userId: otherId, role: 'USER' })).toEqual(['public'])
  })

  it('the owner also sees their own', async () => {
    expect(await labels({ userId: ownerId, role: 'USER' })).toEqual(['pending', 'public', 'unlisted'])
  })

  it('admins, approvers and internal callers see all of them', async () => {
    const all = ['pending', 'public', 'unlisted']
    expect(await labels({ userId: otherId, role: 'ADMIN' })).toEqual(all)
    expect(await labels({ userId: otherId, role: 'APPROVER' })).toEqual(all)
    expect(await labels(undefined)).toEqual(all)
  })
})
