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

const { logError, logInfo } = vi.hoisted(() => ({ logError: vi.fn(), logInfo: vi.fn() }))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: logInfo, warn: vi.fn(), debug: vi.fn(), error: logError }),
}))

import { prisma } from '@/lib/prisma'
import { notifyHighConfidence, notifySettled } from '@/lib/services/telegram'
import {
  recordEstimate,
  saveOracleSnapshotOnly,
  markOraculAttempted,
  clearSettledLatch,
  dismissAwaitingResolution,
  applyAwaitingDismissal,
  latestEvidenceAssertsSettlement,
} from '@/lib/services/context'

const findUnique = vi.mocked(prisma.prediction.findUnique)
const snapshotCreate = vi.mocked(prisma.contextSnapshot.create)
const findFirst = vi.mocked(prisma.contextSnapshot.findFirst)
const update = vi.mocked(prisma.prediction.update)
const deleteTranslations = vi.mocked(prisma.predictionTranslation.deleteMany)
const transaction = vi.mocked(prisma.$transaction)
const notify = vi.mocked(notifyHighConfidence)

/** The transaction runs on the mocked client; the snapshot and the row its writes return. */
function writesReturn(snapshot: { id: string }, row: { settled?: boolean } = {}) {
  transaction.mockImplementation((async (fn: (tx: typeof prisma) => unknown) => fn(prisma)) as never)
  snapshotCreate.mockResolvedValue(snapshot as never)
  update.mockResolvedValue(row as never)
}

/** A pool that backs a settlement claim under the daatan#1525 bar. `settling` votes
 *  out of `total` rows; defaults are unanimous, which always clears the bar. */
function settledPool(settling = 2, total = settling) {
  return {
    mean: 97,
    sources: Array.from({ length: total }, (_, i) => ({ settled: i < settling })),
  }
}

function snapshotData(): Record<string, unknown> {
  return (snapshotCreate.mock.calls[0][0] as { data: Record<string, unknown> }).data
}

function updateData(): Record<string, unknown> {
  return (update.mock.calls[0][0] as { data: Record<string, unknown> }).data
}

describe('recordEstimate — the single estimate writer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    writesReturn({ id: 'snap-1' })
    findUnique.mockResolvedValue({ confidence: 50, claimText: 'Claim', slug: 'claim' } as never)
    findFirst.mockResolvedValue(null as never)
  })

  it('stamps origin, kind, and articlesUsed (derived from the oracleSnapshot) on the snapshot', async () => {
    await recordEstimate({
      predictionId: 'pred-1',
      origin: 'news-indexer',
      probability: 62,
      ciLow: 50,
      ciHigh: 74,
      oracleSnapshot: { mean: 62, articlesUsed: 7, sources: [] },
    })
    expect(snapshotData()).toMatchObject({
      origin: 'news-indexer',
      kind: 'evidence',
      externalProbability: 62,
      articlesUsed: 7,
    })
  })

  it('leaves articlesUsed null when the payload has none (LLM fallback / clock)', async () => {
    await recordEstimate({ predictionId: 'pred-1', origin: 'clock', probability: 40, meta: { cause: 'glide' } })
    expect(snapshotData()).toMatchObject({ origin: 'clock', kind: 'clock', articlesUsed: null })
  })

  it('writes needle and band atomically when a probability is present', async () => {
    await recordEstimate({ predictionId: 'pred-1', origin: 'backfill', probability: 91 })
    expect(updateData()).toMatchObject({
      confidence: 91,
      aiCiLow: null,
      aiCiHigh: null,
      awaitingAiResolution: true,
    })
  })

  it('touches neither needle nor band when the run produced no number', async () => {
    await recordEstimate({ predictionId: 'pred-1', origin: 'backfill', probability: null })
    expect(update).not.toHaveBeenCalled()
  })

  it('touches neither needle nor band on an abstention either (daatan#1473)', async () => {
    // An abstention is a verdict on THIS run's evidence, not on the number already
    // published — so it takes the same no-op as any run that produced no number. Only a
    // reason listed in CLEARING_ABSTAIN_REASONS clears; see
    // context-abstention-preserves-estimate.test.ts for both branches.
    await recordEstimate({ predictionId: 'pred-1', origin: 'analyze', probability: null, insufficientData: true, summary: 'S' })
    const data = updateData()
    expect(data).not.toHaveProperty('confidence')
    expect(data).not.toHaveProperty('aiCiLow')
    expect(data).not.toHaveProperty('aiCiHigh')
    expect(data).not.toHaveProperty('awaitingAiResolution')
    // the analyze origin still owns the user-facing context, abstention or not
    expect(data).toMatchObject({ detailsText: 'S' })
    expect(notify).not.toHaveBeenCalled()
  })

  it('fires the crossing alert for notifying origins only', async () => {
    await recordEstimate({ predictionId: 'pred-1', origin: 'news-indexer', probability: 85 })
    expect(notify).toHaveBeenCalledTimes(1)

    notify.mockClear()
    await recordEstimate({ predictionId: 'pred-1', origin: 'republish', probability: 85 })
    expect(notify).toHaveBeenCalledTimes(1)

    notify.mockClear()
    await recordEstimate({ predictionId: 'pred-2', origin: 'clock', probability: 85 })
    await recordEstimate({ predictionId: 'pred-3', origin: 'creation', probability: 85 })
    expect(notify).not.toHaveBeenCalled()
  })

  it('honors the settled latch only where the origin policy allows it', async () => {
    await recordEstimate({
      predictionId: 'pred-1',
      origin: 'news-indexer',
      probability: 97,
      settled: true,
      oracleSnapshot: settledPool(),
      meanEvidenceAgeDays: null,
    })
    expect(updateData()).toMatchObject({ settled: true })

    update.mockClear()
    await recordEstimate({ predictionId: 'pred-2', origin: 'clock', probability: 97, settled: true })
    expect(updateData()).not.toHaveProperty('settled')

    // republish is an operator tool — it must never be able to pin a forecast
    // (daatan#1508); if the pool genuinely settles, the ordinary push path latches it.
    update.mockClear()
    await recordEstimate({ predictionId: 'pred-3', origin: 'republish', probability: 97, settled: true })
    expect(updateData()).not.toHaveProperty('settled')
  })

  // daatan#1498: the invariant this guards is that `settled: true` in the update data
  // and `settled === true` on the returned row are the same fact. Production says
  // otherwise on 1,036 snapshots and nobody can say why, so the writer now says so itself.
  it('reports a settlement latch that was asked for and did not stick', async () => {
    writesReturn({ id: 'snap-1' }, { settled: false })

    await recordEstimate({
      predictionId: 'pred-1',
      origin: 'news-indexer',
      probability: 97,
      settled: true,
      oracleSnapshot: settledPool(),
      meanEvidenceAgeDays: null,
    })

    expect(logError).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ predictionId: 'pred-1', origin: 'news-indexer', snapshotId: 'snap-1' }),
      expect.stringContaining('settlement latch did not stick'),
    )
  })

  it('stays quiet when the latch sticks, and when no latch was asked for', async () => {
    writesReturn({ id: 'snap-1' }, { settled: true })
    await recordEstimate({
      predictionId: 'pred-1',
      origin: 'news-indexer',
      probability: 97,
      settled: true,
      oracleSnapshot: settledPool(),
      meanEvidenceAgeDays: null,
    })

    // an origin that cannot settle never asked, so a false row is not a discrepancy
    writesReturn({ id: 'snap-2' }, { settled: false })
    await recordEstimate({ predictionId: 'pred-2', origin: 'clock', probability: 97, settled: true })

    expect(logError).not.toHaveBeenCalled()
  })

  it('invalidates detailsText translations only for the analyze origin', async () => {
    await recordEstimate({ predictionId: 'pred-1', origin: 'analyze', probability: 60, summary: 'S' })
    expect(deleteTranslations).toHaveBeenCalledTimes(1)

    deleteTranslations.mockClear()
    await recordEstimate({ predictionId: 'pred-2', origin: 'news-indexer', probability: 60 })
    expect(deleteTranslations).not.toHaveBeenCalled()
  })
})

