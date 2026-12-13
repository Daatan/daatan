import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/services/evidence-pool', () => ({ recomputeFromPool: vi.fn() }))
vi.mock('@/lib/services/temporal-classifier', () => ({ classifyAndStoreTemporal: vi.fn() }))
vi.mock('@/lib/services/telegram', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(Object.keys(actual).map((key) => [key, typeof actual[key] === 'function' ? vi.fn() : actual[key]]))
})

import { prisma } from '@/lib/prisma'
import { recordEstimate } from '@/lib/services/context'
import { recomputeFromPool } from '@/lib/services/evidence-pool'
import { runRequote } from '@/lib/services/temporal-clock'
import { parseReplayExport, replayRow } from '@/lib/services/glide-replay'

/**
 * The published-number math against a real Postgres (daatan#2538): rows written by the
 * app's own writers, exported by `scripts/replay-glide-export.sql`, come back from the
 * replay as `same`. This is the only place the export query runs against rows it selects.
 */

const recompute = vi.mocked(recomputeFromPool)

/** The instant the writers compute at. The rows' createdAt is the real clock, years away. */
const NOW = new Date('2026-12-01T00:00:00.000Z')
const DEADLINE = new Date('2026-12-31T00:00:00.000Z')

let seq = 0
async function makeForecast(over: Record<string, unknown> = {}) {
  seq++
  const user = await prisma.user.create({ data: { email: `gr${seq}@example.com`, name: `G${seq}`, rs: 100 } })
  return prisma.prediction.create({
    data: {
      claimText: `Claim ${seq} happens by the end of December 2026`,
      slug: `claim-${seq}`,
      authorId: user.id,
      status: 'ACTIVE',
      outcomeType: 'BINARY',
      resolveByDatetime: DEADLINE,
      shareToken: `gr-${seq}-${Date.now()}`,
      classifierVersion: 'test-v1',
      claimDirection: 'ARRIVAL',
      claimArchetype: 'DIFFUSE',
      claimDeadline: DEADLINE,
      tauLeadDays: 0,
      ...over,
    } as Parameters<typeof prisma.prediction.create>[0]['data'],
  })
}

const evidenceWrite = (predictionId: string, probability: number, meanEvidenceAgeDays: number | null, now = NOW) =>
  recordEstimate({
    predictionId,
    origin: 'news-indexer',
    probability,
    ciLow: 30,
    ciHigh: 80,
    oracleSnapshot: { mean: probability, std: 5, ciLow: 30, ciHigh: 80, articlesUsed: 3, sources: [] },
    meanEvidenceAgeDays,
    now,
  })

/** The pool the daily requote recomputes: stance scale [-1, 1], so 0.2 is 60%. */
const poolAnswer = (meanEvidenceAgeDays: number) => ({
  mean: 0.2,
  ciLow: -0.4,
  ciHigh: 0.6,
  insufficientData: false,
  settled: false,
  meanEvidenceAgeDays,
})

async function exportRows(since = '2000-01-01') {
  const sql = readFileSync(path.resolve(__dirname, '../../../../scripts/replay-glide-export.sql'), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('--') && !/^(BEGIN|ROLLBACK)\b/.test(line))
    .join('\n')
    .replaceAll(":'since'", `'${since}'`)
    .replace(/;\s*$/, '')
  const rows = await prisma.$queryRawUnsafe<Array<{ json_build_object: unknown }>>(sql)
  return parseReplayExport(rows.map((r) => JSON.stringify(r.json_build_object)).join('\n'))
}

