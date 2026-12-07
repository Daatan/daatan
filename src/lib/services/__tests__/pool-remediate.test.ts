import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockRefresh, mockRepublish } = vi.hoisted(() => ({ mockRefresh: vi.fn(), mockRepublish: vi.fn() }))

vi.mock('@/lib/prisma', () => {
  const evidencePoolArticle = {
    findMany: vi.fn(),
    count: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
    update: vi.fn(),
  }
  return {
    prisma: {
      evidencePoolArticle,
      prediction: { findMany: vi.fn(), findUnique: vi.fn() },
      $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn({ evidencePoolArticle })),
    },
  }
})
vi.mock('@/lib/services/oracle-backfill', () => ({
  refreshOracleSnapshot: (...a: unknown[]) => mockRefresh(...a),
}))
vi.mock('@/lib/services/forecast-republish', () => ({
  republishForecasts: (...a: unknown[]) => mockRepublish(...a),
}))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))

import { prisma } from '@/lib/prisma'
import { hashArticleContent, TEXT_EDIT_GRACE_MS, USABLE_POOL_ROW_WHERE } from '@/lib/services/evidence-pool'
import {
  remediatePool,
  restoreUnfinishedHeads,
  remediableWhere,
  usablePoolWhere,
  amnestyWhere,
  AMNESTY_CUTOFF,
  TEXT_EDIT_TARGET,
  TEXT_EDIT_MAX_UNANSWERED_STREAK,
  isOraculVerdict,
  TEXT_EDIT_TIME_BUDGET_MS,
  REMEDIATE_MIN_ABS_STANCE,
  REMEDIATE_MIN_CERTAINTY,
} from '../pool-remediate'

const mockRows = vi.mocked(prisma.evidencePoolArticle.findMany)
const mockCount = vi.mocked(prisma.evidencePoolArticle.count)
const mockUpdateMany = vi.mocked(prisma.evidencePoolArticle.updateMany)
const mockDeleteMany = vi.mocked(prisma.evidencePoolArticle.deleteMany)
const mockUpdate = vi.mocked(prisma.evidencePoolArticle.update)
const mockPredictions = vi.mocked(prisma.prediction.findMany)
const mockPrediction = vi.mocked(prisma.prediction.findUnique)

const PRED = {
  id: 'p1',
  claimText: 'Will X happen?',
  claimDirection: null,
  claimDeadline: null,
  createdAt: null,
  claimArchetype: null,
  resolutionRules: null,
  confidence: 66,
}

function row(i: number, over: Record<string, unknown> = {}) {
  return {
    id: `r${i}`,
    url: `https://a.com/${i}`,
    title: `Headline ${i}`,
    snippet: `Body ${i}`,
    source: 'a.com',
    publishedDate: '2026-08-01',
    ...over,
  }
}

