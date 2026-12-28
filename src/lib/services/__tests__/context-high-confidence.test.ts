import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    contextSnapshot: {
      create: vi.fn(),
      findFirst: vi.fn(),
    },
    predictionTranslation: {
      deleteMany: vi.fn(),
    },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
  },
}))

vi.mock('@/lib/services/telegram', () => ({
  notifyHighConfidence: vi.fn(),
  notifySettled: vi.fn(),
}))

import { prisma } from '@/lib/prisma'
import { notifyHighConfidence, notifySettled } from '@/lib/services/telegram'
import { saveContextUpdate, saveNewsIndexerMatch, saveOracleSnapshotOnly, saveClockSnapshot } from '@/lib/services/context'

const findUnique = vi.mocked(prisma.prediction.findUnique)
const update = vi.mocked(prisma.prediction.update)
const notify = vi.mocked(notifyHighConfidence)
const notifySettledMock = vi.mocked(notifySettled)

function mockPrevious(confidence: number | null, settled = false) {
  findUnique.mockResolvedValue({
    confidence,
    claimText: 'The Knicks will win the finals',
    slug: 'knicks-finals',
    settled,
  } as never)
}

/** A pool that backs a settlement claim under the daatan#1525 bar: two settling
 *  votes out of two rows, i.e. unanimous. */
const settledPool = { mean: 97, sources: [{ settled: true }, { settled: true }] }

const matchInput = (probability: number) => ({
  predictionId: 'pred-1',
  sources: [],
  externalProbability: probability,
  ciLow: probability - 10,
  ciHigh: Math.min(100, probability + 10),
  oracleSnapshot: {},
})