describe('replay-glide-export.sql + the replay, on rows the app wrote', () => {
  it('a glided evidence write, a held write and a daily requote all recompute to the stored number', async () => {
    const glided = await makeForecast()
    await evidenceWrite(glided.id, 60, 10)

    const held = await makeForecast()
    await evidenceWrite(held.id, 40, 5)
    await evidenceWrite(held.id, 70, null)

    const requoted = await makeForecast({ confidence: 90, aiCiLow: 80, aiCiHigh: 95 })
    recompute.mockResolvedValue(poolAnswer(10) as never)
    await runRequote({ archetypes: ['diffuse'], now: NOW })

    const rows = await exportRows()
    const results = rows.map((row) => replayRow(row))
    expect(results.map((r) => r.verdict)).toEqual(results.map(() => 'same'))

    const byForecast = (id: string) => results.filter((r) => r.id === id)
    expect(byForecast(glided.id)).toMatchObject([{ cause: 'glide', pool: 60, stored: 50, recomputed: 50 }])
    // The held write kept the 5-day-old write's number, not its own pool of 70.
    const [first, second] = byForecast(held.id)
    expect(second).toMatchObject({ cause: 'held', pool: 70, stored: first.stored, recomputed: first.stored })
    // The requote ran over every candidate; the one with a standing 90 was rewritten.
    expect(byForecast(requoted.id)).toMatchObject([{ cause: 'glide', pool: 60, stored: 50 }])
    expect(rows.find((r) => r.id === requoted.id)).toMatchObject({ kind: 'clock', at: NOW.toISOString() })
  })

  it('an evidence write and the requote at the same instant publish the same number', async () => {
    const a = await makeForecast()
    const b = await makeForecast({ confidence: 90, aiCiLow: 80, aiCiHigh: 95 })
    await evidenceWrite(a.id, 60, 10)
    recompute.mockResolvedValue(poolAnswer(10) as never)
    await runRequote({ archetypes: ['diffuse'], now: NOW })
    const [pa, pb] = await Promise.all([a.id, b.id].map((id) => prisma.prediction.findUniqueOrThrow({ where: { id } })))
    expect(pa.confidence).toBe(50)
    expect(pb.confidence).toBe(pa.confidence)
    expect([pb.aiCiLow, pb.aiCiHigh]).toEqual([pa.aiCiLow, pa.aiCiHigh])
  })

  it('still reads a requote row written before daatan#2538, with its keys flat in meta', async () => {
    const f = await makeForecast({ confidence: 90, aiCiLow: 80, aiCiHigh: 95 })
    recompute.mockResolvedValue(poolAnswer(10) as never)
    await runRequote({ archetypes: ['diffuse'], now: NOW })
    const current = await exportRows()
    expect(current).toMatchObject([{ id: f.id, kind: 'clock' }])

    // The old shape: the same keys at the top level of meta, and no band.
    await prisma.$executeRawUnsafe(
      `UPDATE context_snapshots SET meta = (meta->'glide') - 'ciLow' - 'ciHigh' WHERE kind = 'clock'`,
    )
    const legacy = await exportRows()
    expect(legacy).toEqual(current)
    expect(legacy.map((row) => replayRow(row).verdict)).toEqual(['same'])
  })

  it('prices a row with the direction it stored, and flags a forecast whose deadline moved', async () => {
    const f = await makeForecast()
    await evidenceWrite(f.id, 60, 10)
    await prisma.prediction.update({ where: { id: f.id }, data: { claimDirection: 'SURVIVAL' } })
    expect((await exportRows()).map((row) => replayRow(row).verdict)).toEqual(['same'])

    await prisma.prediction.update({
      where: { id: f.id },
      data: { claimDeadline: new Date('2027-06-30T00:00:00.000Z'), resolveByDatetime: new Date('2027-06-30T00:00:00.000Z') },
    })
    expect((await exportRows()).map((row) => replayRow(row).verdict)).toEqual(['forecast-edited'])
  })

  it('exports nothing older than `since` and no row without a derivation', async () => {
    const f = await makeForecast({ claimArchetype: 'SCHEDULED' })
    await evidenceWrite(f.id, 60, 10)
    expect(await exportRows()).toEqual([])
    const g = await makeForecast()
    await evidenceWrite(g.id, 60, 10)
    expect(await exportRows('2999-01-01')).toEqual([])
    expect(await exportRows()).toHaveLength(1)
  })
})