describe('remediatePool', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRefresh.mockResolvedValue({ status: 'ok', sources: 3 })
    mockPredictions.mockResolvedValue([PRED] as never)
    mockPrediction.mockResolvedValue({ confidence: 34 } as never)
    mockRows.mockResolvedValue([row(1)] as never)
    mockCount.mockResolvedValue(20)
    mockUpdateMany.mockResolvedValue({ count: 1 } as never)
    mockDeleteMany.mockResolvedValue({ count: 1 } as never)
    mockUpdate.mockResolvedValue({} as never)
  })

  it('nulls contentHash on the batch BEFORE re-extracting it', async () => {
    // The whole run's reversibility rests on this order. With the stored hash still in
    // place claimArticleForExtraction takes its same-content arm and re-claims the row
    // in place — overwriting the very reading being remediated, with no superseded
    // version left to restore. Null first and it supersedes-and-inserts instead.
    mockRows.mockResolvedValue([row(1), row(2)] as never)

    await remediatePool(['p1'], true)

    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ['r1', 'r2'] } },
      data: { contentHash: null },
    })
    expect(mockUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(mockRefresh.mock.invocationCallOrder[0])
  })

  it('writes nothing in dry-run, and dry-run is the default', async () => {
    const r = await remediatePool(['p1'], false)

    expect(mockUpdateMany).not.toHaveBeenCalled()
    expect(mockRefresh).not.toHaveBeenCalled()
    expect(r.mode).toBe('dry-run')
    expect(r.forecasts[0].targetRows).toBe(1)
    // Still reports what an apply WOULD touch, so the plan can be checked before writing.
    expect(r.forecasts[0].poolBefore).toBe(20)
    expect(r.forecasts[0].confidenceBefore).toBe(66)
    expect(r.forecasts[0].confidenceAfter).toBeNull()
  })

  it('batches at the Oracul article cap, nulling each batch separately', async () => {
    // Per batch, not all up front: an aborted run then leaves the rows it never reached
    // with their hashes intact, so the next organic push still de-duplicates on them.
    mockRows.mockResolvedValue(Array.from({ length: 16 }, (_, i) => row(i + 1)) as never)

    const r = await remediatePool(['p1'], true)

    expect(r.forecasts[0].batches).toBe(2)
    expect(mockRefresh).toHaveBeenCalledTimes(2)
    expect(mockUpdateMany).toHaveBeenCalledTimes(2)
    expect((mockUpdateMany.mock.calls[0][0] as { where: { id: { in: string[] } } }).where.id.in).toHaveLength(15)
    expect((mockUpdateMany.mock.calls[1][0] as { where: { id: { in: string[] } } }).where.id.in).toEqual(['r16'])
    expect(r.forecasts[0].ok).toBe(2)
  })

  it('re-drives rows under origin remediate, re-sending their stored snippet', async () => {
    await remediatePool(['p1'], true)

    expect(mockRefresh).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1' }),
      {
        articles: [
          { url: 'https://a.com/1', title: 'Headline 1', snippet: 'Body 1', source: 'a.com', publishedDate: '2026-08-01' },
        ],
        origin: 'remediate',
        reask: true,
      },
    )
  })

  it('counts an `unchanged` batch — the claim gate refusing is a mechanism failure, not a null extraction', async () => {
    mockRefresh.mockResolvedValue({ status: 'unchanged' })

    const r = await remediatePool(['p1'], true)

    expect(r.forecasts[0].unchanged).toBe(1)
    expect(r.forecasts[0].ok).toBe(0)
  })

  it('survives a batch that throws and keeps going', async () => {
    mockRows.mockResolvedValue([row(1), ...Array.from({ length: 15 }, (_, i) => row(i + 2))] as never)
    mockRefresh.mockRejectedValueOnce(new Error('oracle down')).mockResolvedValue({ status: 'ok', sources: 1 })

    const r = await remediatePool(['p1'], true)

    expect(r.forecasts[0].failed).toBe(1)
    expect(r.forecasts[0].ok).toBe(1)
  })

  it('reports the published estimate either side of the run, and the usable pool either side', async () => {
    mockCount.mockResolvedValueOnce(20).mockResolvedValueOnce(17)

    const r = await remediatePool(['p1'], true)

    expect(r.forecasts[0]).toMatchObject({ confidenceBefore: 66, confidenceAfter: 34, poolBefore: 20, poolAfter: 17 })
  })

  it('makes no Oracul call for a forecast with no target rows', async () => {
    mockRows.mockResolvedValue([] as never)

    const r = await remediatePool(['p1'], true)

    expect(mockRefresh).not.toHaveBeenCalled()
    expect(mockUpdateMany).not.toHaveBeenCalled()
    expect(r.forecasts[0]).toMatchObject({ targetRows: 0, batches: 0 })
  })

  describe('isOraculVerdict', () => {
    it.each([
      [{ ok: 1 }, true],
      [{ subject_absent: 1 }, true],
      [{ no_predictions: 1 }, true],
      [{ ok: 1, low_relevance: 0, thin_evidence: 1 }, true],
      [{ ok: 1, timeout: 14 }, false],
      [{ extract_error: 1 }, false],
      [{ gate_error: 1 }, false],
      [{ empty_text: 1 }, false],
      [{ some_new_label: 1 }, false],
      [{}, false],
      [undefined, false],
    ])('%j → %s', (counts, expected) => {
      expect(isOraculVerdict(counts as Record<string, number> | undefined)).toBe(expected)
    })
  })

  describe('remediableWhere', () => {
    const where = remediableWhere()

    it('targets only current-version usable rows', () => {
      // Inherited from USABLE_POOL_ROW_WHERE so the two can never drift: remediating a
      // superseded row would resurrect a reading a later version already replaced.
      expect(where).toMatchObject({
        supersededAt: null,
        excluded: false,
        status: 'COMPLETE',
        credibilityWeight: { not: null },
        relevanceScore: { not: null },
      })
    })

    it('targets strong stance at high certainty, in both directions', () => {
      expect(where.OR).toEqual([
        { stance: { gte: REMEDIATE_MIN_ABS_STANCE } },
        { stance: { lte: -REMEDIATE_MIN_ABS_STANCE } },
      ])
      expect(where.certainty).toEqual({ gte: REMEDIATE_MIN_CERTAINTY })
    })

    it('skips search-redirect URLs, which have no article behind them to re-read', () => {
      expect(where.NOT).toEqual({ url: { contains: 'google.com/goto' } })
    })
  })

  describe('usablePoolWhere', () => {
    const where = usablePoolWhere()

    it('targets the full usable pool, unfiltered by stance or certainty', () => {
      expect(where).toMatchObject({
        supersededAt: null,
        excluded: false,
        status: 'COMPLETE',
        stance: { not: null },
        certainty: { not: null },
        credibilityWeight: { not: null },
        relevanceScore: { not: null },
      })
      expect(where.OR).toBeUndefined()
    })

    it('still skips search-redirect URLs', () => {
      expect(where.NOT).toEqual({ url: { contains: 'google.com/goto' } })
    })
  })

  describe('amnestyWhere', () => {
    const where = amnestyWhere()

    it('targets pre-cutoff oracle_null_final rows, current-version only', () => {
      // Deliberately NOT spread from USABLE_POOL_ROW_WHERE — these rows are terminal
      // oracle_null_final by definition, so they never had a usable stance/certainty
      // reading (daatan#1547).
      expect(where).toMatchObject({
        supersededAt: null,
        statusReason: 'oracle_null_final',
        updatedAt: { lt: AMNESTY_CUTOFF },
      })
      expect(where).not.toHaveProperty('status')
      expect(where).not.toHaveProperty('excluded')
    })

    it('scopes to ACTIVE predictions with a future resolveByDatetime', () => {
      expect(where.prediction).toEqual({ status: 'ACTIVE', resolveByDatetime: { gt: expect.any(Date) } })
    })

    it('still skips search-redirect URLs', () => {
      expect(where.NOT).toEqual({ url: { contains: 'google.com/goto' } })
    })
  })

  it('defaults the target to remediableWhere when none is passed', async () => {
    await remediatePool(['p1'], true)

    expect(mockRows).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ predictionId: 'p1', ...remediableWhere() }) }),
    )
  })

  it('uses a passed-in target instead of remediableWhere', async () => {
    await remediatePool(['p1'], true, usablePoolWhere())

    const where = (mockRows.mock.calls[0]?.[0] as { where: Record<string, unknown> }).where
    expect(where).not.toHaveProperty('OR')
    expect(where).toMatchObject({ predictionId: 'p1', status: 'COMPLETE' })
  })
})