describe('clearSettledLatch — the only way back from a settled=true latch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    findUnique.mockResolvedValue({ confidence: 97 } as never)
  })

  it('clears settled and settledAt directly (not via recordEstimate, which can only set true)', async () => {
    const now = new Date('2026-08-20T10:30:00.000Z')
    await clearSettledLatch('pred-1', 'admin-user-1', now)
    expect(update).toHaveBeenCalledWith({
      where: { id: 'pred-1' },
      data: {
        settled: false,
        settledAt: null,
        settledClearedAt: now,
        settledClearedBy: 'admin-user-1',
        awaitingAiResolution: false,
        settledDriftAlertAt: null,
        unlatchedPinAlertAt: null,
        awaitingDismissedAt: now,
        awaitingDismissedConfidence: 97,
      },
    })
  })

  // daatan#1655: the "Awaiting Resolution" feed reads awaitingAiResolution, which only
  // recordEstimate recomputes — so a clear that left it alone changed nothing visible.
  it('drops the forecast out of Awaiting Resolution and re-arms the clock alerts', async () => {
    await clearSettledLatch('pred-1', 'admin-user-1')
    const data = (update.mock.calls[0][0] as { data: Record<string, unknown> }).data
    expect(data.awaitingAiResolution).toBe(false)
    expect(data.settledDriftAlertAt).toBeNull()
    expect(data.unlatchedPinAlertAt).toBeNull()
  })

  // Without this the clear erased its own tracks — a cleared row and a row that never
  // latched were byte-identical, which is what made #1498 unfalsifiable from the data.
  it('records who cleared it and when, so a cleared latch is distinguishable from one that never fired', async () => {
    await clearSettledLatch('pred-1', 'admin-user-1')
    const data = (update.mock.calls[0][0] as { data: Record<string, unknown> }).data
    expect(data.settledClearedBy).toBe('admin-user-1')
    expect(data.settledClearedAt).toBeInstanceOf(Date)
  })
})

