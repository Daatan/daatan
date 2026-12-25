import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({ prisma: {} }))

import { CANDIDATE_WHERE } from '@/lib/services/temporal-clock'
import {
  glideFromEvidenceAge,
  glideMeta,
  isGlideCandidate,
  type GlideCandidateFields,
} from '@/lib/services/evidence-glide'

/**
 * `isGlideCandidate` (an evidence write) and the requote cron's query state the same rule
 * twice, once in TypeScript and once as a Prisma filter. If they drift, a forecast is
 * glided by one writer and not by the other.
 */
type Condition = string | boolean | { in: readonly string[] } | { not: null }

function matches(value: unknown, condition: Condition): boolean {
  if (typeof condition === 'object') {
    if ('in' in condition) return typeof value === 'string' && condition.in.includes(value)
    return value !== null
  }
  return value === condition
}

/** The filter `runRequote` sends: the shared conditions plus the one archetype it prices. */
const where: Record<string, Condition> = { ...CANDIDATE_WHERE, claimArchetype: { in: ['DIFFUSE'] } }

const queryMatches = (row: GlideCandidateFields): boolean =>
  Object.entries(where).every(([field, condition]) => matches(row[field as keyof GlideCandidateFields], condition))

const VALUES = {
  status: ['ACTIVE', 'PENDING', 'RESOLVED_CORRECT', 'VOID'],
  outcomeType: ['BINARY', 'MULTIPLE_CHOICE', 'NUMERIC_THRESHOLD'],
  settled: [false, true],
  claimArchetype: ['DIFFUSE', 'SCHEDULED', 'THRESHOLD', 'NONE', null],
  claimDirection: ['ARRIVAL', 'SURVIVAL', 'NONE', null],
  claimDeadline: [new Date('2027-01-01T00:00:00.000Z'), null],
} as const

function allRows(): GlideCandidateFields[] {
  const rows: GlideCandidateFields[] = []
  for (const status of VALUES.status)
    for (const outcomeType of VALUES.outcomeType)
      for (const settled of VALUES.settled)
        for (const claimArchetype of VALUES.claimArchetype)
          for (const claimDirection of VALUES.claimDirection)
            for (const claimDeadline of VALUES.claimDeadline)
              rows.push({ status, outcomeType, settled, claimArchetype, claimDirection, claimDeadline })
  return rows
}

describe('glide candidates: the evidence write and the requote query agree', () => {
  const rows = allRows()

  it('on every combination of the fields that decide it', () => {
    const disagreements = rows.filter((row) => isGlideCandidate(row) !== queryMatches(row))
    expect(disagreements).toEqual([])
  })

  it('and the table is not vacuous: some rows are candidates, most are not', () => {
    const candidates = rows.filter((row) => isGlideCandidate(row))
    expect(candidates).toHaveLength(2)
    expect(rows.length).toBe(4 * 3 * 2 * 5 * 4 * 2)
  })

  it('the query filters on exactly the fields the function reads', () => {
    expect(Object.keys(where).sort()).toEqual(
      ['claimArchetype', 'claimDeadline', 'claimDirection', 'outcomeType', 'settled', 'status'].sort(),
    )
  })
})

describe('glideMeta: one shape for every writer (daatan#2538)', () => {
  const now = new Date('2026-12-13T10:00:00.000Z')
  const glide = glideFromEvidenceAge({
    pool: 50,
    evidenceAgeDays: 10,
    now,
    claimDeadline: new Date('2027-01-12T10:00:00.000Z'),
    claimStart: null,
    resolveByDatetime: new Date('2027-01-12T10:00:00.000Z'),
    tauLeadDays: 0,
    direction: 'ARRIVAL',
  })

  it('nests a glided number under `glide`, with the band it was published with', () => {
    const meta = glideMeta({
      glide,
      pool: 50,
      evidenceAgeDays: 10,
      direction: 'ARRIVAL',
      now,
      band: { aiCiLow: 20, aiCiHigh: 60 },
    })
    expect(Object.keys(meta)).toEqual(['glide'])
    expect(meta.glide).toEqual({
      engineVersion: 'glide-v2',
      cause: 'glide',
      pool: 50,
      evidenceAgeDays: 10,
      direction: 'ARRIVAL',
      at: '2026-12-13T10:00:00.000Z',
      c: 0.75,
      tEff: '2027-01-12T10:00:00.000Z',
      ciLow: 20,
      ciHigh: 60,
    })
  })

  it('records a held write with no c, tEff or band: nothing was computed', () => {
    const meta = glideMeta({ glide: null, pool: 50, evidenceAgeDays: null, direction: 'ARRIVAL', now })
    expect(meta.glide).toEqual({
      engineVersion: 'glide-v2',
      cause: 'held',
      pool: 50,
      evidenceAgeDays: null,
      direction: 'ARRIVAL',
      at: '2026-12-13T10:00:00.000Z',
    })
  })
})