describe('high-confidence crossing alert', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(prisma.$transaction).mockImplementation((async (fn: (tx: typeof prisma) => unknown) => fn(prisma)) as never)
    vi.mocked(prisma.contextSnapshot.create).mockResolvedValue({ id: 'snap-1' } as never)
    vi.mocked(prisma.contextSnapshot.findFirst).mockResolvedValue(null as never)
  })

  it('fires when confidence crosses 80 from below', async () => {
    mockPrevious(65)
    await saveNewsIndexerMatch(matchInput(82))
    expect(notify).toHaveBeenCalledWith(
      { id: 'pred-1', claimText: 'The Knicks will win the finals', slug: 'knicks-finals' },
      82,
      65,
      false,
    )
  })

  it('fires when there was no previous estimate', async () => {
    mockPrevious(null)
    await saveNewsIndexerMatch(matchInput(85))
    expect(notify).toHaveBeenCalledWith(expect.anything(), 85, null, false)
  })

  it('does not re-fire while hovering above the threshold', async () => {
    mockPrevious(82)
    await saveNewsIndexerMatch(matchInput(84))
    expect(notify).not.toHaveBeenCalled()
  })

  it('does not fire below the threshold', async () => {
    mockPrevious(65)
    await saveNewsIndexerMatch(matchInput(79))
    expect(notify).not.toHaveBeenCalled()
  })

  it('fires at exactly 80', async () => {
    mockPrevious(79)
    await saveNewsIndexerMatch(matchInput(80))
    expect(notify).toHaveBeenCalled()
  })

  it('a newly latched pin sends the settled alert instead of the crossing alert (daatan#1845)', async () => {
    mockPrevious(70)
    await saveNewsIndexerMatch({
      ...matchInput(97),
      settled: true,
      meanEvidenceAgeDays: null,
      oracleSnapshot: {
        sources: [
          { sourceName: 'wire-a', settled: true, publishedAt: '2026-10-01T10:00:00Z' },
          { sourceName: 'wire-b', settled: true, publishedAt: '2026-10-02T10:00:00Z' },
        ],
      },
    })
    expect(notifySettledMock).toHaveBeenCalledTimes(1)
    expect(notifySettledMock).toHaveBeenCalledWith(
      { id: 'pred-1', claimText: 'The Knicks will win the finals', slug: 'knicks-finals' },
      97,
      expect.objectContaining({ direction: 'YES', settling: 2, total: 2, outlets: ['wire-a', 'wire-b'] }),
    )
    expect(notify).not.toHaveBeenCalled()
  })

  it('a pin on a forecast already above 80 still sends the settled alert', async () => {
    mockPrevious(85)
    await saveNewsIndexerMatch({
      ...matchInput(97),
      settled: true,
      meanEvidenceAgeDays: null,
      oracleSnapshot: { sources: [{ sourceName: 'wire-a', settled: true }, { sourceName: 'wire-b', settled: true }] },
    })
    expect(notifySettledMock).toHaveBeenCalledTimes(1)
  })

  it('a settled NO pin (≤5) alerts with direction NO', async () => {
    mockPrevious(40)
    await saveNewsIndexerMatch({
      ...matchInput(3),
      settled: true,
      meanEvidenceAgeDays: null,
      oracleSnapshot: { sources: [{ sourceName: 'wire-a', settled: true }, { sourceName: 'wire-b', settled: true }] },
    })
    expect(notifySettledMock).toHaveBeenCalledWith(expect.anything(), 3, expect.objectContaining({ direction: 'NO' }))
  })

  it('does not re-alert when the forecast was already latched', async () => {
    mockPrevious(97, true)
    await saveNewsIndexerMatch({
      ...matchInput(97),
      settled: true,
      meanEvidenceAgeDays: null,
      oracleSnapshot: { sources: [{ sourceName: 'wire-a', settled: true }, { sourceName: 'wire-b', settled: true }] },
    })
    expect(notifySettledMock).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('two settling rows from one outlet do not alert (echo, not a second witness)', async () => {
    mockPrevious(60)
    await saveNewsIndexerMatch({
      ...matchInput(97),
      settled: true,
      meanEvidenceAgeDays: null,
      oracleSnapshot: { sources: [{ sourceName: 'wire-a', settled: true }, { sourceName: 'Wire-A ', settled: true }] },
    })
    expect(notifySettledMock).not.toHaveBeenCalled()
  })

  it('names outlets the way the latch bar does: outletName first, then sourceName', async () => {
    // The shape `EnrichedOracleSource` actually persists. Until this test the fixtures
    // used a `source` key no pool row carries, so the alert passed here and never fired.
    mockPrevious(60)
    await saveNewsIndexerMatch({
      ...matchInput(97),
      settled: true,
      meanEvidenceAgeDays: null,
      oracleSnapshot: {
        sources: [
          { outletName: 'Reuters', sourceName: 'reuters.com', settled: true },
          { outletName: 'Reuters', sourceName: 'yahoo.com', settled: true },
          { outletName: null, sourceName: 'scmp.com', settled: true },
        ],
      },
    })
    expect(notifySettledMock).toHaveBeenCalledWith(
      expect.anything(),
      97,
      expect.objectContaining({ settling: 3, outlets: ['Reuters', 'scmp.com'] }),
    )
  })

  it('a row carrying only an unknown `source` key names no outlet', async () => {
    mockPrevious(60)
    await saveNewsIndexerMatch({
      ...matchInput(97),
      settled: true,
      meanEvidenceAgeDays: null,
      oracleSnapshot: { sources: [{ source: 'wire-a', settled: true }, { source: 'wire-b', settled: true }] },
    })
    expect(notifySettledMock).not.toHaveBeenCalled()
  })

  it('a latched pin whose published number is not at a pin extreme does not alert', async () => {
    mockPrevious(60)
    await saveNewsIndexerMatch({
      ...matchInput(70),
      settled: true,
      meanEvidenceAgeDays: null,
      oracleSnapshot: { sources: [{ sourceName: 'wire-a', settled: true }, { sourceName: 'wire-b', settled: true }] },
    })
    expect(notifySettledMock).not.toHaveBeenCalled()
  })

  it('a settlement pin with a single settling vote does not alert (daatan#1248)', async () => {
    // The pin's 97 is settlement_stance, a constant above the bar by
    // construction — an unverifiable pin must not page the channel.
    mockPrevious(70)
    await saveNewsIndexerMatch({
      ...matchInput(97),
      settled: true,
      meanEvidenceAgeDays: null,
      oracleSnapshot: { sources: [{ sourceName: 'wire-a', settled: true }, { sourceName: 'color', settled: null }] },
    })
    expect(notify).not.toHaveBeenCalled()
  })

  it('a settlement pin without its snapshot does not alert (daatan#1248)', async () => {
    mockPrevious(70)
    await saveNewsIndexerMatch({ ...matchInput(97), settled: true, meanEvidenceAgeDays: null })
    expect(notify).not.toHaveBeenCalled()
  })

  it('an organic 97 with settling rows in the pool alerts as unsettled', async () => {
    // settled=false: the rows' flags alone are not a pin — the gate keys on
    // the Oracul's settled verdict, not on row inspection.
    mockPrevious(70)
    await saveNewsIndexerMatch({
      ...matchInput(97),
      oracleSnapshot: { sources: [{ sourceName: 'wire-a', settled: true }, { sourceName: 'wire-b', settled: true }] },
    })
    expect(notify).toHaveBeenCalledWith(expect.anything(), 97, 70, false)
  })

  it('fires from saveContextUpdate', async () => {
    mockPrevious(50)
    await saveContextUpdate({
      predictionId: 'pred-1',
      summary: 'summary',
      sources: [],
      externalProbability: 90,
      externalReasoning: null,
      oracleSnapshot: null,
      confidence: 90,
      aiCiLow: 80,
      aiCiHigh: 99,
      now: new Date('2026-07-02T00:00:00Z'),
    })
    expect(notify).toHaveBeenCalledWith(expect.anything(), 90, 50, false)
  })

  it('does not fire from saveContextUpdate on abstention', async () => {
    mockPrevious(50)
    await saveContextUpdate({
      predictionId: 'pred-1',
      summary: 'summary',
      sources: [],
      externalProbability: null,
      externalReasoning: null,
      oracleSnapshot: null,
      confidence: 90,
      aiCiLow: null,
      aiCiHigh: null,
      insufficientData: true,
      now: new Date('2026-07-02T00:00:00Z'),
    })
    expect(notify).not.toHaveBeenCalled()
  })

  it('fires from saveOracleSnapshotOnly', async () => {
    mockPrevious(null)
    await saveOracleSnapshotOnly({
      predictionId: 'pred-1',
      oracleSnapshot: { sources: [{ sourceName: 'wire-a', settled: true }, { sourceName: 'wire-b', settled: true }] },
      confidence: 97,
      aiCiLow: 94,
      aiCiHigh: 99,
      settled: true,
      meanEvidenceAgeDays: null,
    })
    expect(notifySettledMock).toHaveBeenCalledWith(
      expect.anything(),
      97,
      expect.objectContaining({ direction: 'YES' }),
    )
  })

  it('does not fire when confidence is null', async () => {
    mockPrevious(50)
    await saveOracleSnapshotOnly({
      predictionId: 'pred-1',
      oracleSnapshot: {},
      confidence: null,
      aiCiLow: null,
      aiCiHigh: null,
    })
    expect(notify).not.toHaveBeenCalled()
  })
})

