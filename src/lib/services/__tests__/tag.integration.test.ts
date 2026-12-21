import { describe, it, expect } from 'vitest'
import { prisma } from '@/lib/prisma'
import { listTags, listTagsByResolved, tagConnectOrCreate } from '../tag'

// daatan#1794: unit tests mock Prisma, so the connectOrCreate-by-slug write never ran
// against a real database — and every non-Latin tag slugified to '' and landed on the
// same row. These go through the real unique constraints.
async function createForecastWithTags(authorId: string, tags: string[], n: number) {
  return prisma.prediction.create({
    data: {
      claimText: `Tag test ${n}`,
      authorId,
      status: 'ACTIVE',
      outcomeType: 'BINARY',
      resolveByDatetime: new Date('2030-01-01'),
      shareToken: `tag-test-${n}-${Date.now()}`,
      tags: { connectOrCreate: await tagConnectOrCreate(tags) },
    },
    select: { tags: { select: { name: true, slug: true } } },
  })
}

describe('tagConnectOrCreate (integration)', () => {
  it('keeps different non-Latin tags apart across forecasts', async () => {
    const user = await prisma.user.create({ data: { email: 'tags@example.com', name: 'Tags' } })

    const a = await createForecastWithTags(user.id, ['Россия'], 1)
    const b = await createForecastWithTags(user.id, ['בחירות'], 2)
    const c = await createForecastWithTags(user.id, ['בחירות', 'כלכלה', 'AI'], 3)

    expect(a.tags).toEqual([{ name: 'Россия', slug: 'rossiya' }])
    expect(b.tags.map(t => t.name)).toEqual(['בחירות'])
    expect(c.tags.map(t => t.name).sort()).toEqual(['AI', 'בחירות', 'כלכלה'].sort())
    expect(await prisma.tag.count()).toBe(4)
  })

  it('reuses an existing tag by name even when its stored slug predates tagSlug', async () => {
    const user = await prisma.user.create({ data: { email: 'legacy@example.com', name: 'Legacy' } })
    await prisma.tag.create({ data: { name: 'Россия', slug: 'legacy-slug' } })

    const f = await createForecastWithTags(user.id, ['Россия'], 4)

    expect(f.tags).toEqual([{ name: 'Россия', slug: 'legacy-slug' }])
    expect(await prisma.tag.count()).toBe(1)
  })
})

// daatan#2615: the sources board offers a topic only when this count reaches its floor, so it
// must count exactly what a source is scored on — public forecasts resolved right or wrong.
describe('listTagsByResolved (integration)', () => {
  it('counts only public forecasts resolved correct or wrong, most first', async () => {
    const user = await prisma.user.create({ data: { email: 'resolved@example.com', name: 'Resolved' } })
    const finance = await prisma.tag.create({ data: { name: 'Finance', slug: 'finance' } })
    const politics = await prisma.tag.create({ data: { name: 'Politics', slug: 'politics' } })
    const rows: Array<{ status: 'RESOLVED_CORRECT' | 'RESOLVED_WRONG' | 'ACTIVE' | 'VOID' | 'UNRESOLVABLE'; isPublic: boolean; tag: string }> = [
      { status: 'RESOLVED_CORRECT', isPublic: true, tag: politics.id },
      { status: 'RESOLVED_WRONG', isPublic: true, tag: politics.id },
      { status: 'RESOLVED_CORRECT', isPublic: true, tag: finance.id },
      { status: 'RESOLVED_CORRECT', isPublic: false, tag: finance.id },
      { status: 'ACTIVE', isPublic: true, tag: finance.id },
      { status: 'VOID', isPublic: true, tag: finance.id },
      { status: 'UNRESOLVABLE', isPublic: true, tag: finance.id },
    ]
    for (const [i, r] of rows.entries()) {
      await prisma.prediction.create({
        data: {
          claimText: `Resolved count ${i}`,
          authorId: user.id,
          status: r.status,
          isPublic: r.isPublic,
          outcomeType: 'BINARY',
          resolveByDatetime: new Date('2030-01-01'),
          shareToken: `resolved-count-${i}-${Date.now()}`,
          tags: { connect: { id: r.tag } },
        },
      })
    }

    expect(await listTagsByResolved()).toEqual([
      { name: 'Politics', slug: 'politics', resolved: 2 },
      { name: 'Finance', slug: 'finance', resolved: 1 },
    ])
  })
})

describe('listTags (integration)', () => {
  it('leaves out a tag used only on hidden forecasts and keeps one with no forecast yet', async () => {
    const user = await prisma.user.create({ data: { email: 'listtags@example.com', name: 'ListTags' } })
    const open = await prisma.tag.create({ data: { name: 'Open', slug: 'open' } })
    const hidden = await prisma.tag.create({ data: { name: 'Hidden', slug: 'hidden' } })
    await prisma.tag.create({ data: { name: 'Fresh', slug: 'fresh' } })
    const rows: Array<{ status: 'ACTIVE' | 'DRAFT' | 'PENDING_APPROVAL'; isPublic: boolean; tag: string }> = [
      { status: 'ACTIVE', isPublic: true, tag: open.id },
      { status: 'DRAFT', isPublic: true, tag: open.id },
      { status: 'DRAFT', isPublic: true, tag: hidden.id },
      { status: 'PENDING_APPROVAL', isPublic: true, tag: hidden.id },
      { status: 'ACTIVE', isPublic: false, tag: hidden.id },
    ]
    for (const [i, r] of rows.entries()) {
      await prisma.prediction.create({
        data: {
          claimText: `List tags ${i}`,
          authorId: user.id,
          status: r.status,
          isPublic: r.isPublic,
          outcomeType: 'BINARY',
          resolveByDatetime: new Date('2030-01-01'),
          shareToken: `list-tags-${i}-${Date.now()}`,
          tags: { connect: { id: r.tag } },
        },
      })
    }

    const tags = await listTags()
    expect(tags.map(({ slug, count }) => ({ slug, count }))).toEqual([
      { slug: 'open', count: 1 },
      { slug: 'fresh', count: 0 },
    ])
  })
})
