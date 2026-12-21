import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: {
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}))

vi.mock('@/lib/services/context', () => ({
  saveClockSnapshot: vi.fn(),
  getHeldPinProbability: vi.fn(),
  getLatestPoolNumber: vi.fn(),
  latestEvidenceAssertsSettlement: vi.fn(),
}))

vi.mock('@/lib/services/evidence-pool', () => ({
  recomputeFromPool: vi.fn(),
}))

vi.mock('@/lib/services/temporal-classifier', () => ({
  classifyAndStoreTemporal: vi.fn(),
}))

vi.mock('@/lib/services/telegram', () => ({
  notifyDeadlinePassedQuietly: vi.fn(),
  notifyDeadlineApproaching: vi.fn(),
  notifyPendingPastDeadline: vi.fn(),
  notifyProvisionalImpossibility: vi.fn(),
  notifyDeadlineDivergence: vi.fn(),
  notifyRequoteSummary: vi.fn(),
  notifyHighConfidence: vi.fn(),
  notifySettledDrift: vi.fn(),
  notifyUnlatchedPin: vi.fn(),
}))

import { prisma } from '@/lib/prisma'
import {
  saveClockSnapshot,
  getHeldPinProbability,
  getLatestPoolNumber,
  latestEvidenceAssertsSettlement,
} from '@/lib/services/context'
import { recomputeFromPool, type PoolRecompute } from '@/lib/services/evidence-pool'
import { classifyAndStoreTemporal } from '@/lib/services/temporal-classifier'
import {
  notifyDeadlinePassedQuietly,
  notifyDeadlineApproaching,
  notifyPendingPastDeadline,
  notifyProvisionalImpossibility,
  notifyDeadlineDivergence,
  notifyRequoteSummary,
  notifyHighConfidence,
  notifySettledDrift,
  notifyUnlatchedPin,
} from '@/lib/services/telegram'
import { runRequote, headsUpThreshold } from '@/lib/services/temporal-clock'

const findMany = vi.mocked(prisma.prediction.findMany)
const update = vi.mocked(prisma.prediction.update)
const updateMany = vi.mocked(prisma.prediction.updateMany)
const saveClock = vi.mocked(saveClockSnapshot)
const recompute = vi.mocked(recomputeFromPool)
const classify = vi.mocked(classifyAndStoreTemporal)
const deadlineAlert = vi.mocked(notifyDeadlinePassedQuietly)
const pendingAlert = vi.mocked(notifyPendingPastDeadline)
const headsUpAlert = vi.mocked(notifyDeadlineApproaching)
const provisionalAlert = vi.mocked(notifyProvisionalImpossibility)
const divergenceAlert = vi.mocked(notifyDeadlineDivergence)
const summaryAlert = vi.mocked(notifyRequoteSummary)
const highConfidenceAlert = vi.mocked(notifyHighConfidence)
const settledDriftAlert = vi.mocked(notifySettledDrift)
const getPin = vi.mocked(getHeldPinProbability)
const getPool = vi.mocked(getLatestPoolNumber)
const unlatchedPinAlert = vi.mocked(notifyUnlatchedPin)
const assertsSettlement = vi.mocked(latestEvidenceAssertsSettlement)

const NOW = new Date('2026-06-01T06:00:00.000Z')

/** A pool recompute result: `p`, `ciLow`, `ciHigh` in percent, the evidence age in days. */
const poolResult = (o: {
  p: number
  ageDays: number | null
  ciLow?: number
  ciHigh?: number
  settled?: boolean
  insufficientData?: boolean
  suppression?: string | null
  usableArticles?: { settled: boolean | null; addedAt: Date }[]
}): PoolRecompute => ({
  mean: o.p / 50 - 1,
  std: 0.2,
  ciLow: (o.ciLow ?? o.p) / 50 - 1,
  ciHigh: (o.ciHigh ?? o.p) / 50 - 1,
  articlesUsed: 12,
  settled: o.settled ?? false,
  insufficientData: o.insufficientData ?? false,
  reason: null,
  poolSize: 12,
  usableSize: 12,
  excludedCount: 0,
  incompleteCount: 0,
  usableArticles: (o.usableArticles ?? []) as never,
  evidenceMass: 3,
  nEff: 8,
  ageAdjustedMass: 5,
  meanEvidenceAgeDays: o.ageDays,
  settlementSuppressionReason: o.suppression ?? null,
})

/**
 * The pool a candidate's recompute returns, written the way these tests were first written:
 * a number and the date of the evidence behind it. `c = left / (left + age)` equals the old
 * anchor glide's `(tEff - now) / (tEff - tLast)` when `age = now - tLast`, so every expected
 * number below is unchanged from the anchor-based clock.
 */
const mockPool = (
  a: { externalProbability: number; createdAt: Date; ciLow: number; ciHigh: number; settled: boolean; evidenceAt?: Date | null } | null,
) =>
  recompute.mockResolvedValue(
    a === null
      ? null
      : poolResult({
          p: a.externalProbability,
          ageDays: (NOW.getTime() - a.createdAt.getTime()) / 86_400_000,
          ciLow: a.ciLow,
          ciHigh: a.ciHigh,
          settled: a.settled,
        }),
  )

const row = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'pred-1',
  slug: 'pred-1-slug',
  claimText: 'X will happen by end of June',
  confidence: 65,
  aiCiLow: 55,
  aiCiHigh: 75,
  claimDeadline: new Date('2026-06-30T23:59:59.999Z'),
  claimDirection: 'ARRIVAL',
  claimArchetype: 'DIFFUSE',
  tauLeadDays: 0,
  resolveByDatetime: new Date('2026-06-30T23:59:59.999Z'),
  createdAt: new Date('2026-03-01T00:00:00.000Z'),
  deadlinePassedAlertAt: null,
  teffProvisionalAlertAt: null,
  divergenceAlertAt: null,
  agedPinAlertAt: null,
  ...overrides,
})