describe('Awaiting Resolution dismissal (daatan#1659)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    writesReturn({ id: 'snap-1' })
    findFirst.mockResolvedValue(null as never)
  })

  it('dismissAwaitingResolution clears the flag + clock stamps and records the number the human saw', async () => {
    findUnique.mockResolvedValue({ confidence: 95 } as never)
    const now = new Date('2026-08-29T17:00:00.000Z')
    await dismissAwaitingResolution('pred-1', 'admin-user-1', now)
    expect(update).toHaveBeenCalledWith({
      where: { id: 'pred-1' },
      data: {
        awaitingAiResolution: false,
        settledDriftAlertAt: null,
        unlatchedPinAlertAt: null,
        awaitingDismissedAt: now,
        awaitingDismissedConfidence: 95,
      },
    })
  })

  it('applyAwaitingDismissal: holds while the estimate stays within the sticky band', () => {
    const d = { awaitingDismissedAt: new Date(), awaitingDismissedConfidence: 95 }
    expect(applyAwaitingDismissal(true, 97, d)).toEqual({ awaitingAiResolution: false, keepDismissal: true })
    expect(applyAwaitingDismissal(true, 90, d)).toEqual({ awaitingAiResolution: false, keepDismissal: true })
  })

  it('applyAwaitingDismissal: forgotten once the estimate moves more than the band, either way', () => {
    const d = { awaitingDismissedAt: new Date(), awaitingDismissedConfidence: 95 }
    expect(applyAwaitingDismissal(true, 89, d)).toEqual({ awaitingAiResolution: true, keepDismissal: false })
    expect(applyAwaitingDismissal(false, 60, d)).toEqual({ awaitingAiResolution: false, keepDismissal: false })
  })

  it('applyAwaitingDismissal: no dismissal → the computed flag passes through', () => {
    expect(applyAwaitingDismissal(true, 97, null)).toEqual({ awaitingAiResolution: true, keepDismissal: false })
    expect(applyAwaitingDismissal(true, 97, { awaitingDismissedAt: null, awaitingDismissedConfidence: null }))
      .toEqual({ awaitingAiResolution: true, keepDismissal: false })
  })

  // daatan#2606: a backed pin that turns the latch on is news, even at the same number.
  const pinAt3 = (over: Record<string, unknown>) => {
    findUnique.mockResolvedValue({ confidence: 3, claimText: 'Claim', slug: 'claim', settled: false, ...over } as never)
    return recordEstimate({
      predictionId: 'pred-1', origin: 'news-indexer', probability: 3, settled: true,
      oracleSnapshot: settledPool(3, 3) as never, meanEvidenceAgeDays: null,
    })
  }

  it('a dismissal at 5 does not hide a forecast that settles at 3', async () => {
    await pinAt3({
      confidence: 5,
      awaitingDismissedAt: new Date('2026-09-02T13:21:56.281Z'), awaitingDismissedConfidence: 5,
    })
    expect(updateData()).toMatchObject({
      settled: true, awaitingAiResolution: true, awaitingDismissedAt: null, awaitingDismissedConfidence: null,
    })
  })

  it('a cleared latch that comes back at the same number returns to the queue', async () => {
    const cleared = new Date('2026-12-17T13:50:23.480Z')
    await pinAt3({ settledClearedAt: cleared, awaitingDismissedAt: cleared, awaitingDismissedConfidence: 3 })
    expect(updateData()).toMatchObject({
      settled: true, awaitingAiResolution: true, awaitingDismissedAt: null, awaitingDismissedConfidence: null,
    })
  })

  it('a dismissal made on a latched forecast survives the next pin', async () => {
    await pinAt3({ settled: true, awaitingDismissedAt: new Date('2026-12-18T09:00:00Z'), awaitingDismissedConfidence: 3 })
    expect(updateData()).toMatchObject({ settled: true, awaitingAiResolution: false })
    expect(updateData()).not.toHaveProperty('awaitingDismissedAt')
  })

  it('recordEstimate keeps a dismissed forecast out of the queue on a same-number requote', async () => {
    findUnique.mockResolvedValue({
      confidence: 95, claimText: 'Claim', slug: 'claim',
      awaitingDismissedAt: new Date('2026-08-29T17:00:00.000Z'), awaitingDismissedConfidence: 95,
    } as never)
    await recordEstimate({
      predictionId: 'pred-1', origin: 'clock', probability: 96,
      oracleSnapshot: { mean: 96, sources: [] },
    })
    const data = updateData()
    expect(data.awaitingAiResolution).toBe(false)
    expect(data).not.toHaveProperty('awaitingDismissedAt')
  })

  it('recordEstimate forgets the dismissal and re-flags once the estimate moves past the band', async () => {
    findUnique.mockResolvedValue({
      confidence: 95, claimText: 'Claim', slug: 'claim',
      awaitingDismissedAt: new Date('2026-08-29T17:00:00.000Z'), awaitingDismissedConfidence: 88,
    } as never)
    await recordEstimate({
      predictionId: 'pred-1', origin: 'news-indexer', probability: 95, ciLow: 90, ciHigh: 99,
      oracleSnapshot: { mean: 95, sources: [] },
    })
    const data = updateData()
    expect(data.awaitingAiResolution).toBe(true)
    expect(data.awaitingDismissedAt).toBeNull()
    expect(data.awaitingDismissedConfidence).toBeNull()
  })

  it('a latched forecast stays in the queue when an unpinned write lands inside the band', async () => {
    findUnique.mockResolvedValue({ confidence: 97, claimText: 'Claim', slug: 'claim', settled: true } as never)
    await recordEstimate({
      predictionId: 'pred-1', origin: 'news-indexer', probability: 70, ciLow: 60, ciHigh: 80,
      oracleSnapshot: { mean: 70, sources: [] },
    })
    expect(updateData().awaitingAiResolution).toBe(true)
  })

  it('keeps a latched forecast in the queue on an origin that sends no alerts', async () => {
    findUnique.mockResolvedValue({ confidence: 97, claimText: 'Claim', slug: 'claim', settled: true } as never)
    await recordEstimate({
      predictionId: 'pred-1', origin: 'clock', probability: 55,
      oracleSnapshot: { mean: 55, sources: [] },
    })
    expect(updateData().awaitingAiResolution).toBe(true)
  })

  it('a human dismissal still takes a latched forecast out of the queue', async () => {
    findUnique.mockResolvedValue({
      confidence: 97, claimText: 'Claim', slug: 'claim', settled: true,
      awaitingDismissedAt: new Date('2026-11-19T10:00:00.000Z'), awaitingDismissedConfidence: 97,
    } as never)
    await recordEstimate({
      predictionId: 'pred-1', origin: 'news-indexer', probability: 72, ciLow: 60, ciHigh: 80,
      oracleSnapshot: { mean: 72, sources: [] },
    })
    expect(updateData().awaitingAiResolution).toBe(false)
  })

  it('recordEstimate does not read the dismissal when the write would not flag anyway', async () => {
    findUnique.mockResolvedValue({ confidence: 50, claimText: 'Claim', slug: 'claim' } as never)
    await recordEstimate({
      predictionId: 'pred-1', origin: 'clock', probability: 55,
      oracleSnapshot: { mean: 55, sources: [] },
    })
    expect(updateData().awaitingAiResolution).toBe(false)
    expect(findUnique).not.toHaveBeenCalledWith(
      expect.objectContaining({ select: { awaitingDismissedAt: true, awaitingDismissedConfidence: true } }),
    )
  })
})