describe('settled persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(prisma.$transaction).mockImplementation((async (fn: (tx: typeof prisma) => unknown) => fn(prisma)) as never)
    vi.mocked(prisma.contextSnapshot.create).mockResolvedValue({ id: 'snap-1' } as never)
    vi.mocked(prisma.contextSnapshot.findFirst).mockResolvedValue(null as never)
  })

  it('saveNewsIndexerMatch writes settled+settledAt when settled', async () => {
    mockPrevious(70)
    await saveNewsIndexerMatch({ ...matchInput(97), oracleSnapshot: settledPool, settled: true, meanEvidenceAgeDays: null })
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ settled: true, settledAt: expect.any(Date) }),
      }),
    )
  })

  it('saveNewsIndexerMatch does not write settled when not settled', async () => {
    mockPrevious(70)
    await saveNewsIndexerMatch(matchInput(75))
    const call = update.mock.calls[0][0] as { data: Record<string, unknown> }
    expect(call.data).not.toHaveProperty('settled')
    expect(call.data).not.toHaveProperty('settledAt')
  })

  it('saveOracleSnapshotOnly writes settled+settledAt when settled', async () => {
    mockPrevious(null)
    await saveOracleSnapshotOnly({
      predictionId: 'pred-1',
      oracleSnapshot: settledPool,
      confidence: 97,
      aiCiLow: 94,
      aiCiHigh: 99,
      settled: true,
      meanEvidenceAgeDays: null,
    })
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ settled: true, settledAt: expect.any(Date) }),
      }),
    )
  })

  it('saveContextUpdate writes settled+settledAt when settled', async () => {
    mockPrevious(50)
    await saveContextUpdate({
      predictionId: 'pred-1',
      summary: 'summary',
      sources: [],
      externalProbability: 97,
      externalReasoning: null,
      oracleSnapshot: settledPool,
      confidence: 97,
      aiCiLow: 94,
      aiCiHigh: 99,
      settled: true,
      meanEvidenceAgeDays: null,
      now: new Date('2026-07-04T00:00:00Z'),
    })
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ settled: true, settledAt: new Date('2026-07-04T00:00:00Z') }),
      }),
    )
  })

  it('saveContextUpdate does not clear settled on an abstained (insufficientData) run', async () => {
    mockPrevious(50)
    await saveContextUpdate({
      predictionId: 'pred-1',
      summary: 'summary',
      sources: [],
      externalProbability: null,
      externalReasoning: null,
      oracleSnapshot: null,
      confidence: null,
      aiCiLow: null,
      aiCiHigh: null,
      insufficientData: true,
      now: new Date('2026-07-04T00:00:00Z'),
    })
    const call = update.mock.calls[0][0] as { data: Record<string, unknown> }
    expect(call.data).not.toHaveProperty('settled')
    expect(call.data).not.toHaveProperty('settledAt')
  })
})

