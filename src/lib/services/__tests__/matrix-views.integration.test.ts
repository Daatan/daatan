import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { prisma } from '@/lib/prisma'
import { withBaseRate } from '../base-rate'

/** The two views of daatan#1644 (2.1, 2.6), read through the documented queries themselves. */

const query = <T = Record<string, unknown>>(name: string, param: string) =>
  prisma.$queryRawUnsafe<T[]>(
    readFileSync(path.resolve(__dirname, `../../../../docs/queries/matrix/${name}.sql`), 'utf8'),
    param,
  )

let seq = 0
async function makeQuestion(over: Record<string, unknown> = {}) {
  seq++
  const user = await prisma.user.create({ data: { email: `mx${seq}@example.com`, name: `M${seq}`, rs: 100 } })
  return prisma.prediction.create({
    data: {
      claimText: `Matrix claim ${seq}`,
      slug: `matrix-claim-${seq}`,
      authorId: user.id,
      status: 'ACTIVE',
      outcomeType: 'BINARY',
      resolveByDatetime: new Date('2026-12-31T00:00:00.000Z'),
      shareToken: `mx-${seq}-${Date.now()}`,
      claimArchetype: 'DIFFUSE',
      ...over,
    } as Parameters<typeof prisma.prediction.create>[0]['data'],
  })
}

function makeRow(predictionId: string, over: Record<string, unknown> = {}) {
  seq++
  return prisma.evidencePoolArticle.create({
    data: {
      predictionId,
      url: `https://example.test/${seq}`,
      urlHash: `hash-${seq}`,
      origin: 'analyze',
      stance: 0.4,
      certainty: 0.8,
      credibilityWeight: 1,
      relevanceScore: 1,
      ...over,
    } as Parameters<typeof prisma.evidencePoolArticle.create>[0]['data'],
  })
}

describe('source_question_cell', () => {
  it('unnests claims and keys the column by wire, then outlet, then source', async () => {
    const q = await makeQuestion({ tags: { create: { name: 'Matrix tag', slug: 'matrix-tag' } } })
    const row = await makeRow(q.id, {
      outletId: 'o1',
      source: 'Example.test',
      extractorModel: 'model-a',
      claimsDetail: [
        {
          claim: 'wire claim',
          stance: 0.5,
          certainty: 0.7,
          voice: { kind: 'wire', attributed_to: ' Associated Press ' },
          quantity: { value: 3, unit: 'x', comparator: '=' },
        },
        {
          claim: 'own claim',
          stance: -0.2,
          claim_strength: 0.9,
          certainty: 0.9,
          quantity: null,
          reader_confidence: { level: 'low', trap: 'negation' },
          voice: { kind: 'byline' },
        },
      ],
    })

    const rows = await query('pool-full-record', q.id)
    expect(rows).toMatchObject([
      {
        pool_row_id: row.id,
        claim_index: 0,
        column_kind: 'wire',
        column_key: 'wire:associated press',
        claim_stance: 0.5,
        claim_strength: 0.7,
        quantity: { value: 3, unit: 'x', comparator: '=' },
        tags: ['matrix-tag'],
        extractor_model: 'model-a',
        outcome: null,
      },
      {
        claim_index: 1,
        column_kind: 'outlet',
        column_key: 'outlet:o1',
        claim_strength: 0.9,
        quantity: null,
        reader_confidence_level: 'low',
        reader_confidence_trap: 'negation',
      },
    ])
    await expect(query('source-column', 'wire:associated press')).resolves.toHaveLength(1)
  })

  it('keeps a row with no usable claims_detail, and survives wrong JSON types', async () => {
    const q = await makeQuestion()
    await makeRow(q.id, { source: 'Example.test' })
    await makeRow(q.id, { claimsDetail: {} })
    await makeRow(q.id, { claimsDetail: [{ claim: 'bad', stance: 'high', settled: 'yes' }] })

    const rows = await query<{ claim_index: number | null; column_key: string | null }>('pool-full-record', q.id)
    expect(rows.map((r) => [r.claim_index, r.column_key])).toEqual([
      [null, 'source:example.test'],
      [null, null],
      [0, null],
    ])
    expect(rows[2]).toMatchObject({ claim_stance: null, claim_settled: null })
  })

  it('leaves superseded, excluded, failed and hidden rows out of the voting pool', async () => {
    const q = await makeQuestion()
    const kept = await makeRow(q.id)
    await makeRow(q.id, { supersededAt: new Date() })
    await makeRow(q.id, { excluded: true })
    await makeRow(q.id, { status: 'FAILED' })
    const hidden = await makeRow(q.id)
    await prisma.evidenceDispute.create({ data: { url: hidden.url, urlHash: hidden.urlHash, status: 'hidden' } })

    const rows = await query('pool-full-record', q.id)
    expect(rows.map((r) => r.pool_row_id)).toEqual([kept.id])
    await prisma.evidenceDispute.deleteMany({ where: { urlHash: hidden.urlHash } })
  })
})

describe('archetype_tag_base_rates', () => {
  it('counts resolved public yes/no questions per archetype and tag', async () => {
    const tag = await prisma.tag.create({ data: { name: 'Base tag', slug: 'base-tag' } })
    const tags = { connect: { id: tag.id } }
    await makeQuestion({ status: 'RESOLVED_CORRECT', tags })
    await makeQuestion({ status: 'RESOLVED_WRONG', tags })
    await makeQuestion({ status: 'RESOLVED_WRONG' })
    // None of these count.
    await makeQuestion({ status: 'VOID', tags })
    await makeQuestion({ status: 'RESOLVED_CORRECT', tags, isPublic: false })
    await makeQuestion({ status: 'RESOLVED_CORRECT', tags, claimArchetype: null })
    await makeQuestion({ status: 'RESOLVED_CORRECT', tags, outcomeType: 'MULTIPLE_CHOICE' })
    const disputed = await makeQuestion({ status: 'RESOLVED_CORRECT', tags })
    await prisma.calibrationRecord.create({
      data: { predictionId: disputed.id, outcome: 'correct', resolvedAt: new Date(), disputed: true },
    })

    await expect(query('base-rates', 'DIFFUSE')).resolves.toEqual([
      { tag_slug: null, resolved_yes: 1, resolved_total: 3, base_rate: 1 / 3 },
      { tag_slug: 'base-tag', resolved_yes: 1, resolved_total: 2, base_rate: 0.5 },
    ])
    await expect(query('base-rates', 'THRESHOLD')).resolves.toEqual([])

    // What the Oracul requests carry: the all-tags row.
    await expect(withBaseRate('DIFFUSE')).resolves.toEqual({ base_rate: 1 / 3 })
    await expect(withBaseRate('THRESHOLD')).resolves.toEqual({})
  })
})

describe('estimate series', () => {
  it('returns evidence snapshots only, in order', async () => {
    const q = await makeQuestion()
    for (const [kind, p, day] of [['evidence', 60, 2], ['clock', 55, 3], ['evidence', 40, 1]] as const) {
      await prisma.contextSnapshot.create({
        data: {
          predictionId: q.id,
          summary: 's',
          sources: [],
          kind,
          externalProbability: p,
          createdAt: new Date(Date.UTC(2026, 11, day)),
        },
      })
    }
    const rows = await query('estimate-series', q.id)
    expect(rows.map((r) => r.external_probability)).toEqual([40, 60])
  })
})