describe('backfill adapters through the funnel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    writesReturn({ id: 'snap-1' })
    findUnique.mockResolvedValue({ confidence: 50, claimText: 'Claim', slug: 'claim' } as never)
    findFirst.mockResolvedValue(null as never)
  })

  it('saveOracleSnapshotOnly puts the estimate on the snapshot (chart + glide anchor can see it)', async () => {
    await saveOracleSnapshotOnly({
      predictionId: 'pred-1',
      oracleSnapshot: { mean: 44, articlesUsed: 5, sources: [] },
      confidence: 44,
      aiCiLow: 30,
      aiCiHigh: 58,
    })
    expect(snapshotData()).toMatchObject({
      origin: 'backfill',
      externalProbability: 44,
      articlesUsed: 5,
    })
  })

  it('markOraculAttempted records a probability-free backfill snapshot and leaves the prediction alone', async () => {
    await markOraculAttempted('pred-1', 'no-articles')
    expect(snapshotData()).toMatchObject({
      origin: 'backfill',
      externalProbability: null,
    })
    expect(update).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })
})

/**
 * F17 (daatan#1236): the glide clock's anchor must not reset on a write that carries
 * no new information — a push whose only article was gatekeeper-rejected recomputes
 * an unchanged pool and writes the same probability again. `recordEstimate` tags each
 * evidence-kind write with `materialChange` (did it move enough from the CURRENT
 * anchor to count as new information) and `evidenceAt` (when the evidence behind it
 * was actually published, not when this row was written) — getLatestEvidenceEstimate
 * then excludes non-material rows from anchor selection.
 */
