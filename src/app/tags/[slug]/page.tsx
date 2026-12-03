import { notFound } from 'next/navigation'
import type { Metadata } from 'next'
import { getTagBySlug, getVisibleTagPredictionCount, MIN_INDEXABLE_TAG_FORECASTS, VISIBLE_TAG_PREDICTION_WHERE } from '@/lib/services/tag'
import { listForecasts, enrichPredictions } from '@/lib/services/forecast'
import { getAppUrl } from '@/lib/branding'
import { JsonLd } from '@/components/JsonLd'
import { pageHref, parsePageParam } from '@/components/ui/PaginationLinks'
import TagFeed from './TagFeed'


const PAGE_LIMIT = 20

interface Props {
  params: Promise<{ slug: string }>
  searchParams: Promise<{ page?: string | string[] }>
}

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { slug } = await params
  const page = parsePageParam((await searchParams).page)
  const tag = await getTagBySlug(slug)

  // Slug unknown, or no forecast an anonymous visitor may view — page body 404s either way.
  if (!tag || tag.count === 0) {
    return { title: 'Tag Not Found', robots: { index: false, follow: false } }
  }

  const total = await getVisibleTagPredictionCount(tag.id)
  // Bare: the root layout's `%s | DAATAN` template adds the brand (it was doubled, #2059).
  const title = page > 1 ? `${tag.name} forecasts — Page ${page}` : `${tag.name} forecasts`
  const description = total > 0
    ? `Browse ${total} community forecast${total === 1 ? '' : 's'} tagged "${tag.name}" on Daatan.`
    : `Forecasts tagged "${tag.name}" on Daatan.`
  // Each ?page=N self-canonicals, like /forecasts (daatan#2449); page 1 and junk values keep the
  // bare URL.
  const url = pageHref(`${getAppUrl()}/tags/${tag.slug}`, page)

  return {
    title,
    description,
    // Too few visible forecasts to be worth indexing (daatan#2379); none at all is a transient
    // state, not a dead tag. Either way the URL stays alive. A non-empty thin page stays
    // followable, so its forecast links still count.
    ...(total < MIN_INDEXABLE_TAG_FORECASTS ? { robots: { index: false, follow: total > 0 } } : {}),
    alternates: { canonical: url },
    openGraph: { title: `${title} | DAATAN`, description, url, type: 'website' },
  }
}

export default async function TagPage({ params, searchParams }: Props) {
  const { slug } = await params
  const page = parsePageParam((await searchParams).page)

  const tag = await getTagBySlug(slug)

  // Tag doesn't exist, or has no forecast an anonymous visitor may view — 404 rather
  // than an empty shell page, to avoid an unbounded set of indexable-shaped empty URLs.
  if (!tag || tag.count === 0) notFound()

  const { predictions, total } = await listForecasts({
    where: { ...VISIBLE_TAG_PREDICTION_WHERE, tags: { some: { id: tag.id } } },
    orderBy: { createdAt: 'desc' },
    page,
    limit: PAGE_LIMIT,
    isCuSort: false,
    sortOrder: 'desc',
  })
  // A page past the end would be an indexable-shaped empty URL now that it self-canonicals.
  if (page > 1 && (page - 1) * PAGE_LIMIT >= total) notFound()

  const initialPredictions = enrichPredictions(predictions, {
    page,
    limit: PAGE_LIMIT,
    sortOrder: 'desc',
    isCuSort: false,
  })

  const appUrl = getAppUrl()
  const url = `${appUrl}/tags/${tag.slug}`
  const breadcrumbJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: appUrl },
      { '@type': 'ListItem', position: 2, name: 'Forecasts', item: `${appUrl}/forecasts` },
      { '@type': 'ListItem', position: 3, name: tag.name, item: url },
    ],
  }

  return (
    <>
      <JsonLd data={breadcrumbJsonLd} />
      <TagFeed tag={tag} predictions={initialPredictions} total={total} page={page} limit={PAGE_LIMIT} />
    </>
  )
}
