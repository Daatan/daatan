import { prisma } from '@/lib/prisma'
import { tagSlug } from '@/lib/utils/tag-slug'
import { normalizeForecastTags } from '@/lib/forecast-tags'
import { publishedForecastWhere } from '@/lib/forecast-visibility'

/**
 * Every tag, with its count of forecasts an anonymous visitor may view, most used first, then by name.
 * Prisma can't order by a filtered relation count, so the count order is applied here (a stable sort
 * over the name order).
 */
export const listTags = async () => {
  const tags = await prisma.tag.findMany({
    // A tag used only on drafts, pending or unlisted forecasts would name a hidden forecast's
    // topic, so it is left out. A tag with no forecast at all (just created) still lists.
    where: { OR: [{ predictions: { some: publishedForecastWhere() } }, { predictions: { none: {} } }] },
    select: {
      id: true,
      name: true,
      slug: true,
      createdAt: true,
      _count: { select: { predictions: { where: publishedForecastWhere() } } },
    },
    orderBy: { name: 'asc' },
  })
  return tags
    .map(tag => ({
      id: tag.id,
      name: tag.name,
      slug: tag.slug,
      count: tag._count.predictions,
    }))
    .sort((a, b) => b.count - a.count)
}

/** A resolved forecast with a known outcome: the only kind a source is scored on. */
const SCORED_STATUSES = ['RESOLVED_CORRECT', 'RESOLVED_WRONG'] as const

/**
 * Every tag, with its count of resolved forecasts an anonymous visitor may view, most first.
 * The sources board only considers topics where this reaches its floor (daatan#2615): a source is
 * ranked on its resolved forecasts, so in a topic with fewer there is nobody to rank.
 */
export const listTagsByResolved = async () => {
  const tags = await prisma.tag.findMany({
    select: {
      name: true,
      slug: true,
      _count: {
        select: { predictions: { where: { AND: [publishedForecastWhere(), { status: { in: [...SCORED_STATUSES] } }] } } },
      },
    },
    orderBy: { name: 'asc' },
  })
  return tags
    .map(tag => ({ name: tag.name, slug: tag.slug, resolved: tag._count.predictions }))
    .sort((a, b) => b.resolved - a.resolved)
}

/** The tag, with its count of forecasts an anonymous visitor may view. */
export const getTagBySlug = async (slug: string) => {
  const tag = await prisma.tag.findUnique({
    where: { slug },
    select: { id: true, name: true, slug: true, _count: { select: { predictions: { where: publishedForecastWhere() } } } },
  })
  if (!tag) return null
  return { id: tag.id, name: tag.name, slug: tag.slug, count: tag._count.predictions }
}

/**
 * Which of a tag's predictions the tag page shows (public + active). The sitemap lists a tag
 * only if it has one of these, so it never submits an empty, noindexed tag page (daatan#2028).
 * Narrower than the shared visibility rule (forecast-visibility.ts) on purpose: ACTIVE only.
 */
export const VISIBLE_TAG_PREDICTION_WHERE = { status: 'ACTIVE', isPublic: true } as const

/**
 * A tag page listing fewer visible forecasts than this is noindexed and left out of the sitemap.
 * Google was dropping these one- and two-forecast pages as thin anyway (daatan#2379).
 */
export const MIN_INDEXABLE_TAG_FORECASTS = 3

/** Count of a tag's predictions currently visible on the tag page. */
export const getVisibleTagPredictionCount = async (tagId: string) => {
  return prisma.prediction.count({
    where: { ...VISIBLE_TAG_PREDICTION_WHERE, tags: { some: { id: tagId } } },
  })
}

export const createTag = async (name: string) => {
  const slug = tagSlug(name)

  const existing = await prisma.tag.findFirst({ where: { OR: [{ slug }, { name: name.trim() }] } })
  if (existing) {
    return { ok: false as const, error: 'Tag with this name already exists', status: 409 }
  }

  const tag = await prisma.tag.create({ data: { name: name.trim(), slug } })
  return {
    ok: true as const,
    data: { id: tag.id, name: tag.name, slug: tag.slug },
    status: 201,
  }
}

/**
 * `connectOrCreate` entries for a forecast's tags. A tag that already exists is matched
 * by name first and keeps its stored slug: name is unique too, so a row whose slug was
 * computed differently (before tagSlug, daatan#1794) would otherwise fail the create.
 */
export const tagConnectOrCreate = async (rawTags: readonly unknown[] | null | undefined) => {
  const names = normalizeForecastTags(rawTags)
  if (names.length === 0) return []
  const existing = await prisma.tag.findMany({
    where: { name: { in: names } },
    select: { name: true, slug: true },
  })
  const slugByName = new Map(existing.map(t => [t.name, t.slug]))
  return names.map(name => {
    const slug = slugByName.get(name) ?? tagSlug(name)
    return { where: { slug }, create: { name, slug } }
  })
}
