import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { Prisma } from '@prisma/client'

vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findFirst: vi.fn() },
    contextSnapshot: { findMany: vi.fn() },
    $queryRaw: vi.fn(),
  },
}))

vi.mock('@/lib/services/telegram', () => ({ notifyHighConfidence: vi.fn() }))

import { prisma } from '@/lib/prisma'
import { getContextTimeline, listContextSnapshots } from '@/lib/services/context'

const findFirst = vi.mocked(prisma.prediction.findFirst)
const findMany = vi.mocked(prisma.contextSnapshot.findMany)
const queryRaw = vi.mocked(prisma.$queryRaw)

const HEAVY_LIMIT = 25

/** N newest-first snapshots: the scalar columns the selects name, plus `sources[]`. */
function makeSnapshots(n: number, from = 0) {
  return Array.from({ length: n }, (_, j) => {
    const i = from + j
    return {
      id: `snap-${i}`,
      predictionId: 'pred-1',
      summary: `summary ${i}`,
      sources: [{ url: `https://ex.com/${i}`, title: `t${i}` }],
      externalProbability: 50 + i,
      externalReasoning: null,
      insufficientData: false,
      createdAt: new Date(2026, 0, 1, 0, 100 - i),
      kind: 'evidence',
    }
  })
}

/** What the tail query hands back: the same rows without `sources`. */
function light(rows: ReturnType<typeof makeSnapshots>) {
  return rows.map(({ sources: _s, ...rest }) => rest)
}

/** What the raw head query returns for a row: the newest with its pool, the rest without. */
const oracleOf = (id: string, i: number) => (i === 0 ? { mean: 0.5, sources: [{ url: 'p' }] } : { mean: 0.5, id })

function mockOracle(rows: { id: string }[]) {
  queryRaw.mockResolvedValueOnce(rows.map((r, i) => ({ id: r.id, oracle_snapshot: oracleOf(r.id, i) })) as never)
}

/**
 * Play the read against a fixture history: the head call returns the first `HEAVY_LIMIT`
 * rows without `oracleSnapshot`, the raw query their pools by id, the tail call the rest
 * without either blob — what Postgres returns for the statements `loadTimelineSnapshots` sends.
 */
function mockHistory(total: number) {
  const all = makeSnapshots(total)
  findMany.mockReset()
  queryRaw.mockReset()
  findMany.mockResolvedValueOnce(all.slice(0, HEAVY_LIMIT) as never)
  mockOracle(all.slice(0, HEAVY_LIMIT))
  findMany.mockResolvedValueOnce(light(all.slice(HEAVY_LIMIT)) as never)
  return all
}