describe('restoreUnfinishedHeads (daatan#2159)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDeleteMany.mockResolvedValue({ count: 1 } as never)
    mockUpdate.mockResolvedValue({} as never)
  })

  it('deletes an unfinished head and un-supersedes its parent with the content hash back', async () => {
    mockRows.mockResolvedValueOnce([{ id: 'h1', supersedesId: 'r1' }] as never)

    const n = await restoreUnfinishedHeads([row(1)])

    expect(n).toBe(1)
    expect(mockRows).toHaveBeenCalledWith({
      where: { supersedesId: { in: ['r1'] }, supersededAt: null, status: { in: ['FAILED'] } },
      select: { id: true, supersedesId: true },
    })
    expect(mockDeleteMany).toHaveBeenCalledWith({
      where: { id: 'h1', supersededAt: null, status: { in: ['FAILED'] } },
    })
    // Delete before un-supersede: the partial unique index allows one current row per URL.
    expect(mockDeleteMany.mock.invocationCallOrder[0]).toBeLessThan(mockUpdate.mock.invocationCallOrder[0])
    const data = (mockUpdate.mock.calls[0][0] as { where: { id: string }; data: { supersededAt: null; contentHash: string } })
    expect(data.where.id).toBe('r1')
    expect(data.data.supersededAt).toBeNull()
    expect(data.data.contentHash).toBe(hashArticleContent('Headline 1', 'Body 1'))
  })

  it('leaves the parent superseded when a concurrent claim already moved the head on', async () => {
    mockRows.mockResolvedValueOnce([{ id: 'h1', supersedesId: 'r1' }] as never)
    mockDeleteMany.mockResolvedValueOnce({ count: 0 } as never)

    const n = await restoreUnfinishedHeads([row(1)])

    expect(n).toBe(0)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('restores the parent excluded and hash-less when asked (text-edit scope, daatan#2274)', async () => {
    mockRows.mockResolvedValueOnce([{ id: 'h1', supersedesId: 'r1' }] as never)

    const n = await restoreUnfinishedHeads([row(1)], ['FAILED'], { asExcluded: true })

    expect(n).toBe(1)
    expect(mockUpdate).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { supersededAt: null, excluded: true } })
  })

  it('never throws', async () => {
    mockRows.mockRejectedValueOnce(new Error('db down'))

    await expect(restoreUnfinishedHeads([row(1)])).resolves.toBe(0)
  })
})

