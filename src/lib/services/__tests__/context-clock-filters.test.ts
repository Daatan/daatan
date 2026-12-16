import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    contextSnapshot: { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn(), create: vi.fn() },
    $transaction: vi.fn().mockResolvedValue([{ id: 'snap-1' }]),
  },
}))

vi.mock('@/lib/services/telegram', () => ({ notifyHighConfidence: vi.fn() }))

import { prisma } from '@/lib/prisma'
import {
  getContextTimeline,
  getLatestUpdate,
  getPreviousUpdates,
  listContextSnapshots,
  getLatestOracleSnapshot,
  getLatestEvidenceEstimate,
  getProbabilityHistory,
} from '@/lib/services/context'

const findFirstPrediction = vi.mocked(prisma.prediction.findFirst)
const findManySnapshots = vi.mocked(prisma.contextSnapshot.findMany)
const findFirstSnapshot = vi.mocked(prisma.contextSnapshot.findFirst)
const countSnapshots = vi.mocked(prisma.contextSnapshot.count)

describe('kind=clock exclusion filters', () => {
  beforeEach(() => vi.clearAllMocks())

  it('getContextTimeline filters clock rows out of the snapshot reads', async () => {
    findFirstPrediction.mockResolvedValue({ id: 'pred-1' } as never)
    findManySnapshots.mockResolvedValue([])
    await getContextTimeline('pred-1')
    const call = findManySnapshots.mock.calls[0][0] as { where: Record<string, unknown> }
    expect(call.where).toMatchObject({ predictionId: 'pred-1', kind: { not: 'clock' } })
  })

  it('getLatestUpdate filters clock rows out of the row and of the count', async () => {
    findFirstSnapshot.mockResolvedValue({ id: 's9' } as never)
    countSnapshots.mockResolvedValue(9)
    expect(await getLatestUpdate('pred-1')).toEqual({ latest: { id: 's9' }, previousCount: 8 })
    for (const call of [findFirstSnapshot.mock.calls[0][0], countSnapshots.mock.calls[0][0]]) {
      expect((call as { where: unknown }).where).toEqual({ predictionId: 'pred-1', kind: { not: 'clock' } })
    }
  })

  it('getLatestUpdate counts nothing before the first snapshot', async () => {
    findFirstSnapshot.mockResolvedValue(null)
    countSnapshots.mockResolvedValue(0)
    expect(await getLatestUpdate('pred-1')).toEqual({ latest: null, previousCount: 0 })
  })

  it('getPreviousUpdates filters clock rows out, starts after the given update, and reads cited articles for recent rows only (daatan#2453)', async () => {
    const at = new Date('2026-12-01T00:00:00Z')
    findManySnapshots
      .mockResolvedValueOnce([{ id: 's2', createdAt: at, summary: 'b' }, { id: 's1', createdAt: at, summary: 'a' }] as never)
      .mockResolvedValueOnce([{ id: 's2', sources: [{ url: 'https://ex.com/2' }] }] as never)
    expect(await getPreviousUpdates('pred-1', 's3')).toEqual([
      { id: 's2', createdAt: at, summary: 'b', sources: [{ url: 'https://ex.com/2' }] },
      { id: 's1', createdAt: at, summary: 'a', sources: [] },
    ])
    const [lines, cited] = findManySnapshots.mock.calls.map(([c]) => c as Record<string, unknown>)
    for (const call of [lines, cited]) {
      expect(call).toMatchObject({ where: { predictionId: 'pred-1', kind: { not: 'clock' } }, cursor: { id: 's3' }, skip: 1 })
      expect(call.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])
    }
    expect(lines.select).toEqual({ id: true, createdAt: true, summary: true })
    expect(cited).toMatchObject({ take: 24, select: { id: true, sources: true } })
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
