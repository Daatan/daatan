import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/services/telegram', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(Object.keys(actual).map((key) => [key, typeof actual[key] === 'function' ? vi.fn() : actual[key]]))
})

import { prisma } from '@/lib/prisma'
import { clearSettledLatch, latestEvidenceAssertsSettlement, recordEstimate, type RecordEstimateInput } from '@/lib/services/context'
import { notifyHighConfidence, notifySettled, notifyUnlatchedPin } from '@/lib/services/telegram'
import { runRequote } from '@/lib/services/temporal-clock'

/**
 * The estimate write path against a real Postgres (daatan#2540). `record-estimate.test.ts`
 * checks one write at a time on mocks; here each write reads back what the previous ones
 * stored, which is where the latch, the held pin and the 3-point rule live. The glide has
 * its own real-database test (`glide-replay.integration.test.ts`), so most forecasts here
 * have no archetype and publish their pool as is.
 */

const NOW = new Date('2026-12-01T00:00:00.000Z')

let seq = 0
async function makeForecast(over: Record<string, unknown> = {}) {
  seq++
  const user = await prisma.user.create({ data: { email: `re${seq}@example.com`, name: `R${seq}`, rs: 100 } })
  return prisma.prediction.create({
    data: {
      claimText: `Claim ${seq} happens by the end of December 2026`,
      slug: `re-claim-${seq}`,
      authorId: user.id,
      status: 'ACTIVE',
      outcomeType: 'BINARY',
      resolveByDatetime: new Date('2026-12-31T00:00:00.000Z'),
      shareToken: `re-${seq}-${Date.now()}`,
      ...over,
    } as Parameters<typeof prisma.prediction.create>[0]['data'],
  })
}

const row = (i: number, settled: boolean) => ({
  sourceId: `outlet-${i}`,
  sourceName: `Outlet ${i}`,
  url: `https://example.com/${i}`,
  stance: 0.5,
  publishedAt: '2026-11-30T00:00:00.000Z',
  settled,
})

/** A whole-pool push, the ordinary writer. */
const push = (predictionId: string, probability: number, over: Partial<RecordEstimateInput> = {}) =>
  recordEstimate({
    predictionId,
    origin: 'news-indexer',
    probability,
    ciLow: Math.max(1, probability - 10),
    ciHigh: Math.min(99, probability + 10),
    oracleSnapshot: { mean: probability, settled: false, articlesUsed: 2, sources: [row(1, false), row(2, false)] },
    meanEvidenceAgeDays: 1,
    now: NOW,
    ...over,
  })

/** The same push with a pin that every row of the pool backs. */
const pushPin = (predictionId: string, probability: number, now = NOW) =>
  push(predictionId, probability, {
    settled: true,
    oracleSnapshot: { mean: probability, settled: true, articlesUsed: 2, sources: [row(1, true), row(2, true)] },
    now,
  })