describe('material-change anchor tagging (F17, daatan#1236)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    writesReturn({ id: 'snap-1' })
    findUnique.mockResolvedValue({ confidence: 50, claimText: 'Claim', slug: 'claim' } as never)
  })

  it('tags materialChange: true when there is no prior anchor (first-ever evidence write)', async () => {
    findFirst.mockResolvedValue(null as never)
    await recordEstimate({ predictionId: 'pred-1', origin: 'news-indexer', probability: 60, oracleSnapshot: { sources: [] } })
    expect(snapshotData()).toMatchObject({ materialChange: true })
  })

  it('tags materialChange: false on a rejected-article push — same probability as the current anchor, pool unchanged', async () => {
    findFirst.mockResolvedValue({ externalProbability: 60, createdAt: new Date('2026-08-01'), evidenceAt: null } as never)
    await recordEstimate({ predictionId: 'pred-1', origin: 'news-indexer', probability: 60, oracleSnapshot: { sources: [] } })
    expect(snapshotData()).toMatchObject({ materialChange: false })
  })

  it('tags materialChange: false on a 2-pt wobble — below EVIDENCE_ANCHOR_PTS (daatan#2073)', async () => {
    findFirst.mockResolvedValue({ externalProbability: 60, createdAt: new Date('2026-08-01'), evidenceAt: null } as never)
    await recordEstimate({ predictionId: 'pred-1', origin: 'news-indexer', probability: 58, oracleSnapshot: { sources: [] } })
    expect(snapshotData()).toMatchObject({ materialChange: false })
  })

  it('tags materialChange: true at exactly EVIDENCE_ANCHOR_PTS from the anchor', async () => {
    findFirst.mockResolvedValue({ externalProbability: 60, createdAt: new Date('2026-08-01'), evidenceAt: null } as never)
    await recordEstimate({ predictionId: 'pred-1', origin: 'news-indexer', probability: 63, oracleSnapshot: { sources: [] } })
    expect(snapshotData()).toMatchObject({ materialChange: true })
  })

  it('tags materialChange: true on a genuine update — probability moved by at least EVIDENCE_ANCHOR_PTS from the anchor', async () => {
    findFirst.mockResolvedValue({ externalProbability: 60, createdAt: new Date('2026-08-01'), evidenceAt: null } as never)
    await recordEstimate({ predictionId: 'pred-1', origin: 'news-indexer', probability: 65, oracleSnapshot: { sources: [] } })
    expect(snapshotData()).toMatchObject({ materialChange: true })
  })

  it('leaves materialChange at its safe default (true) for a clock write — anchor selection never reads clock rows anyway', async () => {
    await recordEstimate({ predictionId: 'pred-1', origin: 'clock', probability: 60, meta: { cause: 'glide' } })
    expect(snapshotData()).toMatchObject({ materialChange: true })
  })

  it('leaves evidenceAt null when no source carries a parseable publish date', async () => {
    findFirst.mockResolvedValue(null as never)
    await recordEstimate({
      predictionId: 'pred-1',
      origin: 'news-indexer',
      probability: 60,
      sources: [{ url: 'https://x.com/a', publishedDate: null }],
      oracleSnapshot: { sources: [] },
    })
    expect(snapshotData()).toMatchObject({ evidenceAt: null })
  })

  it('anchors evidenceAt to the newest oracleSnapshot.sources[].publishedAt, not write time — backfill of old evidence stays old', async () => {
    findFirst.mockResolvedValue(null as never)
    await saveOracleSnapshotOnly({
      predictionId: 'pred-1',
      oracleSnapshot: {
        sources: [
          { url: 'https://a.com/1', publishedAt: '2026-01-15T00:00:00.000Z' },
          { url: 'https://a.com/2', publishedAt: '2026-02-20T00:00:00.000Z' },
        ],
      },
      confidence: 44,
      aiCiLow: 30,
      aiCiHigh: 58,
    })
    expect(snapshotData().evidenceAt).toEqual(new Date('2026-02-20T00:00:00.000Z'))
  })

  it('prefers oracleSnapshot.sources[].publishedAt over the narrower push sources[].publishedDate', async () => {
    findFirst.mockResolvedValue(null as never)
    await recordEstimate({
      predictionId: 'pred-1',
      origin: 'news-indexer',
      probability: 60,
      sources: [{ url: 'https://push.com/a', publishedDate: '2026-06-01T00:00:00.000Z' }],
      oracleSnapshot: { sources: [{ url: 'https://pool.com/b', publishedAt: '2026-05-01T00:00:00.000Z' }] },
    })
    expect(snapshotData().evidenceAt).toEqual(new Date('2026-05-01T00:00:00.000Z'))
  })
})

/**
 * daatan#2525: an evidence write on an open-ended forecast publishes the pool glided by the
 * pool's own evidence age, with the function the daily requote uses. There is no anchor and
 * no hold flag: the number is a function of (pool, evidence age, time left).
 */