describe('remediatePool restore wiring (daatan#2159)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockPredictions.mockResolvedValue([PRED] as never)
    mockPrediction.mockResolvedValue({ confidence: 34 } as never)
    mockCount.mockResolvedValue(20)
    mockUpdateMany.mockResolvedValue({ count: 1 } as never)
    mockDeleteMany.mockResolvedValue({ count: 1 } as never)
    mockUpdate.mockResolvedValue({} as never)
  })

  it('reports rows the Oracul left out of an `ok` batch as restored, not lost', async () => {
    // 2026-11-12: every batch reported ok and failed:0 while 37 of 113 rows left the pool.
    mockRows
      .mockResolvedValueOnce([row(1), row(2), row(3)] as never) // target rows
      .mockResolvedValueOnce([{ id: 'h2', supersedesId: 'r2' }] as never) // unfinished heads
    mockRefresh.mockResolvedValue({ status: 'ok', sources: 2 })

    const r = await remediatePool(['p1'], true)

    expect(r.forecasts[0].ok).toBe(1)
    expect(r.forecasts[0].restored).toBe(1)
  })

  it('also restores still-PENDING heads when the batch threw', async () => {
    mockRows.mockResolvedValueOnce([row(1)] as never).mockResolvedValueOnce([] as never)
    mockRefresh.mockRejectedValue(new Error('boom'))

    await remediatePool(['p1'], true)

    expect(mockRows).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: { in: ['FAILED', 'PENDING'] } }) }),
    )
  })
})