const forecast = (id: string) => prisma.prediction.findUniqueOrThrow({ where: { id } })
const snapshots = (predictionId: string) =>
  prisma.contextSnapshot.findMany({ where: { predictionId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
const lastSnapshot = async (predictionId: string) => (await snapshots(predictionId)).at(-1)

/**
 * Run two writes that overlap: both start while another transaction holds the forecast's row,
 * so neither can finish, then the row is released and they commit in the order given.
 */
async function overlapping(id: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  const waiting = async (n: number) => {
    await vi.waitFor(async () => {
      const [{ count }] = await prisma.$queryRaw<Array<{ count: number }>>`
        SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`
      expect(count).toBe(n)
    }, { timeout: 5_000 })
  }
  const writes: Promise<unknown>[] = []
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM predictions WHERE id = ${id} FOR NO KEY UPDATE`
    writes.push(first())
    await waiting(1)
    writes.push(second())
    await waiting(2)
  }, { timeout: 15_000 })
  await Promise.all(writes)
}

describe('recordEstimate on a real database', () => {
  beforeEach(() => {
    vi.mocked(notifySettled).mockClear()
    vi.mocked(notifyHighConfidence).mockClear()
  })

  it('stores the number, the band and the snapshot that explains them', async () => {
    const { id } = await makeForecast()
    await push(id, 62)

    expect(await forecast(id)).toMatchObject({ confidence: 62, aiCiLow: 52, aiCiHigh: 72, settled: false, awaitingAiResolution: false })
    expect(await lastSnapshot(id)).toMatchObject({
      kind: 'evidence',
      origin: 'news-indexer',
      externalProbability: 62,
      publishedProbability: 62,
      publishCause: 'evidence',
      articlesUsed: 2,
      evidenceAt: new Date('2026-11-30T00:00:00.000Z'),
      // Filled by the database trigger, never by the app.
      oracleSettled: false,
      oracleMean: 62,
    })
  })

  it('a latched forecast keeps its pin until another backed pin or a human clear', async () => {
    const { id } = await makeForecast()
    await push(id, 70)
    await pushPin(id, 97)
    expect(await forecast(id)).toMatchObject({ confidence: 97, settled: true, settledAt: NOW, awaitingAiResolution: true })
    expect(await lastSnapshot(id)).toMatchObject({ publishedProbability: 97, publishCause: 'pin', oracleSettled: true })
    expect(notifySettled).toHaveBeenCalledTimes(1)

    // An unpinned pool: the row records it, the page does not move.
    const pinned = await forecast(id)
    await push(id, 60)
    expect(await forecast(id)).toMatchObject({
      confidence: 97, aiCiLow: pinned.aiCiLow, aiCiHigh: pinned.aiCiHigh, settled: true, awaitingAiResolution: true,
    })
    expect(await lastSnapshot(id)).toMatchObject({
      externalProbability: 60, publishedProbability: 97, publishCause: 'held', meta: { latchHold: { pool: 60, pin: 97 } },
    })
    expect(notifySettled).toHaveBeenCalledTimes(1)

    // A backed pin on the other side replaces it, and pages again.
    const later = new Date('2026-12-02T00:00:00.000Z')
    await pushPin(id, 3, later)
    expect(await forecast(id)).toMatchObject({ confidence: 3, settled: true, settledAt: later })
    expect(notifySettled).toHaveBeenCalledTimes(2)

    // The newest pin is the one that holds now.
    await push(id, 55)
    expect(await forecast(id)).toMatchObject({ confidence: 3, settled: true })

    await clearSettledLatch(id, 'admin-1', later)
    await push(id, 55)
    expect(await forecast(id)).toMatchObject({ confidence: 55, settled: false, settledAt: null, settledClearedBy: 'admin-1' })
    expect(await lastSnapshot(id)).toMatchObject({ publishedProbability: 55, publishCause: 'evidence' })
  })

  it('a pin from a single-run fallback publishes its number and does not latch', async () => {
    const { id } = await makeForecast()
    await push(id, 97, {
      settled: true,
      oracleSnapshot: { mean: 97, settled: true, articlesUsed: 2, sources: [row(1, true), row(2, true)] },
      meanEvidenceAgeDays: undefined,
    })
    expect(await forecast(id)).toMatchObject({ confidence: 97, settled: false, settledAt: null })
    expect(await lastSnapshot(id)).toMatchObject({ publishCause: 'evidence' })
  })

  it('an abstention is recorded and leaves the published estimate standing', async () => {
    const { id } = await makeForecast()
    await push(id, 94)
    await push(id, 0, { probability: null, ciLow: null, ciHigh: null, insufficientData: true, insufficientReason: 'all_off_topic', poolSize: 2 })

    expect(await forecast(id)).toMatchObject({ confidence: 94, aiCiLow: 84, aiCiHigh: 99, awaitingAiResolution: true })
    expect(await lastSnapshot(id)).toMatchObject({
      insufficientData: true, externalProbability: null, publishedProbability: null, publishCause: null,
      meta: { abstain: { reason: 'all_off_topic', poolSize: 2 } },
    })
  })

  it('measures a material change from the last material write, so small moves add up', async () => {
    const { id } = await makeForecast()
    for (const p of [50, 52, 53, 54]) await push(id, p)
    expect((await snapshots(id)).map((s) => [s.externalProbability, s.materialChange])).toEqual([
      [50, true], [52, false], [53, true], [54, false],
    ])
  })

  it('analyze replaces the text and drops only its stale translations; an empty summary touches neither', async () => {
    const { id } = await makeForecast({ detailsText: 'Old text' })
    const translate = (fieldName: string) =>
      prisma.predictionTranslation.create({ data: { predictionId: id, fieldName, language: 'he', translatedText: 'x' } })
    await translate('claimText')
    await translate('detailsText')
    const left = async () => (await prisma.predictionTranslation.findMany({ where: { predictionId: id } })).map((t) => t.fieldName).sort()

    await push(id, 60, { origin: 'analyze', summary: '' })
    expect((await forecast(id)).detailsText).toBe('Old text')
    expect(await left()).toEqual(['claimText', 'detailsText'])

    await push(id, 61, { origin: 'analyze', summary: 'New text' })
    expect(await forecast(id)).toMatchObject({ detailsText: 'New text', contextUpdatedAt: NOW })
    expect(await left()).toEqual(['claimText'])
  })

  it('a forecast with no estimate yet keeps none through an abstention, then takes the first number', async () => {
    const { id } = await makeForecast()
    await push(id, 0, { probability: null, ciLow: null, ciHigh: null, insufficientData: true, insufficientReason: 'all_off_topic' })
    expect((await forecast(id)).confidence).toBeNull()

    await push(id, 85)
    expect(await forecast(id)).toMatchObject({ confidence: 85, aiCiLow: 75, aiCiHigh: 95 })
    expect(await lastSnapshot(id)).toMatchObject({ publishedProbability: 85, publishCause: 'evidence' })
    expect(notifyHighConfidence).toHaveBeenCalledTimes(1)
  })

  it('an open-ended forecast takes its first number from an undated pool as is, then holds it', async () => {
    const { id } = await makeForecast({
      claimArchetype: 'DIFFUSE',
      claimDirection: 'ARRIVAL',
      claimDeadline: new Date('2026-12-31T00:00:00.000Z'),
      tauLeadDays: 0,
    })
    await push(id, 40, { meanEvidenceAgeDays: null })
    expect(await forecast(id)).toMatchObject({ confidence: 40, aiCiLow: 30, aiCiHigh: 50 })
    expect(await lastSnapshot(id)).toMatchObject({ publishedProbability: 40, publishCause: 'evidence' })

    await push(id, 70, { meanEvidenceAgeDays: null })
    expect(await forecast(id)).toMatchObject({ confidence: 40, aiCiLow: 30, aiCiHigh: 50 })
    expect(await lastSnapshot(id)).toMatchObject({ externalProbability: 70, publishedProbability: 40, publishCause: 'held' })
  })

  it('two writers at once both leave a row, and the later commit is published with its own band', async () => {
    const { id } = await makeForecast()
    await push(id, 50)
    await overlapping(id, () => push(id, 60), () => push(id, 30))

    expect(await forecast(id)).toMatchObject({ confidence: 30, aiCiLow: 20, aiCiHigh: 40 })
    expect((await snapshots(id)).map((s) => s.externalProbability)).toEqual([50, 60, 30])
  })

  // Each writer once read the latch before its transaction, so one that read before a pin
  // committed published its own number over the pinned one (daatan#2540).
  it.each([
    ['push', () => ({})],
    ['clock', () => ({ origin: 'clock' as const, oracleSnapshot: undefined })],
  ])('a pin survives an unpinned %s write that overlaps it', async (_name, over) => {
    const { id } = await makeForecast()
    await push(id, 70)
    await overlapping(id, () => pushPin(id, 97), () => push(id, 60, over()))

    expect(await forecast(id)).toMatchObject({ confidence: 97, settled: true, awaitingAiResolution: true })
    expect((await snapshots(id)).map((s) => [s.publishedProbability, s.publishCause])).toEqual([
      [70, 'evidence'], [97, 'pin'], [97, 'held'],
    ])
  })

  it('a pin that waits for an unpinned write is the number that stays', async () => {
    const { id } = await makeForecast()
    await push(id, 70)
    await overlapping(id, () => push(id, 60), () => pushPin(id, 97))

    expect(await forecast(id)).toMatchObject({ confidence: 97, settled: true })
    expect((await lastSnapshot(id))?.publishCause).toBe('pin')
    expect(notifySettled).toHaveBeenCalledTimes(1)
  })

  it('writes nothing at all when the forecast row cannot be updated', async () => {
    const { id } = await makeForecast()
    await push(id, 40)
    await prisma.$executeRaw`
      CREATE FUNCTION re_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by test'; END $$`
    await prisma.$executeRaw`
      CREATE TRIGGER re_test_refuse BEFORE UPDATE ON predictions FOR EACH ROW EXECUTE FUNCTION re_test_refuse()`
    try {
      await expect(push(id, 80)).rejects.toThrow(/refused by test/)
    } finally {
      await prisma.$executeRaw`DROP TRIGGER re_test_refuse ON predictions`
      await prisma.$executeRaw`DROP FUNCTION re_test_refuse()`
    }
    expect((await snapshots(id)).map((s) => s.externalProbability)).toEqual([40])
    expect((await forecast(id)).confidence).toBe(40)
  })
})