describe('evidence writes publish the glided pool (daatan#2525)', () => {
  const NOW = new Date('2026-06-01T06:00:00.000Z')
  const DEADLINE = new Date('2026-07-01T06:00:00.000Z') // 30 days left
  const target = (overrides: Record<string, unknown> = {}) => ({
    status: 'ACTIVE',
    outcomeType: 'BINARY',
    settled: false,
    claimArchetype: 'DIFFUSE',
    claimDirection: 'ARRIVAL',
    claimDeadline: DEADLINE,
    tauLeadDays: 0,
    resolveByDatetime: DEADLINE,
    confidence: 23,
    ...overrides,
  })

  /** The glide reads the forecast's temporal fields; every other read gets the plain row. */
  function mockPrediction(glideRow: Record<string, unknown> | null) {
    findUnique.mockImplementation(((args: { select?: Record<string, unknown> }) =>
      Promise.resolve(
        args.select?.claimArchetype ? glideRow : { confidence: 23, claimText: 'Claim', slug: 'claim' },
      )) as never)
  }
  const write = (extra: Record<string, unknown> = {}) =>
    recordEstimate({
      predictionId: 'pred-1',
      origin: 'news-indexer',
      probability: 50,
      ciLow: 30,
      ciHigh: 70,
      oracleSnapshot: { sources: [] },
      now: NOW,
      ...extra,
    })

  beforeEach(() => {
    vi.clearAllMocks()
    writesReturn({ id: 'snap-1' })
    findFirst.mockResolvedValue(null)
    mockPrediction(target())
  })

  it('publishes pool glided by c = left / (left + age); the snapshot keeps the raw pool', async () => {
    // 30 days left, evidence 10 days old: c = 0.75, ARRIVAL 1 - 0.5^0.75 = 0.405.
    // The requote test with the same pool, age and deadline publishes the same 41.
    await write({ meanEvidenceAgeDays: 10 })
    expect(updateData()).toMatchObject({ confidence: 41 })
    expect(updateData().aiCiLow as number).toBeLessThanOrEqual(41)
    expect(updateData().aiCiHigh as number).toBeGreaterThanOrEqual(41)
    expect(snapshotData()).toMatchObject({
      externalProbability: 50,
      publishedProbability: 41,
      publishCause: 'evidence',
      meta: { glide: { engineVersion: 'glide-v2', cause: 'glide', pool: 50, evidenceAgeDays: 10, c: 0.75, direction: 'ARRIVAL' } },
    })
  })

  it('a pool with no dated row leaves the standing number, and records it as held', async () => {
    await write({ meanEvidenceAgeDays: null })
    expect(update).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect(snapshotData()).toMatchObject({
      externalProbability: 50,
      publishedProbability: 23,
      publishCause: 'held',
      meta: { glide: { cause: 'held', pool: 50, evidenceAgeDays: null, direction: 'ARRIVAL', at: expect.any(String) } },
    })
  })

  it('a pool with no dated row publishes the raw pool when there is no standing number', async () => {
    mockPrediction(target({ confidence: null }))
    await write({ meanEvidenceAgeDays: null })
    expect(updateData()).toMatchObject({ confidence: 50, aiCiLow: 30, aiCiHigh: 70 })
  })

  it('past the horizon with newer evidence, publishes the raw pool: fresh evidence still moves the number', async () => {
    const past = new Date('2026-05-01T00:00:00.000Z')
    mockPrediction(target({ claimDeadline: past, resolveByDatetime: past }))
    await write({ meanEvidenceAgeDays: 5 })
    expect(updateData()).toMatchObject({ confidence: 50, aiCiLow: 30, aiCiHigh: 70 })
    expect(snapshotData()).toMatchObject({ publishedProbability: 50, publishCause: 'evidence' })
  })

  it('a write that is not a pool aggregate publishes its number as is', async () => {
    await write()
    expect(updateData()).toMatchObject({ confidence: 50, aiCiLow: 30, aiCiHigh: 70 })
    expect(snapshotData()).toMatchObject({ publishedProbability: 50, publishCause: 'evidence' })
    expect(findUnique).not.toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ claimArchetype: true }) }),
    )
  })

  it('a forecast that does not glide (not open-ended) publishes the raw pool', async () => {
    mockPrediction(target({ claimArchetype: 'SCHEDULED' }))
    await write({ meanEvidenceAgeDays: 10 })
    expect(updateData()).toMatchObject({ confidence: 50, aiCiLow: 30, aiCiHigh: 70 })
  })

  it('a backed settlement pin is never glided', async () => {
    await write({ probability: 97, ciLow: 91, ciHigh: 99, settled: true, oracleSnapshot: settledPool(), meanEvidenceAgeDays: 10 })
    expect(updateData()).toMatchObject({ confidence: 97 })
    expect(snapshotData()).toMatchObject({ publishedProbability: 97, publishCause: 'pin' })
  })

  it('a pool that asserts settlement is not glided even under an origin that cannot latch', async () => {
    await write({ origin: 'republish', probability: 97, ciLow: 91, ciHigh: 99, settled: true, meanEvidenceAgeDays: 10 })
    expect(updateData()).toMatchObject({ confidence: 97, aiCiLow: 91, aiCiHigh: 99 })
    expect(updateData()).not.toHaveProperty('settled')
  })

  it('a clock requote records cause "clock"', async () => {
    await recordEstimate({ predictionId: 'pred-1', origin: 'clock', probability: 21 })
    expect(snapshotData()).toMatchObject({ publishedProbability: 21, publishCause: 'clock' })
  })

  it('a write that produced no number records nothing as published', async () => {
    await recordEstimate({ predictionId: 'pred-1', origin: 'analyze', probability: null, insufficientData: true, insufficientReason: 'too_thin' })
    expect(snapshotData()).toMatchObject({ publishedProbability: null, publishCause: null })
  })
})

describe('latestEvidenceAssertsSettlement — is the pin the thing we are publishing right now?', () => {
  const ASSERTED_AT = new Date('2026-08-15T22:24:00.000Z')

  beforeEach(() => {
    vi.clearAllMocks()
  })

  // Two queries, one question: the newest evidence snapshot and the newest one that
  // asserts settlement have to be the SAME row. `some: {settled:true}` alone would
  // match a forecast whose pin was superseded days ago by ordinary evidence.
  it('reports the assertion when the newest evidence snapshot is the asserting one', async () => {
    findFirst
      .mockResolvedValueOnce({ id: 'snap-9', createdAt: ASSERTED_AT, externalProbability: 97 } as never)
      .mockResolvedValueOnce({ id: 'snap-9' } as never)

    await expect(latestEvidenceAssertsSettlement('pred-1')).resolves.toEqual({
      assertedAt: ASSERTED_AT,
      probability: 97,
    })
  })

  it('reports nothing once newer evidence has superseded the assertion', async () => {
    findFirst
      .mockResolvedValueOnce({ id: 'snap-12', createdAt: new Date(), externalProbability: 62 } as never)
      .mockResolvedValueOnce({ id: 'snap-9' } as never)

    await expect(latestEvidenceAssertsSettlement('pred-1')).resolves.toBeNull()
  })

  it('reports nothing when no snapshot ever asserted settlement', async () => {
    findFirst
      .mockResolvedValueOnce({ id: 'snap-12', createdAt: new Date(), externalProbability: 62 } as never)
      .mockResolvedValueOnce(null as never)

    await expect(latestEvidenceAssertsSettlement('pred-1')).resolves.toBeNull()
  })

  it('ignores clock snapshots and abstentions on both sides of the comparison', async () => {
    findFirst
      .mockResolvedValueOnce({ id: 'snap-9', createdAt: ASSERTED_AT, externalProbability: 97 } as never)
      .mockResolvedValueOnce({ id: 'snap-9' } as never)

    await latestEvidenceAssertsSettlement('pred-1')

    for (const call of findFirst.mock.calls) {
      const where = (call[0] as { where: Record<string, unknown> }).where
      expect(where).toMatchObject({ insufficientData: false, kind: { not: 'clock' } })
    }
  })
})