describe('remediatePool scope text-edit (daatan#2274)', () => {
  const EDITED_AT = new Date('2026-11-01T10:00:00Z')
  const EDITED = { ...PRED, textChangedAt: EDITED_AT }

  beforeEach(() => {
    vi.clearAllMocks()
    mockPredictions.mockResolvedValue([EDITED] as never)
    mockPrediction.mockResolvedValue({ confidence: 34 } as never)
    mockCount.mockResolvedValue(20)
    mockUpdateMany.mockResolvedValue({ count: 1 } as never)
    mockDeleteMany.mockResolvedValue({ count: 1 } as never)
    mockUpdate.mockResolvedValue({} as never)
    mockRefresh.mockResolvedValue({ status: 'ok', sources: 3 })
    mockRepublish.mockResolvedValue({ forecasts: [{ status: 'ok', reason: null }] })
    mockRows.mockResolvedValue([] as never) // no unfinished heads unless a test says so
  })

  it('targets the usable rows read before the edit, plus the in-flight grace', async () => {
    mockRows.mockResolvedValueOnce([row(1)] as never)

    const r = await remediatePool(['p1'], false, TEXT_EDIT_TARGET)

    expect(mockRows).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ...USABLE_POOL_ROW_WHERE,
          addedAt: { lt: new Date(EDITED_AT.getTime() + TEXT_EDIT_GRACE_MS) },
          predictionId: 'p1',
        },
      }),
    )
    expect(r.forecasts[0]).toMatchObject({
      targetRows: 1,
      batches: 1,
      textChangedAt: EDITED_AT,
      excluded: 0,
      applyAfter: new Date(EDITED_AT.getTime() + TEXT_EDIT_GRACE_MS),
    })
    expect(mockRefresh).not.toHaveBeenCalled()
    expect(mockUpdateMany).not.toHaveBeenCalled()
    expect(mockRepublish).not.toHaveBeenCalled()
  })

  it('has nothing to do on a forecast never edited since the stamp existed', async () => {
    mockPredictions.mockResolvedValue([{ ...PRED, textChangedAt: null }] as never)

    const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

    expect(mockRows).not.toHaveBeenCalled()
    expect(r.forecasts[0]).toMatchObject({ targetRows: 0, batches: 0 })
    expect(mockRefresh).not.toHaveBeenCalled()
  })

  it('excludes rows it cannot re-read instead of leaving their old-text vote in the pool', async () => {
    mockRows
      .mockResolvedValueOnce([
        row(1),
        row(2, { url: 'https://www.google.com/goto?url=x' }),
        row(3, { title: null }),
      ] as never)
      .mockResolvedValueOnce([] as never)
    mockRefresh.mockResolvedValue({ status: 'ok', sources: 1, outcomeCounts: { ok: 1 } })
    mockUpdateMany
      .mockResolvedValueOnce({ count: 2 } as never) // unreadable rows excluded
      .mockResolvedValueOnce({ count: 1 } as never) // contentHash null
      .mockResolvedValueOnce({ count: 0 } as never) // leftover sweep

    const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

    expect(mockUpdateMany).toHaveBeenNthCalledWith(1, {
      where: { id: { in: ['r2', 'r3'] }, supersededAt: null },
      data: { excluded: true },
    })
    const articles = (mockRefresh.mock.calls[0][1] as { articles: Array<{ url: string }> }).articles
    expect(articles.map((a) => a.url)).toEqual(['https://a.com/1'])
    expect(r.forecasts[0]).toMatchObject({ targetRows: 3, batches: 1, excluded: 2, restored: 0 })
  })

  it('puts an unfinished re-read back EXCLUDED, without its content hash', async () => {
    // The Oracul judged the row under the new text and found nothing it could use, so its
    // old-text reading must not vote.
    mockRows
      .mockResolvedValueOnce([row(2)] as never) // target rows
      .mockResolvedValueOnce([{ id: 'h2', supersedesId: 'r2' }] as never) // unfinished heads
    mockRefresh.mockResolvedValue({ status: 'no-oracle', failureClass: 'oracle_abstain', outcomeCounts: { subject_absent: 1 } })
    mockUpdateMany
      .mockResolvedValueOnce({ count: 1 } as never) // contentHash null
      .mockResolvedValueOnce({ count: 0 } as never) // leftover sweep

    const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

    expect(mockUpdate).toHaveBeenCalledWith({ where: { id: 'r2' }, data: { supersededAt: null, excluded: true } })
    expect(r.forecasts[0]).toMatchObject({ noOracul: 1, excluded: 1, restored: 0 })
  })

  it('excludes rows a working batch never claimed (refused claim gate): nulled hash, not re-read', async () => {
    mockRows.mockResolvedValueOnce([row(1)] as never).mockResolvedValueOnce([] as never)
    mockRefresh.mockResolvedValue({ status: 'unchanged' })
    mockUpdateMany
      .mockResolvedValueOnce({ count: 1 } as never) // contentHash null
      .mockResolvedValueOnce({ count: 1 } as never) // leftover sweep

    const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

    expect(mockUpdateMany).toHaveBeenLastCalledWith({
      where: { id: { in: ['r1'] }, supersededAt: null, excluded: false },
      data: { excluded: true },
    })
    expect(r.forecasts[0]).toMatchObject({ unchanged: 1, excluded: 1 })
  })

  it('keeps the readings and stops the forecast when the Oracul is down — an outage must not empty the pool', async () => {
    const n = TEXT_EDIT_MAX_UNANSWERED_STREAK + 2
    const rows = Array.from({ length: n }, (_, i) => row(i + 1))
    mockRows.mockResolvedValueOnce(rows as never)
    for (let i = 1; i <= TEXT_EDIT_MAX_UNANSWERED_STREAK; i++) {
      mockRows.mockResolvedValueOnce([{ id: `h${i}`, supersedesId: `r${i}` }] as never) // transport-FAILED head
    }
    mockRefresh.mockResolvedValue({ status: 'no-oracle', failureClass: 'oracle_timeout' })

    const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

    expect(mockRefresh).toHaveBeenCalledTimes(TEXT_EDIT_MAX_UNANSWERED_STREAK)
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { supersededAt: null, contentHash: hashArticleContent('Headline 1', 'Body 1') },
    })
    // Only the calls' own hash-null writes; no exclusion of any kind.
    expect(mockUpdateMany).toHaveBeenCalledTimes(TEXT_EDIT_MAX_UNANSWERED_STREAK)
    expect(r.forecasts[0]).toMatchObject({
      noOracul: TEXT_EDIT_MAX_UNANSWERED_STREAK,
      restored: TEXT_EDIT_MAX_UNANSWERED_STREAK,
      excluded: 0,
      stoppedEarly: 'unanswered',
    })
    // Nothing in the pool changed, so nothing is published.
    expect(mockRepublish).not.toHaveBeenCalled()
  })

  describe('one article per Oracul call, one publish per run (daatan#2159)', () => {
    it('sends each row in its own call, writing only the pool', async () => {
      mockRows.mockResolvedValueOnce([row(1), row(2), row(3)] as never).mockResolvedValue([] as never)

      const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

      expect(mockRefresh).toHaveBeenCalledTimes(3)
      for (const [i, call] of mockRefresh.mock.calls.entries()) {
        expect(call[1]).toEqual({
          articles: [expect.objectContaining({ url: `https://a.com/${i + 1}` })],
          origin: 'remediate',
          poolOnly: true,
        })
      }
      expect(r.forecasts[0]).toMatchObject({ batches: 3, ok: 3, stoppedEarly: null })
    })

    it('publishes the estimate once, after the last call', async () => {
      mockRows.mockResolvedValueOnce([row(1), row(2)] as never).mockResolvedValue([] as never)
      mockRepublish.mockResolvedValue({ forecasts: [{ status: 'unchanged', reason: null }] })

      const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

      expect(mockRepublish).toHaveBeenCalledTimes(1)
      expect(mockRepublish).toHaveBeenCalledWith(['p1'], true)
      expect(r.forecasts[0].republished).toBe('unchanged')
    })

    it('reports why the publish did not happen — a resolved forecast still gets its pool re-read', async () => {
      mockRows.mockResolvedValueOnce([row(1)] as never).mockResolvedValue([] as never)
      mockRepublish.mockResolvedValue({ forecasts: [{ status: 'failed', reason: 'not_active' }] })

      const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

      expect(r.forecasts[0]).toMatchObject({ ok: 1, republished: 'not_active' })
    })

    it('keeps the reading of a row the Oracul timed out on, and goes on to the next row', async () => {
      // 2026-12-07: a timeout was read as "not re-read under the new text" and the row was
      // excluded. A timeout is not a verdict — the row stays stale for the next run instead.
      mockRows
        .mockResolvedValueOnce([row(1), row(2)] as never)
        .mockResolvedValueOnce([{ id: 'h1', supersedesId: 'r1' }] as never) // timed-out head
        .mockResolvedValue([] as never)
      mockRefresh
        .mockResolvedValueOnce({ status: 'no-oracle', failureClass: 'oracle_abstain', outcomeCounts: { timeout: 1 } })
        .mockResolvedValueOnce({ status: 'ok', sources: 1, outcomeCounts: { ok: 1 } })
      mockUpdateMany.mockResolvedValue({ count: 0 } as never)

      const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

      expect(mockUpdate).toHaveBeenCalledWith({
        where: { id: 'r1' },
        data: { supersededAt: null, contentHash: hashArticleContent('Headline 1', 'Body 1') },
      })
      expect(mockRefresh).toHaveBeenCalledTimes(2)
      expect(r.forecasts[0]).toMatchObject({ ok: 1, timedOut: 1, restored: 1, excluded: 0, stoppedEarly: null })
    })

    it('goes on past an abstention — the Oracul answered, and the row is excluded', async () => {
      mockRows
        .mockResolvedValueOnce([row(1), row(2)] as never)
        .mockResolvedValueOnce([{ id: 'h1', supersedesId: 'r1' }] as never) // gate-rejected head
        .mockResolvedValue([] as never)
      mockRefresh
        .mockResolvedValueOnce({ status: 'no-oracle', failureClass: 'oracle_abstain', outcomeCounts: { gate_rejected: 1 } })
        .mockResolvedValueOnce({ status: 'ok', sources: 1 })
      mockUpdateMany.mockResolvedValue({ count: 0 } as never)

      const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

      expect(mockUpdate).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { supersededAt: null, excluded: true } })
      expect(mockRefresh).toHaveBeenCalledTimes(2)
      expect(r.forecasts[0]).toMatchObject({ ok: 1, noOracul: 1, excluded: 1, timedOut: 0, stoppedEarly: null })
    })

    it(`stops after ${TEXT_EDIT_MAX_UNANSWERED_STREAK} timed-out calls in a row`, async () => {
      const rows = Array.from({ length: TEXT_EDIT_MAX_UNANSWERED_STREAK + 2 }, (_, i) => row(i + 1))
      mockRows.mockResolvedValueOnce(rows as never).mockResolvedValue([] as never)
      mockRefresh.mockResolvedValue({ status: 'no-oracle', failureClass: 'oracle_abstain', outcomeCounts: { timeout: 1 } })

      const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

      expect(mockRefresh).toHaveBeenCalledTimes(TEXT_EDIT_MAX_UNANSWERED_STREAK)
      expect(r.forecasts[0]).toMatchObject({ timedOut: TEXT_EDIT_MAX_UNANSWERED_STREAK, excluded: 0, stoppedEarly: 'unanswered' })
      expect(mockRepublish).not.toHaveBeenCalled()
    })

    it('keeps the reading when the Oracul errored on the article — an error arrives as an abstention', async () => {
      // A Vertex/Bedrock failure comes back HTTP 200, insufficient_data, `extract_error: 1`.
      mockRows
        .mockResolvedValueOnce([row(1), row(2)] as never)
        .mockResolvedValueOnce([{ id: 'h1', supersedesId: 'r1' }] as never)
      mockRefresh
        .mockResolvedValueOnce({ status: 'no-oracle', failureClass: 'oracle_abstain', outcomeCounts: { extract_error: 1 } })
        .mockResolvedValueOnce({ status: 'ok', sources: 1, outcomeCounts: { ok: 1 } })
      mockUpdateMany.mockResolvedValue({ count: 0 } as never) // the re-read row is no longer current

      const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

      expect(mockUpdate).toHaveBeenCalledWith({
        where: { id: 'r1' },
        data: { supersededAt: null, contentHash: hashArticleContent('Headline 1', 'Body 1') },
      })
      expect(r.forecasts[0]).toMatchObject({ ok: 1, restored: 1, excluded: 0, stoppedEarly: null })
    })

    it('keeps the reading when the abstention carries no histogram to read', async () => {
      mockRows
        .mockResolvedValueOnce([row(1)] as never)
        .mockResolvedValueOnce([{ id: 'h1', supersedesId: 'r1' }] as never)
      mockRefresh.mockResolvedValue({ status: 'no-oracle', failureClass: 'oracle_abstain' })

      const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

      expect(r.forecasts[0]).toMatchObject({ restored: 1, excluded: 0 })
      expect(mockUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ excluded: true }) }))
    })

    it('a call that comes back resets the timeout streak', async () => {
      const rows = Array.from({ length: 5 }, (_, i) => row(i + 1))
      mockRows.mockResolvedValueOnce(rows as never).mockResolvedValue([] as never)
      const timedOut = { status: 'no-oracle', failureClass: 'oracle_abstain', outcomeCounts: { timeout: 1 } }
      mockRefresh
        .mockResolvedValueOnce(timedOut)
        .mockResolvedValueOnce(timedOut)
        .mockResolvedValueOnce({ status: 'ok', sources: 1 })
        .mockResolvedValueOnce(timedOut)
        .mockResolvedValueOnce(timedOut)

      const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

      expect(mockRefresh).toHaveBeenCalledTimes(5)
      expect(r.forecasts[0]).toMatchObject({ ok: 1, timedOut: 4, stoppedEarly: null })
    })

    it('starts no new call once the time budget is spent, leaving the rest stale for the next run', async () => {
      const t0 = 1_800_000_000_000
      const now = vi.spyOn(Date, 'now').mockReturnValue(t0)
      try {
        mockRows.mockResolvedValueOnce([row(1), row(2), row(3)] as never).mockResolvedValue([] as never)
        mockRefresh.mockImplementation(async () => {
          now.mockReturnValue(t0 + TEXT_EDIT_TIME_BUDGET_MS + 1)
          return { status: 'ok', sources: 1 }
        })

        const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

        expect(mockRefresh).toHaveBeenCalledTimes(1)
        // Only the first row's hash was nulled; the others keep theirs.
        expect(mockUpdateMany).toHaveBeenCalledWith({ where: { id: { in: ['r1'] } }, data: { contentHash: null } })
        expect(mockUpdateMany).not.toHaveBeenCalledWith({ where: { id: { in: ['r2'] } }, data: { contentHash: null } })
        expect(r.forecasts[0]).toMatchObject({ ok: 1, stoppedEarly: 'time_budget', republished: 'ok' })
      } finally {
        now.mockRestore()
      }
    })
  })

  it('refuses apply inside the in-flight grace after the edit, so its own re-reads cannot stay stale', async () => {
    const justNow = new Date(Date.now() - 60_000)
    mockPredictions.mockResolvedValue([{ ...PRED, textChangedAt: justNow }] as never)
    mockRows.mockResolvedValueOnce([row(1)] as never)

    const r = await remediatePool(['p1'], true, TEXT_EDIT_TARGET)

    expect(mockRefresh).not.toHaveBeenCalled()
    expect(mockUpdateMany).not.toHaveBeenCalled()
    expect(r.forecasts[0]).toMatchObject({
      targetRows: 1,
      applyAfter: new Date(justNow.getTime() + TEXT_EDIT_GRACE_MS),
      poolAfter: null,
    })
  })
})