// retro#1198: `recomputeFromPool` hands over the ordinary estimate plus the pin it set aside.
describe('a settlement pin that was not published for weak backing', () => {
  const weakPin = { probability: 97, settling: 2, total: 9, outlets: 2 }

  it('publishes a gliding number, latches nothing, and still reaches a human', async () => {
    const forecast = await makeForecast({
      claimArchetype: 'DIFFUSE',
      claimDirection: 'ARRIVAL',
      claimDeadline: new Date('2026-12-31T23:59:59.000Z'),
    })
    await push(forecast.id, 67, { meanEvidenceAgeDays: 15, weakPin })

    const after = await prisma.prediction.findUniqueOrThrow({ where: { id: forecast.id } })
    expect(after.settled).toBe(false)
    expect(after.awaitingAiResolution).toBe(false)
    expect(after.confidence).toBeLessThan(67)
    const snap = await prisma.contextSnapshot.findFirstOrThrow({ where: { predictionId: forecast.id } })
    expect(snap).toMatchObject({ externalProbability: 67, publishedProbability: after.confidence, publishCause: 'evidence', oracleSettled: false })
    expect(snap.meta).toMatchObject({ weakPin })

    expect(await latestEvidenceAssertsSettlement(forecast.id)).toEqual({ assertedAt: snap.createdAt, probability: 97 })
    await runRequote({ archetypes: [], now: NOW })
    expect(notifyUnlatchedPin).toHaveBeenCalledWith(expect.objectContaining({ id: forecast.id }), 97, snap.createdAt)
    expect(await prisma.prediction.findUniqueOrThrow({ where: { id: forecast.id } })).toMatchObject({ awaitingAiResolution: true })

    // Ordinary evidence afterwards withdraws the claim.
    await push(forecast.id, 60, { now: new Date('2026-12-02T00:00:00.000Z') })
    expect(await latestEvidenceAssertsSettlement(forecast.id)).toBeNull()
  })
})