describe('the settlement bar — a pin must be backed by its pool (#1525)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    writesReturn({ id: 'snap-1' }, { settled: true })
    findUnique.mockResolvedValue({ confidence: 50, claimText: 'Claim', slug: 'claim' } as never)
    findFirst.mockResolvedValue(null as never)
  })

  const pin = (oracleSnapshot: unknown) =>
    recordEstimate({
      predictionId: 'pred-1',
      origin: 'news-indexer',
      probability: 97,
      settled: true,
      oracleSnapshot: oracleSnapshot as never,
      meanEvidenceAgeDays: null,
    })

  it('latches a unanimous pool, however small — 2 of 2 is the strongest evidence there is', async () => {
    await pin(settledPool(2, 2))
    expect(updateData()).toMatchObject({ settled: true })
  })

  it('latches 3 of 5', async () => {
    await pin(settledPool(3, 5))
    expect(updateData()).toMatchObject({ settled: true })
  })

  // The case that motivated the change: raising the bare count would have rejected
  // 2-of-2 above while still admitting these, because count tracks pool size.
  it('refuses 2 of 97 and 3 of 123 — a settlement claim 2% of the pool supports', async () => {
    await pin(settledPool(2, 97))
    expect(updateData()).not.toHaveProperty('settled')

    update.mockClear()
    await pin(settledPool(3, 123))
    expect(updateData()).not.toHaveProperty('settled')
  })

  // daatan#2121: on a long-running forecast the pool is mostly pre-event articles, so the
  // share became unreachable — 13 settling of 499 (9 outlets) on a pin that was right.
  const bigPool = (outlets: string[], total: number) => ({
    mean: 3,
    sources: Array.from({ length: total }, (_, i) =>
      i < outlets.length ? { settled: true, outletName: outlets[i] } : { settled: false, outletName: 'pre-event' }),
  })

  it('latches a large pool once at least 4 distinct outlets report the outcome (#2121)', async () => {
    await pin(bigPool(['PBS', 'France24', 'BBC', 'UPI'], 499))
    expect(updateData()).toMatchObject({ settled: true })
  })

  it('still refuses a large pool with only 3 distinct outlets', async () => {
    await pin(bigPool(['PBS', 'France24', 'BBC'], 499))
    expect(updateData()).not.toHaveProperty('settled')
  })

  it('counts syndicated echoes of one outlet once, falling back to sourceName', async () => {
    await pin(bigPool(['Reuters', 'reuters', 'Reuters ', 'BBC', 'BBC'], 499))
    expect(updateData()).not.toHaveProperty('settled')

    update.mockClear()
    await pin({
      mean: 3,
      sources: [
        ...['a', 'b', 'c', 'd'].map((n) => ({ settled: true, sourceName: n })),
        ...Array.from({ length: 400 }, () => ({ settled: false })),
      ],
    })
    expect(updateData()).toMatchObject({ settled: true })
  })

  it('does not count settling rows that carry no outlet identity', async () => {
    await pin({ mean: 3, sources: [...Array.from({ length: 10 }, () => ({ settled: true })), ...Array.from({ length: 400 }, () => ({ settled: false }))] })
    expect(updateData()).not.toHaveProperty('settled')
  })

  it('refuses 1 of 1 — unanimous, but the count floor is what stops a share test there', async () => {
    await pin(settledPool(1, 1))
    expect(updateData()).not.toHaveProperty('settled')
  })

  it('fails closed when the pin arrives without a pool at all', async () => {
    await pin({})
    expect(updateData()).not.toHaveProperty('settled')

    update.mockClear()
    await pin(undefined)
    expect(updateData()).not.toHaveProperty('settled')
  })

  it('keeps the estimate a rejected pin came with — only the latch is withheld', async () => {
    await pin(settledPool(2, 97))
    expect(updateData()).toMatchObject({ confidence: 97 })
    expect(snapshotData()).toMatchObject({ externalProbability: 97 })
  })

  it('holds a rejected pin out of the Awaiting Resolution band as well', async () => {
    await pin(settledPool(2, 97))
    // 97 clears AWAITING_AI_RESOLUTION_HIGH on level, but a pin is admitted on its
    // backing or not at all (#1248) — its confidence is a constant, not a level.
    expect(updateData()).toMatchObject({ awaitingAiResolution: false })
  })

  it('sends no settled-line alert for a rejected pin', async () => {
    findUnique.mockResolvedValue({ confidence: 50, claimText: 'Claim', slug: 'claim' } as never)
    await pin(settledPool(2, 97))
    expect(notify).not.toHaveBeenCalled()
  })

  it('logs the rejection with both counts, so the rate is visible immediately', async () => {
    await pin(settledPool(2, 97))
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ predictionId: 'pred-1', settling: 2, total: 97, outlets: 0, backed: false }),
      expect.stringContaining('settlement pin rejected'),
    )
  })

  it('says nothing when the pool does back the claim', async () => {
    await pin(settledPool(4, 4))
    expect(logInfo).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('settlement pin rejected'),
    )
  })
})

