import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    contextSnapshot: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    $transaction: vi.fn().mockResolvedValue([{ id: 'snap-1' }]),
  },
}))

vi.mock('@/lib/services/telegram', () => ({ notifyHighConfidence: vi.fn() }))

import { prisma } from '@/lib/prisma'
import {
  getContextTimeline,
  getPageUpdates,
  listContextSnapshots,
  getLatestOracleSnapshot,
  getLatestEvidenceEstimate,
  getProbabilityHistory,
} from '@/lib/services/context'

const findFirstPrediction = vi.mocked(prisma.prediction.findFirst)
const findManySnapshots = vi.mocked(prisma.contextSnapshot.findMany)
const findFirstSnapshot = vi.mocked(prisma.contextSnapshot.findFirst)

describe('kind=clock exclusion filters', () => {
  beforeEach(() => vi.clearAllMocks())

  it('getContextTimeline filters clock rows out of the snapshot reads', async () => {
    findFirstPrediction.mockResolvedValue({ id: 'pred-1' } as never)
    findManySnapshots.mockResolvedValue([])
    await getContextTimeline('pred-1')
    const call = findManySnapshots.mock.calls[0][0] as { where: Record<string, unknown> }
    expect(call.where).toMatchObject({ predictionId: 'pred-1', kind: { not: 'clock' } })
  })

  it('getPageUpdates filters clock rows out, reads only earlier rows with a text, and lists the newest once (daatan#2453)', async () => {
    findFirstSnapshot.mockResolvedValue({ id: 's9', summary: 'new' } as never)
    findManySnapshots.mockResolvedValue([{ id: 's9', summary: 'new' }, { id: 's4', summary: 'old' }] as never)
    expect(await getPageUpdates('pred-1')).toEqual({ latest: { id: 's9', summary: 'new' }, earlier: [{ id: 's4', summary: 'old' }] })
    const newestFirst = [{ createdAt: 'desc' }, { id: 'desc' }]
    expect(findFirstSnapshot.mock.calls[0][0]).toMatchObject({ where: { predictionId: 'pred-1', kind: { not: 'clock' } }, orderBy: newestFirst })
    expect(findManySnapshots.mock.calls[0][0]).toMatchObject({
      where: { predictionId: 'pred-1', kind: { not: 'clock' }, summary: { not: '' } },
      orderBy: newestFirst,
      take: 25,
    })
  })

  it('listContextSnapshots filters clock rows out', async () => {
    findManySnapshots.mockResolvedValue([])
    await listContextSnapshots('pred-1')
    const call = findManySnapshots.mock.calls[0][0] as { where: Record<string, unknown> }
    expect(call.where).toMatchObject({ kind: { not: 'clock' } })
  })

  it('getLatestOracleSnapshot filters clock rows out', async () => {
    findFirstSnapshot.mockResolvedValue(null)
    await getLatestOracleSnapshot('pred-1')
    const call = findFirstSnapshot.mock.calls[0][0] as { where: Record<string, unknown> }
    expect(call.where).toMatchObject({ kind: { not: 'clock' } })
  })

  it('getLatestEvidenceEstimate excludes clock rows, abstentions, null probabilities, and non-material writes (F17, daatan#1236)', async () => {
    findFirstSnapshot.mockResolvedValue(null)
    await getLatestEvidenceEstimate('pred-1')
    const call = findFirstSnapshot.mock.calls[0][0] as {
      where: Record<string, unknown>
      select: Record<string, unknown>
    }
    expect(call.where).toMatchObject({
      externalProbability: { not: null },
      insufficientData: false,
      materialChange: true,
      kind: { not: 'clock' },
    })
    expect(call.select).toMatchObject({ externalProbability: true, createdAt: true, evidenceAt: true })
  })
})

describe('getProbabilityHistory — the one reader that INCLUDES clock rows', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns the published number of each row, falling back to the computed one on older rows (daatan#2525)', async () => {
    const createdAt = new Date('2026-12-01T00:00:00Z')
    findManySnapshots.mockResolvedValue([
      { id: 'a', createdAt, externalProbability: 67, publishedProbability: 28, kind: 'evidence' },
      { id: 'b', createdAt, externalProbability: 40, publishedProbability: null, kind: 'evidence' },
    ] as never)

    expect(await getProbabilityHistory('pred-1')).toEqual([
      { id: 'a', createdAt, externalProbability: 28, kind: 'evidence' },
      { id: 'b', createdAt, externalProbability: 40, kind: 'evidence' },
    ])
  })

  it('does not filter by kind, so glide requotes appear in the chart series', async () => {
    findManySnapshots.mockResolvedValue([])
    await getProbabilityHistory('pred-1')
    const call = findManySnapshots.mock.calls[0][0] as {
      where: Record<string, unknown>
      orderBy: Record<string, unknown>
      select: Record<string, unknown>
    }
    expect(call.where).not.toHaveProperty('kind')
    expect(call.where).toMatchObject({
      predictionId: 'pred-1',
      externalProbability: { not: null },
      insufficientData: false,
    })
    expect(call.orderBy).toEqual({ createdAt: 'asc' })
    expect(call.select).toMatchObject({ kind: true, externalProbability: true, createdAt: true })
  })
})