describe('timeline reads: heavy head, light tail', () => {
  beforeEach(() => vi.clearAllMocks())

  it('keeps sources and the oracle snapshot for the 25 most-recent snapshots and strips older ones', async () => {
    mockHistory(30)
    const out = await listContextSnapshots('pred-1')

    expect(out).toHaveLength(30)
    // Recent (index < 25): source chips and the oracle snapshot the raw query returned.
    expect(out[0].oracleSnapshot).toEqual({ mean: 0.5, sources: [{ url: 'p' }] })
    expect(out[24].sources).toEqual([{ url: 'https://ex.com/24', title: 't24' }])
    expect(out[24].oracleSnapshot).toEqual({ mean: 0.5, id: 'snap-24' })
    // Tail (index >= 25): heavy blobs dropped.
    expect(out[25].sources).toEqual([])
    expect(out[25].oracleSnapshot).toBeNull()
    expect(out[29].sources).toEqual([])
  })

  it('no row carries the sourcesSummary / sourcesDelta mirrors (daatan#2453)', async () => {
    mockHistory(30)
    const out = await listContextSnapshots('pred-1')
    expect(out.every((s) => s.sourcesSummary === null && s.sourcesDelta === null)).toBe(true)
  })

  it('preserves the chart fields (createdAt + externalProbability) on every snapshot', async () => {
    mockHistory(30)
    const out = await listContextSnapshots('pred-1')
    // The probability chart reads these from all points, including the stripped tail.
    expect(out.every(s => typeof s.externalProbability === 'number')).toBe(true)
    expect(out.every(s => s.createdAt != null)).toBe(true)
    expect(out[29].externalProbability).toBe(79)
  })

  it('never asks Prisma for a blob column, and keys the tail on the head', async () => {
    mockHistory(30)
    await listContextSnapshots('pred-1')

    expect(findMany).toHaveBeenCalledTimes(2)
    const [head, tail] = findMany.mock.calls.map((c) => c[0]!)
    expect(head).toMatchObject({ take: HEAVY_LIMIT, where: { predictionId: 'pred-1' } })
    // The head reads `sources` but none of the `oracle_snapshot` family: the newest row's
    // pool alone is ~10 MB on the busiest forecasts, and rows since the last strip carry theirs.
    const headSelect = head.select as Record<string, boolean>
    expect(headSelect).toMatchObject({ id: true, createdAt: true, externalProbability: true, sources: true })
    expect(headSelect.oracleSnapshot).toBeUndefined()
    expect(headSelect.sourcesSummary).toBeUndefined()
    expect(headSelect.sourcesDelta).toBeUndefined()
    // The tail selects every scalar column and neither JSON column.
    const select = tail.select as Record<string, boolean>
    expect(select.sources).toBeUndefined()
    expect(select.oracleSnapshot).toBeUndefined()
    expect(select).toMatchObject({ id: true, createdAt: true, externalProbability: true, kind: true })
    // Cursor on the head's last row, not `skip: 25`: an insert between the statements
    // must not duplicate or drop the row at the boundary.
    expect(tail).toMatchObject({ cursor: { id: 'snap-24' }, skip: 1 })
    expect(tail.orderBy).toEqual(head.orderBy)
  })

  it('reads the oracle snapshots of exactly the head, keeping the pool of its first row only', async () => {
    mockHistory(30)
    await listContextSnapshots('pred-1')

    expect(queryRaw).toHaveBeenCalledTimes(1)
    const sql = queryRaw.mock.calls[0][0] as unknown as Prisma.Sql
    const ids = Array.from({ length: HEAVY_LIMIT }, (_, i) => `snap-${i}`)
    expect(sql.values).toEqual(['snap-0', ids])
    expect(sql.sql).toMatch(/oracle_snapshot - 'sources'/)
    expect(sql.sql).toMatch(/jsonb_typeof\(oracle_snapshot\) IS DISTINCT FROM 'object'/)
  })

  it('reads no tail for a timeline under the limit, and still drops the older pools', async () => {
    findMany.mockReset()
    queryRaw.mockReset()
    const rows = makeSnapshots(4)
    findMany.mockResolvedValueOnce(rows as never)
    mockOracle(rows)
    const out = await listContextSnapshots('pred-1')
    expect(findMany).toHaveBeenCalledTimes(1)
    expect(queryRaw).toHaveBeenCalledTimes(1)
    expect(out.every(s => Array.isArray(s.sources) && s.sources.length === 1)).toBe(true)
    expect(out.map((s) => s.oracleSnapshot)).toEqual(rows.map((r, i) => oracleOf(r.id, i)))
  })

  it('a head row the raw query no longer finds reads as no oracle snapshot', async () => {
    findMany.mockReset()
    queryRaw.mockReset()
    const rows = makeSnapshots(2)
    findMany.mockResolvedValueOnce(rows as never)
    mockOracle(rows.slice(0, 1))
    const out = await listContextSnapshots('pred-1')
    expect(out[1].oracleSnapshot).toBeNull()
  })

  it('sends nothing more for a forecast without snapshots', async () => {
    findMany.mockReset()
    queryRaw.mockReset()
    findMany.mockResolvedValueOnce([] as never)
    expect(await listContextSnapshots('pred-1')).toEqual([])
    expect(findMany).toHaveBeenCalledTimes(1)
    expect(queryRaw).not.toHaveBeenCalled()
  })

  it('getContextTimeline strips the tail inside the prediction payload', async () => {
    findFirst.mockResolvedValue({ id: 'pred-1', detailsText: 'x', contextUpdatedAt: new Date() } as never)
    mockHistory(30)
    const out = await getContextTimeline('pred-1')
    expect(out?.id).toBe('pred-1')
    expect(out?.detailsText).toBe('x')
    expect(out?.contextSnapshots[0].sources).not.toEqual([])   // recent kept
    expect(out?.contextSnapshots[25].sources).toEqual([])      // tail stripped
    expect(out?.contextSnapshots[25].externalProbability).toBe(75)  // chart field kept
    // The prediction lookup no longer includes the snapshots: the blobs are read by id.
    expect(findFirst.mock.calls[0][0]!.select).not.toHaveProperty('contextSnapshots')
  })

  it('getContextTimeline returns null when the prediction is missing', async () => {
    findFirst.mockResolvedValue(null)
    findMany.mockReset()
    expect(await getContextTimeline('missing')).toBeNull()
    expect(findMany).not.toHaveBeenCalled()
    expect(queryRaw).not.toHaveBeenCalled()
  })
})