describe('runRequote', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    findMany.mockResolvedValue([] as never) // base default — the #1185 sweep query in tests that don't queue it
    update.mockResolvedValue({} as never)
    updateMany.mockResolvedValue({ count: 0 } as never)
    saveClock.mockResolvedValue(undefined)
    classify.mockResolvedValue(null)
    getPin.mockResolvedValue(null)
    getPool.mockResolvedValue(null)
    assertsSettlement.mockResolvedValue(null)
  })

  it('no-ops the glide machinery on an empty archetype allowlist — only the sweeps run', async () => {
    const summary = await runRequote({ archetypes: [], now: NOW })
    expect(summary.examined).toBe(0)
    expect(findMany).toHaveBeenCalledTimes(4) // #1185 stuck-PENDING + #1490 settled-drift + #1498 unlatched-pin + #1854 heads-up, nothing else
    expect(classify).not.toHaveBeenCalled()
    expect(recompute).not.toHaveBeenCalled()
    expect(saveClock).not.toHaveBeenCalled()
  })

  it('glides the recomputed pool, never Prediction.confidence, and keeps the recompute out of retro shadows', async () => {
    findMany.mockResolvedValueOnce([]) // self-heal pass
    findMany.mockResolvedValueOnce([row({ confidence: 999 })] as never) // candidate pass — deliberately wrong if used
    mockPool({ externalProbability: 65, createdAt: new Date('2026-06-01T00:00:00.000Z'), evidenceAt: null , ciLow: 50, ciHigh: 80, settled: false })

    await runRequote({ archetypes: ['diffuse'], now: NOW })

    expect(recompute).toHaveBeenCalledWith(
      'pred-1', 'ARRIVAL', expect.any(Date), expect.any(Date), 'DIFFUSE', 'X will happen by end of June',
      { shadowContext: false },
    )
    // The write must be derived from the pool (65), not from confidence=999.
    const call = saveClock.mock.calls[0]?.[0]
    expect(call?.probability).not.toBe(999)
  })

  it('glides the band from the pool CI, never from the stored row band (daatan#1489)', async () => {
    findMany.mockResolvedValueOnce([]) // self-heal pass
    // The row carries the collapsed band the old code would have re-glided (and compounded).
    findMany.mockResolvedValueOnce([row({ confidence: 53, aiCiLow: 0, aiCiHigh: 0 })] as never)
    mockPool({
      externalProbability: 53,
      createdAt: new Date('2026-04-01T00:00:00.000Z'),
      evidenceAt: null,
      settled: false,
      ciLow: 12,
      ciHigh: 93,
    })

    await runRequote({ archetypes: ['diffuse'], now: NOW })

    const call = saveClock.mock.calls[0]?.[0]
    expect(call).toBeDefined()
    expect(call!.aiCiHigh).toBeGreaterThan(0) // the row's [0, 0] must not survive
    expect(call!.aiCiLow!).toBeLessThanOrEqual(call!.probability)
    expect(call!.aiCiHigh!).toBeGreaterThanOrEqual(call!.probability)
  })

  it('rewrites a corrupted band even when the point has not moved (daatan#1489 self-heal)', async () => {
    findMany.mockResolvedValueOnce([]) // self-heal pass
    // Point stable (so the material-change gate would normally skip) but sitting
    // outside its own stored band — the exact pre-fix prod state.
    findMany.mockResolvedValueOnce([row({ confidence: 65, aiCiLow: 10, aiCiHigh: 20 })] as never)
    mockPool({
      externalProbability: 65,
      createdAt: new Date(NOW.getTime() - 1000),
      evidenceAt: null,
      settled: false,
      ciLow: 50,
      ciHigh: 80,
    })

    const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

    expect(summary.unchanged).toBe(0)
    const call = saveClock.mock.calls[0]?.[0]
    expect(call).toBeDefined()
    expect(call!.aiCiLow!).toBeLessThanOrEqual(call!.probability)
    expect(call!.aiCiHigh!).toBeGreaterThanOrEqual(call!.probability)
  })

  it('skips a candidate with no pool, without writing', async () => {
    findMany.mockResolvedValueOnce([])
    findMany.mockResolvedValueOnce([row()] as never)
    mockPool(null)

    const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

    expect(summary.skippedNoPool).toBe(1)
    expect(saveClock).not.toHaveBeenCalled()
  })

  it('skips a write when the move is below MATERIAL_CHANGE_PTS', async () => {
    findMany.mockResolvedValueOnce([])
    // t_last very close to `now` so c stays close to 1 → p stays ~= 65.
    findMany.mockResolvedValueOnce([row({ confidence: 65 })] as never)
    mockPool({ externalProbability: 65, createdAt: new Date(NOW.getTime() - 1000), evidenceAt: null , ciLow: 50, ciHigh: 80, settled: false })

    const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

    expect(summary.unchanged).toBe(1)
    expect(saveClock).not.toHaveBeenCalled()
  })

  // daatan#1265 — publish-time precedence (system-model §6.2) puts the impossibility pin
  // ABOVE abstention: it is priced from question metadata alone and needs no articles, so
  // "we have no evidence" must not withhold "this can no longer happen".
  it('writes the impossibility pin onto an ABSTAINED forecast, whose null confidence used to zero the delta', async () => {
    findMany.mockResolvedValueOnce([])
    // Abstained row (confidence null) whose deadline has already passed → cause 'pin'.
    findMany.mockResolvedValueOnce([row({
      confidence: null,
      claimDeadline: new Date('2026-05-01T00:00:00.000Z'),
      resolveByDatetime: new Date('2026-05-01T00:00:00.000Z'),
    })] as never)
    mockPool({ externalProbability: 65, createdAt: new Date('2026-04-01T00:00:00.000Z'), evidenceAt: null , ciLow: 50, ciHigh: 80, settled: false })

    const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

    // Before the fix: prevConfidence fell back to result.p, delta was exactly 0, and the
    // row was counted `unchanged` with no write at all.
    expect(summary.unchanged).toBe(0)
    expect(saveClock).toHaveBeenCalledTimes(1)
    // An ARRIVAL claim past its deadline pins to the floor — it can no longer happen.
    expect(saveClock.mock.calls[0][0].probability).toBe(3)
  })

  it('still counts an immaterial GLIDE on a null-confidence row as unchanged — the pin carve-out is not a blanket bypass', async () => {
    findMany.mockResolvedValueOnce([])
    // Deadline still in the future → cause 'glide', not a pin.
    findMany.mockResolvedValueOnce([row({ confidence: null })] as never)
    mockPool({ externalProbability: 65, createdAt: new Date(NOW.getTime() - 1000), evidenceAt: null , ciLow: 50, ciHigh: 80, settled: false })

    const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

    expect(summary.unchanged).toBe(1)
    expect(saveClock).not.toHaveBeenCalled()
  })

  it('writes a clock snapshot via saveClockSnapshot for a material move, and NEVER calls notifyHighConfidence even when the value crosses 80', async () => {
    findMany.mockResolvedValueOnce([])
    findMany.mockResolvedValueOnce([row({ confidence: 30, claimDirection: 'SURVIVAL' })] as never)
    // Survival glides UP — anchored far in the past so c is near 0, pushing well past 80.
    mockPool({ externalProbability: 30, createdAt: new Date('2026-01-01T00:00:00.000Z'), evidenceAt: null , ciLow: 15, ciHigh: 45, settled: false })

    await runRequote({ archetypes: ['diffuse'], now: NOW })

    expect(saveClock).toHaveBeenCalledTimes(1)
    const call = saveClock.mock.calls[0][0]
    expect(call.predictionId).toBe('pred-1')
    expect(call.probability).toBeGreaterThan(80)
    expect(highConfidenceAlert).not.toHaveBeenCalled()
  })

  it('fires the literal-deadline-passed alert once, then dedupes on the second run', async () => {
    const deadline = new Date('2026-05-01T00:00:00.000Z') // already passed relative to NOW
    findMany.mockResolvedValue([]) // self-heal, both runs
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row({ claimDeadline: deadline })] as never)
    mockPool({ externalProbability: 65, createdAt: new Date('2026-04-01T00:00:00.000Z'), evidenceAt: null , ciLow: 50, ciHigh: 80, settled: false })

    const first = await runRequote({ archetypes: ['diffuse'], now: NOW })
    expect(first.deadlineAlerts).toBe(1)
    expect(deadlineAlert).toHaveBeenCalledTimes(1)

    // Second run: the row now reports the stamped alert timestamp.
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
      row({ claimDeadline: deadline, deadlinePassedAlertAt: NOW }),
    ] as never)
    const second = await runRequote({ archetypes: ['diffuse'], now: new Date(NOW.getTime() + 3600_000) })
    expect(second.deadlineAlerts).toBe(0)
    expect(deadlineAlert).toHaveBeenCalledTimes(1) // still just once total
  })

  it('fires a provisional-impossibility alert distinct from the deadline-passed alert', async () => {
    // tau_lead pushes T_eff before now, but the literal deadline is still ahead.
    const deadline = new Date('2026-07-01T00:00:00.000Z')
    findMany.mockResolvedValueOnce([])
    findMany.mockResolvedValueOnce([
      row({ claimDeadline: deadline, resolveByDatetime: deadline, tauLeadDays: 45 }),
    ] as never)
    mockPool({ externalProbability: 65, createdAt: new Date('2026-01-01T00:00:00.000Z'), evidenceAt: null , ciLow: 50, ciHigh: 80, settled: false })

    const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

    expect(summary.provisionalAlerts).toBe(1)
    expect(provisionalAlert).toHaveBeenCalledTimes(1)
    expect(deadlineAlert).not.toHaveBeenCalled() // literal deadline hasn't passed
  })

  it('fires a divergence alert when claimDeadline and resolveByDatetime disagree', async () => {
    findMany.mockResolvedValueOnce([])
    findMany.mockResolvedValueOnce([
      row({
        claimDeadline: new Date('2026-06-30T00:00:00.000Z'),
        resolveByDatetime: new Date('2026-07-15T00:00:00.000Z'),
      }),
    ] as never)
    mockPool({ externalProbability: 65, createdAt: new Date('2026-05-01T00:00:00.000Z'), evidenceAt: null , ciLow: 50, ciHigh: 80, settled: false })

    const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

    expect(summary.divergenceAlerts).toBe(1)
    expect(divergenceAlert).toHaveBeenCalledTimes(1)
  })

  it('lists a forecast whose pin is blocked by a settlement conflict in the daily summary (retro#1223)', async () => {
    findMany.mockResolvedValueOnce([]) // self-heal pass
    findMany.mockResolvedValueOnce([row()] as never)
    // Same number as published, so nothing moves: the conflict alone must arm the summary.
    recompute.mockResolvedValue(poolResult({ p: 65, ageDays: 0, ciLow: 55, ciHigh: 75, suppression: 'settlement_conflict' }))

    const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

    expect(summary.settlementConflicts).toEqual([{ id: 'pred-1', slug: 'pred-1-slug', claimText: 'X will happen by end of June' }])
    expect(summaryAlert).toHaveBeenCalledTimes(1)
    expect(summaryAlert).toHaveBeenCalledWith(
      expect.objectContaining({ settlementConflicts: [{ id: 'pred-1', slug: 'pred-1-slug', claimText: 'X will happen by end of June' }] }),
    )
  })

  it('does not list a pin suppressed for another reason', async () => {
    findMany.mockResolvedValueOnce([]) // self-heal pass
    findMany.mockResolvedValueOnce([row()] as never)
    recompute.mockResolvedValue(poolResult({ p: 65, ageDays: 0, ciLow: 55, ciHigh: 75, suppression: 'settlement_event_dates_disagree' }))

    const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

    expect(summary.examined).toBe(1)
    expect(summary.settlementConflicts).toEqual([])
  })

  describe('settled votes too old or too weak to pin (daatan#2596)', () => {
    const LISTED = new Date('2026-05-20T06:00:00.000Z')
    const before = new Date('2026-05-10T00:00:00.000Z')
    const after = new Date('2026-05-25T00:00:00.000Z')
    const run = async (agedPinAlertAt: Date | null, votes: { settled: boolean | null; addedAt: Date }[], dryRun = false) => {
      if (!dryRun) findMany.mockResolvedValueOnce([]) // self-heal pass
      findMany.mockResolvedValueOnce([row({ agedPinAlertAt })] as never)
      // Same number as published, so nothing moves: the list alone must arm the summary.
      recompute.mockResolvedValue(
        poolResult({ p: 65, ageDays: 0, ciLow: 55, ciHigh: 75, suppression: 'settlement_quality_floor', usableArticles: votes }),
      )
      return runRequote({ archetypes: ['diffuse'], now: NOW, dryRun })
    }
    const listed = [{ id: 'pred-1', slug: 'pred-1-slug', claimText: 'X will happen by end of June' }]
    const stamp = { where: { id: { in: ['pred-1'] } }, data: { agedPinAlertAt: NOW } }

    it('lists the forecast in the summary and remembers it', async () => {
      expect((await run(null, [{ settled: true, addedAt: before }])).agedPins).toEqual(listed)
      expect(summaryAlert).toHaveBeenCalledWith(expect.objectContaining({ agedPins: listed }))
      expect(updateMany).toHaveBeenCalledWith(stamp)
    })

    it('stays quiet on the same votes, and on a new article that settles nothing', async () => {
      const summary = await run(LISTED, [{ settled: true, addedAt: before }, { settled: null, addedAt: after }])
      expect(summary.agedPins).toEqual([])
      expect(summaryAlert).not.toHaveBeenCalled()
      expect(updateMany).not.toHaveBeenCalledWith(stamp)
    })

    it('lists it again when a settled vote was added since', async () => {
      expect((await run(LISTED, [{ settled: true, addedAt: before }, { settled: true, addedAt: after }])).agedPins).toEqual(listed)
      expect(updateMany).toHaveBeenCalledWith(stamp)
    })

    it('a dry run reports it and remembers nothing', async () => {
      expect((await run(null, [{ settled: true, addedAt: before }], true)).agedPins).toEqual(listed)
      expect(summaryAlert).not.toHaveBeenCalled()
      expect(updateMany).not.toHaveBeenCalled()
    })
  })

  it('dryRun computes but writes nothing and sends no alerts', async () => {
    const deadline = new Date('2026-05-01T00:00:00.000Z')
    findMany.mockResolvedValueOnce([row({ claimDeadline: deadline })] as never)
    mockPool({ externalProbability: 30, createdAt: new Date('2026-01-01T00:00:00.000Z'), evidenceAt: null , ciLow: 15, ciHigh: 45, settled: false })

    const summary = await runRequote({ archetypes: ['diffuse'], now: NOW, dryRun: true })

    expect(summary.examined).toBe(1)
    expect(saveClock).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(classify).not.toHaveBeenCalled()
    expect(deadlineAlert).not.toHaveBeenCalled()
    expect(summaryAlert).not.toHaveBeenCalled()
  })

  it('self-heals unclassified ACTIVE forecasts, bounded per run', async () => {
    const unclassified = Array.from({ length: 8 }, (_, i) => ({
      id: `unc-${i}`,
      claimText: 'X',
      resolveByDatetime: new Date('2027-01-01'),
      outcomeType: 'BINARY',
    }))
    findMany.mockResolvedValueOnce(unclassified as never) // self-heal candidates
    findMany.mockResolvedValueOnce([]) // requote candidates
    classify.mockResolvedValue(null)

    await runRequote({ archetypes: ['diffuse'], now: NOW })

    // findMany itself is called with take: <= 5 for the self-heal query —
    // verify the bound was requested rather than classifying all 8.
    const selfHealCall = findMany.mock.calls[0][0] as { take?: number }
    expect(selfHealCall.take).toBeLessThanOrEqual(5)
  })

  it('does not self-heal in dryRun mode', async () => {
    findMany.mockResolvedValueOnce([])
    await runRequote({ archetypes: ['diffuse'], now: NOW, dryRun: true })
    expect(classify).not.toHaveBeenCalled()
  })

  it('sends a fleet summary digest only when something moved, and never in dryRun', async () => {
    findMany.mockResolvedValueOnce([])
    findMany.mockResolvedValueOnce([row({ confidence: 30, claimDirection: 'SURVIVAL' })] as never)
    mockPool({ externalProbability: 30, createdAt: new Date('2026-01-01T00:00:00.000Z'), evidenceAt: null , ciLow: 15, ciHigh: 45, settled: false })

    await runRequote({ archetypes: ['diffuse'], now: NOW })
    expect(summaryAlert).toHaveBeenCalledTimes(1)
  })

  // daatan#2525: the tick publishes the pool glided by its own evidence age, and when it
  // cannot get that, the published number stands.
  describe('pool recompute outcomes (daatan#2525)', () => {
    const candidates = (r = row()) => {
      findMany.mockResolvedValueOnce([]) // self-heal pass
      findMany.mockResolvedValueOnce([r] as never) // candidate pass
    }

    it('publishes pool glided by c = left / (left + age), and records how in meta', async () => {
      // 30 days left (to 2026-07-01T06:00Z), evidence 10 days old: c = 30 / 40 = 0.75.
      const deadline = new Date('2026-07-01T06:00:00.000Z')
      candidates(row({ confidence: 50, claimDeadline: deadline, resolveByDatetime: deadline }))
      recompute.mockResolvedValue(poolResult({ p: 50, ageDays: 10, ciLow: 30, ciHigh: 70 }))

      const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

      // ARRIVAL: 1 - (1 - 0.5)^0.75 = 0.405.
      const call = saveClock.mock.calls[0][0]
      expect(call.probability).toBe(41)
      expect(call.meta).toMatchObject({ glide: { engineVersion: 'glide-v2', cause: 'glide', pool: 50, evidenceAgeDays: 10, c: 0.75 } })
      expect(call.aiCiLow!).toBeLessThanOrEqual(41)
      expect(call.aiCiHigh!).toBeGreaterThanOrEqual(41)
      expect(summary.glided).toBe(1)
    })

    it('leaves the number standing when the recompute call fails', async () => {
      candidates()
      recompute.mockResolvedValue({ kind: 'unavailable' })

      const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

      expect(summary.skippedPoolUnavailable).toBe(1)
      expect(saveClock).not.toHaveBeenCalled()
    })

    it('leaves the number standing when the pool has no dated row', async () => {
      candidates()
      recompute.mockResolvedValue(poolResult({ p: 20, ageDays: null }))

      const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

      expect(summary.skippedNoEvidenceAge).toBe(1)
      expect(saveClock).not.toHaveBeenCalled()
    })

    it('leaves the number standing when the pool abstains', async () => {
      candidates()
      recompute.mockResolvedValue(poolResult({ p: 50, ageDays: 3, insufficientData: true }))

      const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

      expect(summary.skippedNoPool).toBe(1)
      expect(saveClock).not.toHaveBeenCalled()
    })

    it('does not pin a passed horizon when the evidence is newer than it', async () => {
      const past = new Date('2026-05-01T00:00:00.000Z') // 31 days before NOW
      candidates(row({ claimDeadline: past, resolveByDatetime: past, deadlinePassedAlertAt: NOW }))
      recompute.mockResolvedValue(poolResult({ p: 50, ageDays: 5 }))

      const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

      expect(summary.skippedPastHorizon).toBe(1)
      expect(saveClock).not.toHaveBeenCalled()
    })

    it('stops calling the Oracul after three failures in a row and defers the rest', async () => {
      findMany.mockResolvedValueOnce([]) // self-heal pass
      findMany.mockResolvedValueOnce(Array.from({ length: 12 }, (_, i) => row({ id: `pred-${i}` })) as never)
      recompute.mockResolvedValue({ kind: 'unavailable' })

      const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

      expect(summary.skippedPoolUnavailable + summary.deferred).toBe(12)
      expect(summary.deferred).toBeGreaterThanOrEqual(7) // at most 3 in a row plus the calls already in flight
      expect(saveClock).not.toHaveBeenCalled()
      expect(summaryAlert).toHaveBeenCalledWith(
        expect.objectContaining({ poolUnavailable: summary.skippedPoolUnavailable, deferred: summary.deferred }),
      )
    })

    it('a dry run lists what each candidate would publish', async () => {
      const deadline = new Date('2026-07-01T06:00:00.000Z')
      findMany.mockResolvedValueOnce([row({ confidence: 50, claimDeadline: deadline, resolveByDatetime: deadline })] as never)
      recompute.mockResolvedValue(poolResult({ p: 50, ageDays: 10 }))

      const summary = await runRequote({ archetypes: ['diffuse'], now: NOW, dryRun: true })

      expect(summary.preview).toEqual([{ id: 'pred-1', slug: 'pred-1-slug', from: 50, to: 41, pool: 50, c: 0.75 }])
      expect(saveClock).not.toHaveBeenCalled()
    })
  })

  describe('stuck-PENDING sweep (#1185)', () => {
    const stuck = (overrides: Partial<Record<string, unknown>> = {}) => ({
      id: 'pred-stuck',
      slug: 'stuck-slug',
      claimText: 'Y will happen by May 29',
      claimDeadline: new Date('2026-05-29T00:00:00.000Z'),
      ...overrides,
    })

    it('alerts on the clean channel and stamps deadlinePassedAlertAt', async () => {
      findMany.mockResolvedValueOnce([stuck()] as never)

      const summary = await runRequote({ archetypes: [], now: NOW })

      expect(pendingAlert).toHaveBeenCalledWith(
        { id: 'pred-stuck', claimText: 'Y will happen by May 29', slug: 'stuck-slug' },
        new Date('2026-05-29T00:00:00.000Z'),
      )
      expect(update).toHaveBeenCalledWith({
        where: { id: 'pred-stuck' },
        data: { deadlinePassedAlertAt: NOW },
      })
      expect(summary.pendingDeadlineAlerts).toBe(1)
    })

    it('queries only never-alerted PENDING preds past the 12h grace window', async () => {
      await runRequote({ archetypes: [], now: NOW })

      const where = (findMany.mock.calls[0][0] as { where: Record<string, unknown> }).where
      expect(where).toMatchObject({
        status: 'PENDING',
        resolvedAt: null,
        deadlinePassedAlertAt: null,
        claimDeadline: { lt: new Date(NOW.getTime() - 12 * 3600_000) },
      })
    })

    it('is skipped entirely in dryRun', async () => {
      await runRequote({ archetypes: [], now: NOW, dryRun: true })
      expect(findMany).not.toHaveBeenCalled()
      expect(pendingAlert).not.toHaveBeenCalled()
    })

    it('a failed stamp counts as an error without aborting the rest of the sweep', async () => {
      findMany.mockResolvedValueOnce([stuck(), stuck({ id: 'pred-stuck-2' })] as never)
      update.mockRejectedValueOnce(new Error('db down'))

      const summary = await runRequote({ archetypes: [], now: NOW })

      expect(pendingAlert).toHaveBeenCalledTimes(2)
      expect(summary.pendingDeadlineAlerts).toBe(1)
      expect(summary.errors).toBe(1)
    })

    it('runs after a normal glide pass too, not only on an empty allowlist', async () => {
      findMany.mockResolvedValueOnce([]) // self-heal
      findMany.mockResolvedValueOnce([]) // glide candidates
      findMany.mockResolvedValueOnce([stuck()] as never) // sweep

      const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

      expect(pendingAlert).toHaveBeenCalledTimes(1)
      expect(summary.pendingDeadlineAlerts).toBe(1)
    })
  })
  describe('approaching-deadline heads-up (#1854)', () => {
    const published = new Date('2026-05-01T00:00:00.000Z')
    const deadline = new Date('2026-06-11T00:00:00.000Z') // 41 days; 90% point = 2026-06-06T21:36Z
    const candidate = (overrides: Partial<Record<string, unknown>> = {}) => ({
      id: 'pred-hu',
      slug: 'hu-slug',
      claimText: 'Z will happen by June 11',
      confidence: 58,
      publishedAt: published,
      claimDeadline: deadline,
      deadlineHeadsUpAlertAt: null,
      ...overrides,
    })
    const serve = (rows: unknown[]) =>
      findMany.mockImplementation((async (args: { where: Record<string, unknown> }) =>
        'deadlineHeadsUpAlertAt' in ((args as { select?: Record<string, unknown> }).select ?? {}) ? rows : []) as never)

    it('headsUpThreshold is 90% of the way, and null under 3 days', () => {
      expect(headsUpThreshold(published, deadline)?.toISOString()).toBe('2026-06-06T21:36:00.000Z')
      expect(headsUpThreshold(published, new Date('2026-05-03T00:00:00.000Z'))).toBeNull()
    })

    it('fires once past the 90% point and stamps deadlineHeadsUpAlertAt', async () => {
      serve([candidate()])
      const now = new Date('2026-06-08T00:00:00.000Z')
      const summary = await runRequote({ archetypes: [], now })
      expect(headsUpAlert).toHaveBeenCalledWith(
        { id: 'pred-hu', claimText: 'Z will happen by June 11', slug: 'hu-slug' },
        58,
        deadline,
        now,
      )
      expect(update).toHaveBeenCalledWith({ where: { id: 'pred-hu' }, data: { deadlineHeadsUpAlertAt: now } })
      expect(summary.headsUpAlerts).toBe(1)
    })

    it('does not fire before the 90% point', async () => {
      serve([candidate()])
      await runRequote({ archetypes: [], now: new Date('2026-06-05T00:00:00.000Z') })
      expect(headsUpAlert).not.toHaveBeenCalled()
    })

    it('does not re-fire once stamped after the 90% point', async () => {
      serve([candidate({ deadlineHeadsUpAlertAt: new Date('2026-06-07T12:00:00.000Z') })])
      await runRequote({ archetypes: [], now: new Date('2026-06-09T00:00:00.000Z') })
      expect(headsUpAlert).not.toHaveBeenCalled()
    })

    it('re-arms when the deadline moved later so the stamp predates the new 90% point', async () => {
      serve([candidate({
        claimDeadline: new Date('2026-07-31T00:00:00.000Z'), // 91 days; 90% point = 2026-07-21T21:36Z
        deadlineHeadsUpAlertAt: new Date('2026-06-07T12:00:00.000Z'),
      })])
      await runRequote({ archetypes: [], now: new Date('2026-07-25T00:00:00.000Z') })
      expect(headsUpAlert).toHaveBeenCalledTimes(1)
    })

    it('skips intervals shorter than 3 days', async () => {
      serve([candidate({ claimDeadline: new Date('2026-05-03T00:00:00.000Z') })])
      await runRequote({ archetypes: [], now: new Date('2026-05-02T20:00:00.000Z') })
      expect(headsUpAlert).not.toHaveBeenCalled()
    })

    it('selects only ACTIVE, unresolved, unlatched, not-awaiting forecasts before their deadline', async () => {
      const now = new Date('2026-06-08T00:00:00.000Z')
      await runRequote({ archetypes: [], now })
      const calls = findMany.mock.calls.map((c) => c[0] as { where: Record<string, unknown> })
      const q = calls.find((c) => 'awaitingAiResolution' in c.where)
      expect(q?.where).toMatchObject({
        status: 'ACTIVE',
        resolvedAt: null,
        settled: false,
        awaitingAiResolution: false,
        claimDeadline: { gt: now },
      })
    })

    it('is skipped entirely in dryRun', async () => {
      serve([candidate()])
      await runRequote({ archetypes: [], now: new Date('2026-06-08T00:00:00.000Z'), dryRun: true })
      expect(headsUpAlert).not.toHaveBeenCalled()
    })
  })

  // daatan#1498: `CANDIDATE_WHERE { settled: false }` is supposed to keep the clock off a
  // settled forecast, but that only holds while a settlement-asserting write actually
  // latches Prediction.settled. In prod, 771 snapshots across 19 ACTIVE forecasts assert
  // settlement with the latch unset — those fall into the candidate set and the glide then
  // anchors on the pin and decays it. The guard re-applies the same rule to the anchor.
  describe('pool asserts settlement while the latch is false', () => {
    const settledAnchor = (overrides: Record<string, unknown> = {}) => ({
      externalProbability: 97,
      createdAt: new Date('2026-05-15T22:24:00.000Z'),
      evidenceAt: null,
      ciLow: 91,
      ciHigh: 99,
      settled: true,
      ...overrides,
    })

    it('declines to glide it, and counts the violation', async () => {
      findMany.mockResolvedValueOnce([]) // self-heal pass
      findMany.mockResolvedValueOnce([row()] as never) // candidate pass
      mockPool(settledAnchor())

      const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

      expect(saveClock).not.toHaveBeenCalled()
      expect(summary.skippedUnlatchedPin).toBe(1)
      expect(summary.glided).toBe(0)
      expect(summary.unchanged).toBe(0)
    })

    it('still fires the literal-deadline alert — only the glide is withheld', async () => {
      const past = new Date('2026-05-01T00:00:00.000Z')
      findMany.mockResolvedValueOnce([])
      findMany.mockResolvedValueOnce([row({ claimDeadline: past, resolveByDatetime: past })] as never)
      mockPool(settledAnchor())

      const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

      expect(deadlineAlert).toHaveBeenCalledTimes(1)
      expect(summary.deadlineAlerts).toBe(1)
      expect(summary.skippedUnlatchedPin).toBe(1)
      expect(saveClock).not.toHaveBeenCalled()
    })

    it('reports the run even though nothing moved — silence is how this went unnoticed', async () => {
      findMany.mockResolvedValueOnce([])
      findMany.mockResolvedValueOnce([row()] as never)
      mockPool(settledAnchor())

      await runRequote({ archetypes: ['diffuse'], now: NOW })

      expect(summaryAlert).toHaveBeenCalledTimes(1)
      expect(summaryAlert).toHaveBeenCalledWith(expect.objectContaining({ glided: 0, unlatchedPins: 1 }))
    })

    it('leaves an ordinary pool alone — the guard keys on the assertion, not on being a candidate', async () => {
      findMany.mockResolvedValueOnce([])
      findMany.mockResolvedValueOnce([row()] as never)
      mockPool(settledAnchor({ externalProbability: 65, settled: false }))

      const summary = await runRequote({ archetypes: ['diffuse'], now: NOW })

      expect(summary.skippedUnlatchedPin).toBe(0)
      expect(saveClock).toHaveBeenCalledTimes(1)
      expect(summary.glided).toBe(1)
    })
  })
  // daatan#1490. Driven through the empty-allowlist path: the glide is irrelevant here
  // and that path runs exactly two findMany queries — the #1185 stuck-PENDING sweep,
  // then this one — so the second mock is unambiguously the settled-drift population.
  describe('latched forecasts that fell out of Awaiting Resolution', () => {
    it('puts every undismissed ACTIVE latch back in the queue in one conditional update', async () => {
      updateMany.mockResolvedValue({ count: 2 } as never)
      const summary = await runRequote({ archetypes: [], now: NOW })
      expect(updateMany).toHaveBeenCalledWith({
        where: { status: 'ACTIVE', settled: true, awaitingAiResolution: false, awaitingDismissedAt: null },
        data: { awaitingAiResolution: true },
      })
      expect(summary.latchedRequeued).toBe(2)
      expect(summary.errors).toBe(0)
    })

    it('counts a failed requote as an error without taking the run down', async () => {
      updateMany.mockRejectedValue(new Error('db down'))
      const summary = await runRequote({ archetypes: [], now: NOW })
      expect(summary.latchedRequeued).toBe(0)
      expect(summary.errors).toBe(1)
    })

    it('does not run on a dry run', async () => {
      findMany.mockResolvedValueOnce([])
      await runRequote({ archetypes: ['DIFFUSE'], now: NOW, dryRun: true })
      expect(updateMany).not.toHaveBeenCalled()
    })
  })

  describe('the evidence pool drifting off a held pin (#1490, #2558)', () => {
    const latched = (overrides: Record<string, unknown> = {}) => ({
      id: 'pred-settled-1',
      slug: 'settled-slug',
      claimText: 'The treaty has been signed',
      confidence: 97,
      settledDriftAlertAt: null,
      ...overrides,
    })

    const runSweep = async (rows: unknown[]) => {
      findMany.mockResolvedValueOnce([]) // #1185 stuck-PENDING sweep
      findMany.mockResolvedValueOnce(rows as never) // settled-drift sweep
      // The number is held at the pin, so the sweep reads what the pool says under it.
      getPool.mockImplementation(async (id: string) => (rows as { id: string; pool?: number }[]).find((r) => r.id === id)?.pool ?? 65)
      return runRequote({ archetypes: [], now: NOW })
    }

    it('queues it for re-verification and pages once', async () => {
      getPin.mockResolvedValue(97)

      const summary = await runSweep([latched()])

      expect(update).toHaveBeenCalledWith({
        where: { id: 'pred-settled-1' },
        data: { awaitingAiResolution: true, settledDriftAlertAt: NOW },
      })
      expect(settledDriftAlert).toHaveBeenCalledTimes(1)
      expect(settledDriftAlert).toHaveBeenCalledWith(expect.objectContaining({ id: 'pred-settled-1' }), 97, 65)
      expect(summary.settledDriftAlerts).toBe(1)
    })

    it('leaves a drift under the threshold alone — 97 next to 92 still tells one story', async () => {
      getPin.mockResolvedValue(97)

      const summary = await runSweep([latched({ pool: 92 })])

      expect(update).not.toHaveBeenCalled()
      expect(settledDriftAlert).not.toHaveBeenCalled()
      expect(summary.settledDriftAlerts).toBe(0)
    })

    it('does not re-page while the same gap is still open', async () => {
      getPin.mockResolvedValue(97)

      const summary = await runSweep([latched({ settledDriftAlertAt: new Date('2026-05-30T00:00:00.000Z') })])

      expect(settledDriftAlert).not.toHaveBeenCalled()
      expect(update).not.toHaveBeenCalled()
      expect(summary.settledDriftAlerts).toBe(0)
    })

    it('re-arms once the gap closes, so a later re-crossing pages again', async () => {
      getPin.mockResolvedValue(97)

      await runSweep([latched({ pool: 95, settledDriftAlertAt: new Date('2026-05-30T00:00:00.000Z') })])

      expect(update).toHaveBeenCalledWith({
        where: { id: 'pred-settled-1' },
        data: { settledDriftAlertAt: null },
      })
      expect(settledDriftAlert).not.toHaveBeenCalled()
    })

    it('skips a forecast whose pin was never recorded in a snapshot', async () => {
      getPin.mockResolvedValue(null)

      const summary = await runSweep([latched({ pool: 20 })])

      expect(update).not.toHaveBeenCalled()
      expect(settledDriftAlert).not.toHaveBeenCalled()
      expect(summary.settledDriftAlerts).toBe(0)
    })

    it('counts a failed write as an error instead of aborting the sweep', async () => {
      getPin.mockResolvedValue(97)
      update.mockRejectedValueOnce(new Error('db down'))

      const summary = await runSweep([latched(), latched({ id: 'pred-settled-2' })])

      expect(summary.errors).toBe(1)
      expect(summary.settledDriftAlerts).toBe(1)
    })
  })

  describe('settlement asserted while the latch is unset (#1498)', () => {
    const unlatched = (overrides: Record<string, unknown> = {}) => ({
      id: 'pred-unlatched-1',
      slug: 'unlatched-slug',
      claimText: 'The two sides will sign a formal agreement',
      unlatchedPinAlertAt: null,
      ...overrides,
    })

    const ASSERTED_AT = new Date('2026-05-31T22:24:00.000Z')

    const runSweep = async (rows: unknown[]) => {
      findMany.mockResolvedValueOnce([]) // #1185 stuck-PENDING sweep
      findMany.mockResolvedValueOnce([]) // #1490 settled-drift sweep
      findMany.mockResolvedValueOnce(rows as never) // #1498 unlatched-pin sweep
      return runRequote({ archetypes: [], now: NOW })
    }

    it('flags it back into Awaiting Resolution and pages once', async () => {
      assertsSettlement.mockResolvedValue({ assertedAt: ASSERTED_AT, probability: 97 })

      const summary = await runSweep([unlatched()])

      expect(update).toHaveBeenCalledWith({
        where: { id: 'pred-unlatched-1' },
        data: { awaitingAiResolution: true, unlatchedPinAlertAt: NOW },
      })
      expect(unlatchedPinAlert).toHaveBeenCalledTimes(1)
      expect(unlatchedPinAlert).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'pred-unlatched-1' }),
        97,
        ASSERTED_AT,
      )
      expect(summary.unlatchedPinAlerts).toBe(1)
    })

    it('never sets the latch itself — the assertion is usually the false positive', async () => {
      assertsSettlement.mockResolvedValue({ assertedAt: ASSERTED_AT, probability: 97 })

      await runSweep([unlatched()])

      const data = (update.mock.calls[0][0] as { data: Record<string, unknown> }).data
      expect(data).not.toHaveProperty('settled')
      expect(data).not.toHaveProperty('settledAt')
    })

    it('ignores a forecast whose latest evidence has moved on', async () => {
      // An older snapshot asserted settlement — that is what the findMany `some` filter
      // matches — but the newest one does not, so the pin is no longer what we publish.
      assertsSettlement.mockResolvedValue(null)

      const summary = await runSweep([unlatched()])

      expect(update).not.toHaveBeenCalled()
      expect(unlatchedPinAlert).not.toHaveBeenCalled()
      expect(summary.unlatchedPinAlerts).toBe(0)
    })

    it('does not re-page while the same assertion is still standing', async () => {
      assertsSettlement.mockResolvedValue({ assertedAt: ASSERTED_AT, probability: 97 })

      const summary = await runSweep([
        unlatched({ unlatchedPinAlertAt: new Date('2026-05-30T00:00:00.000Z') }),
      ])

      expect(unlatchedPinAlert).not.toHaveBeenCalled()
      expect(update).not.toHaveBeenCalled()
      expect(summary.unlatchedPinAlerts).toBe(0)
    })

    it('re-arms once the evidence stops asserting settlement, so a recurrence pages again', async () => {
      assertsSettlement.mockResolvedValue(null)

      await runSweep([unlatched({ unlatchedPinAlertAt: new Date('2026-05-30T00:00:00.000Z') })])

      expect(update).toHaveBeenCalledWith({
        where: { id: 'pred-unlatched-1' },
        data: { unlatchedPinAlertAt: null },
      })
      expect(unlatchedPinAlert).not.toHaveBeenCalled()
    })

    it('pages without a number when the asserting snapshot carries no probability', async () => {
      assertsSettlement.mockResolvedValue({ assertedAt: ASSERTED_AT, probability: null })

      const summary = await runSweep([unlatched()])

      expect(unlatchedPinAlert).toHaveBeenCalledWith(expect.anything(), null, ASSERTED_AT)
      expect(summary.unlatchedPinAlerts).toBe(1)
    })

    it('counts a failed write as an error instead of aborting the sweep', async () => {
      assertsSettlement.mockResolvedValue({ assertedAt: ASSERTED_AT, probability: 97 })
      update.mockRejectedValueOnce(new Error('db down'))

      const summary = await runSweep([unlatched(), unlatched({ id: 'pred-unlatched-2' })])

      expect(summary.errors).toBe(1)
      expect(summary.unlatchedPinAlerts).toBe(1)
    })

    it('survives the sweep query failing on an un-migrated database', async () => {
      findMany.mockResolvedValueOnce([]) // #1185 stuck-PENDING sweep
      findMany.mockResolvedValueOnce([]) // #1490 settled-drift sweep
      findMany.mockRejectedValueOnce(new Error('column "unlatched_pin_alert_at" does not exist'))

      const summary = await runRequote({ archetypes: [], now: NOW })

      expect(summary.errors).toBe(1)
      expect(summary.unlatchedPinAlerts).toBe(0)
      expect(unlatchedPinAlert).not.toHaveBeenCalled()
    })
  })
})
