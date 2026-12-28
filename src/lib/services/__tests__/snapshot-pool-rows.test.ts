import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({ prisma: {} }))
vi.mock('@/lib/services/telegram', () => ({ notifyHighConfidence: vi.fn(), notifySettled: vi.fn() }))

import { settledAlertFacts } from '@/lib/services/context'
import { settlementBacking } from '@/lib/services/settlement-backing'
import { snapshotPoolRows } from '@/lib/services/oracle-snapshot'

/**
 * daatan#2386 moved the readers of `ContextSnapshot.oracleSnapshot.sources[]` in context.ts from
 * per-call-site casts onto one typed row (`SnapshotPoolRow`). Below are those readers exactly as
 * they were before, run against the same snapshots: the move must not change a single verdict,
 * on current rows, on legacy rows, or on junk.
 */
const legacy = {
  settlingSourceCount(snap: unknown): number {
    const sources = (snap as { sources?: unknown } | null | undefined)?.sources
    if (!Array.isArray(sources)) return 0
    return sources.filter((s) => (s as { settled?: unknown } | null)?.settled === true).length
  },
  poolRowOutlet(row: { outletName?: unknown; sourceName?: unknown }): string | null {
    const name = typeof row.outletName === 'string' && row.outletName.trim() ? row.outletName : row.sourceName
    return typeof name === 'string' && name.trim() ? name.trim() : null
  },
  settlingOutletCount(snap: unknown): number {
    const sources = (snap as { sources?: unknown } | null | undefined)?.sources
    if (!Array.isArray(sources)) return 0
    const outlets = new Set<string>()
    for (const raw of sources) {
      const s = raw as { settled?: unknown; outletName?: unknown; sourceName?: unknown } | null
      if (s?.settled !== true) continue
      const name = legacy.poolRowOutlet(s)
      if (name) outlets.add(name.toLowerCase())
    }
    return outlets.size
  },
  sourceCount(snap: unknown): number {
    const sources = (snap as { sources?: unknown } | null | undefined)?.sources
    return Array.isArray(sources) ? sources.length : 0
  },
  settlementBacking(snap: unknown) {
    const settling = legacy.settlingSourceCount(snap)
    const total = legacy.sourceCount(snap)
    const outlets = legacy.settlingOutletCount(snap)
    return { settling, total, outlets, backed: settling >= 2 && (settling * 4 >= total || outlets >= 4) }
  },
  settledAlertFacts(snap: unknown, probability: number) {
    const direction = probability >= 95 ? 'YES' : probability <= 5 ? 'NO' : null
    if (direction === null) return null
    const sources = (snap as { sources?: unknown } | null | undefined)?.sources
    if (!Array.isArray(sources)) return null
    const outlets = new Map<string, string>()
    let settling = 0
    let from: Date | null = null
    let to: Date | null = null
    for (const row of sources) {
      const s = row as { settled?: unknown; outletName?: unknown; sourceName?: unknown; publishedAt?: unknown } | null
      if (s?.settled !== true) continue
      settling++
      const name = legacy.poolRowOutlet(s)
      if (name) {
        const key = name.toLowerCase()
        if (!outlets.has(key)) outlets.set(key, name)
      }
      if (typeof s.publishedAt === 'string') {
        const d = new Date(s.publishedAt)
        if (!Number.isNaN(d.getTime())) {
          if (from === null || d < from) from = d
          if (to === null || d > to) to = d
        }
      }
    }
    if (outlets.size < 2) return null
    return { direction, settling, total: legacy.sourceCount(snap), outlets: [...outlets.values()], publishedFrom: from, publishedTo: to }
  },
}

/** An `EnrichedOracleSource` row as `saveContextUpdate` persists it today. */
function row(over: Record<string, unknown> = {}) {
  return {
    url: 'https://example.com/a',
    stance: 0.9,
    certainty: 0.95,
    sourceId: 'example',
    sourceName: 'Example',
    outletName: 'Example News',
    publishedAt: '2026-11-01T08:00:00.000Z',
    credibilityWeight: 1,
    claims: ['c'],
    settled: true,
    carriedForward: false,
    ...over,
  }
}

const SNAPSHOTS: Record<string, unknown> = {
  'four outlets settling': {
    sources: [
      row(),
      row({ outletName: 'Reuters', publishedAt: '2026-10-30T00:00:00Z' }),
      row({ outletName: 'reuters ' }),
      row({ outletName: 'Ynet', publishedAt: '2026-11-03T12:00:00Z' }),
      row({ outletName: 'Haaretz' }),
      row({ settled: false, outletName: 'Maariv' }),
    ],
  },
  'large pool, few settling': { sources: [row(), row({ outletName: 'B' }), ...Array.from({ length: 20 }, () => row({ settled: false }))] },
  'legacy rows: no outletName, sourceName only': {
    sources: [row({ outletName: undefined }), row({ outletName: '', sourceName: 'Walla' }), row({ outletName: '   ', sourceName: ' Kan ' })],
  },
  'thin rows: identity missing': { sources: [{ settled: true }, { settled: true, publishedAt: 'not a date' }, { settled: true, sourceName: 'Only' }] },
  'junk entries': {
    sources: [
      null,
      7,
      'row',
      [],
      { settled: 'true', outletName: 'A' },
      { settled: true, outletName: 42, sourceName: 'Fallback' },
      { settled: true, outletName: 'Typed', publishedAt: 1730000000000 },
      { settled: 1, outletName: 'B' },
      row({ outletName: 'Real' }),
    ],
  },
  'empty pool': { sources: [] },
  'sources not an array': { sources: { 0: row() } },
  'no sources key': { mean: 0.9 },
  'null snapshot': null,
  'undefined snapshot': undefined,
  'non-object snapshot': 'snapshot',
}

describe('snapshot pool rows: the typed reader decides exactly what the casts did', () => {
  it.each(Object.entries(SNAPSHOTS))('settlementBacking — %s', (_name, snap) => {
    expect(settlementBacking(snap)).toEqual(legacy.settlementBacking(snap))
  })

  it.each(Object.entries(SNAPSHOTS).flatMap(([name, snap]) => [97, 3, 50].map((p) => [`${name} @ ${p}`, snap, p] as const)))(
    'settledAlertFacts — %s',
    (_name, snap, probability) => {
      expect(settledAlertFacts(snap, probability)).toEqual(legacy.settledAlertFacts(snap, probability))
    },
  )

  it('the fixtures reach both outcomes, so the comparison is not vacuous', () => {
    const verdicts = Object.values(SNAPSHOTS).map((s) => settlementBacking(s).backed)
    expect(verdicts).toContain(true)
    expect(verdicts).toContain(false)
    expect(settledAlertFacts(SNAPSHOTS['four outlets settling'], 97)).toMatchObject({ direction: 'YES', settling: 5, total: 6 })
  })

  it('keeps one row per stored entry, junk included, and reads a wrong-typed field as absent', () => {
    const rows = snapshotPoolRows(SNAPSHOTS['junk entries'])
    expect(rows).toHaveLength(9)
    expect(rows?.slice(0, 4)).toEqual([{}, {}, {}, {}])
    expect(rows?.[5]).toEqual({ settled: true, outletName: undefined, sourceName: 'Fallback', publishedAt: undefined })
    expect(snapshotPoolRows({ sources: 'x' })).toBeNull()
    expect(snapshotPoolRows(null)).toBeNull()
  })
})