describe('saveClockSnapshot — cause-aware alerts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(prisma.$transaction).mockImplementation((async (fn: (tx: typeof prisma) => unknown) => fn(prisma)) as never)
    vi.mocked(prisma.contextSnapshot.create).mockResolvedValue({ id: 'snap-clock' } as never)
  })

  it('never calls notifyHighConfidence, even when the written value crosses 80', async () => {
    await saveClockSnapshot({
      predictionId: 'pred-1',
      probability: 92,
      aiCiLow: 85,
      aiCiHigh: 97,
      meta: { glide: { engineVersion: 'glide-v2', cause: 'glide', pool: 90, evidenceAgeDays: 1, direction: 'ARRIVAL', at: '2026-01-01T00:00:00.000Z' } },
    })
    expect(notify).not.toHaveBeenCalled()
  })

  it('writes the snapshot with kind=clock and updates prediction.confidence, without touching detailsText', async () => {
    await saveClockSnapshot({
      predictionId: 'pred-1',
      probability: 42,
      aiCiLow: 30,
      aiCiHigh: 55,
      meta: { glide: { engineVersion: 'glide-v2', cause: 'glide', pool: 90, evidenceAgeDays: 1, direction: 'ARRIVAL', at: '2026-01-01T00:00:00.000Z' } },
    })

    const createCall = vi.mocked(prisma.contextSnapshot.create).mock.calls[0][0] as {
      data: Record<string, unknown>
    }
    expect(createCall.data.kind).toBe('clock')
    expect(createCall.data.externalProbability).toBe(42)

    const updateCall = update.mock.calls[0][0] as { data: Record<string, unknown> }
    expect(updateCall.data.confidence).toBe(42)
    expect(updateCall.data).not.toHaveProperty('detailsText')
    expect(updateCall.data).not.toHaveProperty('settled')
  })
})