describe('a latched forecast keeps its pin (daatan#2558)', () => {
  const latched = (confidence = 97) =>
    findUnique.mockResolvedValue({ confidence, claimText: 'Claim', slug: 'claim', settled: true } as never)
  /** The newest latching write published `pin`; null when no snapshot records one. */
  const pinOnRecord = (pin: number | null) =>
    findFirst.mockImplementation((async (args: { where?: { publishCause?: string } }) =>
      args?.where?.publishCause === 'pin' && pin !== null ? { publishedProbability: pin } : null) as never)

  beforeEach(() => {
    vi.clearAllMocks()
    writesReturn({ id: 'snap-1' }, { settled: true })
    pinOnRecord(97)
  })

  const unpinned = (over: Partial<Parameters<typeof recordEstimate>[0]> = {}) =>
    recordEstimate({
      predictionId: 'pred-1', origin: 'news-indexer', probability: 70, ciLow: 60, ciHigh: 80,
      oracleSnapshot: { mean: 70, sources: [] }, meanEvidenceAgeDays: 4, ...over,
    })

  it('an unpinned pool does not move the number, and the row says what the pool read', async () => {
    latched(97)
    await unpinned()
    expect(updateData()).toMatchObject({ confidence: 97 })
    expect(updateData()).not.toHaveProperty('aiCiLow')
    expect(snapshotData()).toMatchObject({
      externalProbability: 70,
      publishedProbability: 97,
      publishCause: 'held',
      meta: { latchHold: { pool: 70, pin: 97 } },
    })
    expect(notify).not.toHaveBeenCalled()
  })

  it('puts a forecast that drifted before the hold back on its pin, without the stale band', async () => {
    latched(11)
    pinOnRecord(3)
    await unpinned({ probability: 11 })
    expect(updateData()).toMatchObject({ confidence: 3, aiCiLow: null, aiCiHigh: null })
    expect(snapshotData()).toMatchObject({ publishedProbability: 3, publishCause: 'held' })
  })

  it('leaves the standing number when no snapshot records the pin', async () => {
    latched(97)
    pinOnRecord(null)
    await unpinned()
    expect(updateData()).toMatchObject({ confidence: 97 })
    expect(snapshotData()).toMatchObject({ publishedProbability: 97, publishCause: 'held' })
  })

  it('a backed pin on the other side replaces the held number and pages', async () => {
    latched(97)
    await recordEstimate({
      predictionId: 'pred-1', origin: 'news-indexer', probability: 3, settled: true,
      oracleSnapshot: { mean: 3, sources: [{ settled: true, outletName: 'a' }, { settled: true, outletName: 'b' }] },
      meanEvidenceAgeDays: 1,
    })
    expect(updateData()).toMatchObject({ confidence: 3, settled: true })
    expect(snapshotData()).toMatchObject({ publishedProbability: 3, publishCause: 'pin' })
    expect(vi.mocked(notifySettled)).toHaveBeenCalledTimes(1)
  })

  it('a pin the pool does not back cannot move a held number', async () => {
    latched(97)
    await recordEstimate({
      predictionId: 'pred-1', origin: 'news-indexer', probability: 3, settled: true,
      oracleSnapshot: { mean: 3, sources: [{ settled: true }, ...Array.from({ length: 40 }, () => ({ settled: false }))] },
      meanEvidenceAgeDays: 1,
    })
    expect(updateData()).toMatchObject({ confidence: 97 })
    expect(updateData()).not.toHaveProperty('settled')
  })

  it('an operator republish does not release it either', async () => {
    latched(97)
    await unpinned({ origin: 'republish' })
    expect(updateData()).toMatchObject({ confidence: 97 })
  })

  it('an unlatched forecast is untouched by any of this', async () => {
    findUnique.mockResolvedValue({ confidence: 97, claimText: 'Claim', slug: 'claim', settled: false } as never)
    await unpinned()
    expect(updateData()).toMatchObject({ confidence: 70, aiCiLow: 60, aiCiHigh: 80 })
    expect(snapshotData()).toMatchObject({ publishedProbability: 70, publishCause: 'evidence' })
  })
})

describe('only a pool aggregate may set the latch (daatan#2558)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    writesReturn({ id: 'snap-1' }, { settled: true })
    findUnique.mockResolvedValue({ confidence: 64, claimText: 'Claim', slug: 'claim', settled: false } as never)
    findFirst.mockResolvedValue(null as never)
  })

  it('a single-run fallback publishes its pin but does not latch', async () => {
    // 12 of 15 settling: clears the share bar, as the two runs on prod did.
    await recordEstimate({
      predictionId: 'pred-1', origin: 'backfill', probability: 97, settled: true,
      oracleSnapshot: settledPool(12, 15),
    })
    expect(updateData()).toMatchObject({ confidence: 97 })
    expect(updateData()).not.toHaveProperty('settled')
    expect(snapshotData()).toMatchObject({ publishedProbability: 97, publishCause: 'evidence' })
    expect(vi.mocked(notifySettled)).not.toHaveBeenCalled()
  })

  it('the same pin from the pool aggregate latches', async () => {
    await recordEstimate({
      predictionId: 'pred-1', origin: 'backfill', probability: 97, settled: true,
      oracleSnapshot: settledPool(12, 15), meanEvidenceAgeDays: null,
    })
    expect(updateData()).toMatchObject({ confidence: 97, settled: true })
  })
})
