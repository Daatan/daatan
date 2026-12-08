import { describe, it, expect } from 'vitest'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { listContextSnapshots } from '@/lib/services/context'
import { slimTimelineRows } from '@/lib/slim-context-snapshots'

/**
 * `loadTimelineSnapshots` reads the head's `oracle_snapshot` through raw SQL that drops
 * `sources` from every row but the newest (daatan#2453). Against a real Postgres: what the
 * readers receive after `slimTimelineRows` is exactly what the full-row read gave them,
 * whatever shape a stored `oracle_snapshot` has.
 */

let seq = 0
async function makePrediction() {
  seq++
  const user = await prisma.user.create({ data: { email: `th${seq}@example.com`, name: `U${seq}`, rs: 100 } })
  return prisma.prediction.create({
    data: {
      claimText: `Claim ${seq}`,
      authorId: user.id,
      status: 'ACTIVE',
      outcomeType: 'BINARY',
      resolveByDatetime: new Date('2030-01-01'),
      shareToken: `th-${seq}-${Date.now()}`,
      confidence: 50,
      claimArchetype: 'DIFFUSE',
    } as Parameters<typeof prisma.prediction.create>[0]['data'],
  })
}

const source = (n: number) => ({
  sourceId: `s${n}`,
  sourceName: `outlet ${n}`,
  url: `https://ex.com/${n}`,
  stance: 0.2 * n,
  certainty: 0.9,
  credibilityWeight: 1,
  claims: [`claim ${n}`],
  claimsDetail: [{ text: 'shadow layer the client never reads' }],
  author: null,
  publishedAt: null,
})

const pool = (n: number, extra: Record<string, unknown> = {}) => ({
  mean: 40 + n, std: 5, ciLow: 30, ciHigh: 60, articlesUsed: 3, sources: [source(n), source(n + 1)], ...extra,
})

type Stored = Prisma.InputJsonValue | typeof Prisma.DbNull | typeof Prisma.JsonNull

/** The shapes a stored `oracle_snapshot` can have, newest first after position 0. */
const ODD: Stored[] = [
  Prisma.DbNull,
  Prisma.JsonNull,
  ['sources', 1], // `- 'sources'` would delete the array element: only objects lose the key
  42,
  'sources',
  { mean: 55, std: 3, ciLow: 50, ciHigh: 60, articlesUsed: 1, settled: true },
]

const T = (min: number) => new Date(Date.UTC(2026, 10, 1, 0, min))

/** `count` snapshots, newest at position 0: an object pool there, then ODD, then pools. */
async function history(count: number, first: Stored = pool(0, { settled: false })) {
  const p = await makePrediction()
  const stored = [first, ...ODD, ...Array.from({ length: Math.max(0, count - 1 - ODD.length) }, (_, i) => pool(i + 1))]
  for (let i = 0; i < count; i++) {
    await prisma.contextSnapshot.create({
      data: {
        predictionId: p.id,
        summary: `s${i}`,
        sources: [{ url: `https://chip.com/${i}`, title: `c${i}` }],
        externalProbability: i,
        createdAt: T(1000 - i),
        oracleSnapshot: stored[i],
      } as Parameters<typeof prisma.contextSnapshot.create>[0]['data'],
    })
  }
  // A clock row newer than everything: never part of the timeline.
  await prisma.contextSnapshot.create({
    data: { predictionId: p.id, summary: 'clock', sources: [], kind: 'clock', createdAt: T(2000), oracleSnapshot: pool(99) },
  } as Parameters<typeof prisma.contextSnapshot.create>[0])
  return p.id
}

/** The loader before daatan#2453: the 25 newest rows whole, the rest without blobs. */
async function fullRowRead(predictionId: string) {
  const where = { predictionId, kind: { not: 'clock' } }
  const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }]
  const head = await prisma.contextSnapshot.findMany({ where, orderBy, take: 25 })
  if (head.length < 25) return head
  const tail = await prisma.contextSnapshot.findMany({ where, orderBy, skip: 25 })
  return [...head, ...tail.map((s) => ({ ...s, sources: [], oracleSnapshot: null, sourcesSummary: null, sourcesDelta: null }))]
}

const asJson = (v: unknown) => JSON.parse(JSON.stringify(v))

describe('timeline head reads only the newest pool (daatan#2453)', () => {
  it('gives the readers what the full-row read gave them, on a history past the head limit', async () => {
    const id = await history(30)
    const before = await fullRowRead(id)
    const after = await listContextSnapshots(id)

    expect(after).toHaveLength(30)
    expect(asJson(slimTimelineRows(after))).toEqual(asJson(slimTimelineRows(before)))
  })

  it('gives the readers what the full-row read gave them, on a history under the limit', async () => {
    const id = await history(9)
    expect(asJson(slimTimelineRows(await listContextSnapshots(id)))).toEqual(asJson(slimTimelineRows(await fullRowRead(id))))
  })

  it('keeps a newest row whatever its shape, and drops the pools behind it', async () => {
    const id = await history(9, Prisma.DbNull)
    const after = await listContextSnapshots(id)
    expect(asJson(slimTimelineRows(after))).toEqual(asJson(slimTimelineRows(await fullRowRead(id))))
    expect(after[0].oracleSnapshot).toBeNull()
    expect(after[8].oracleSnapshot).not.toHaveProperty('sources')
  })

  it('returns the newest pool whole and the older ones without the key, as JSON objects', async () => {
    const id = await history(30)
    const after = await listContextSnapshots(id)
    const before = await fullRowRead(id)

    // The raw query's jsonb arrives parsed, not as a string.
    expect(after[0].oracleSnapshot).toEqual(before[0].oracleSnapshot)
    expect((after[0].oracleSnapshot as { sources: unknown[] }).sources).toHaveLength(2)
    // Positions 1–6 are ODD as stored; only the object among them lost a key it never had.
    expect(after.slice(1, 7).map((s) => s.oracleSnapshot)).toEqual(before.slice(1, 7).map((s) => s.oracleSnapshot))
    expect(after[3].oracleSnapshot).toEqual(['sources', 1])
    // A pool behind the newest: every key but `sources`.
    const { sources: _dropped, ...rest } = before[7].oracleSnapshot as Record<string, unknown>
    expect(after[7].oracleSnapshot).toEqual(rest)
    // The mirrors are filled in the table but never returned.
    expect(before[0].sourcesSummary).not.toBeNull()
    expect(after.every((s) => s.sourcesSummary === null && s.sourcesDelta === null)).toBe(true)
    // Rows past the head are unchanged.
    expect(asJson(after.slice(25))).toEqual(asJson(before.slice(25)))
  })
})
