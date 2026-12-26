import { notFound } from 'next/navigation'
import type { Metadata } from 'next'
import { getTagBySlug, getVisibleTagPredictionCount, MIN_INDEXABLE_TAG_FORECASTS, VISIBLE_TAG_PREDICTION_WHERE } from '@/lib/services/tag'
import { listForecasts, enrichPredictions } from '@/lib/services/forecast'
import { getAppUrl } from '@/lib/branding'
import { JsonLd } from '@/components/JsonLd'
import { parsePageParam } from '@/components/ui/PaginationLinks'
import { localeHref } from '@/lib/forecast-href'
import { localeAlternates } from '@/lib/locale-alternates'
import { getTopicLabel } from '@/lib/topic-label'
import { getTranslations } from 'next-intl/server'
import TagFeed from './TagFeed'

/** The tag page, shared by /tags/<slug> (locale 'en') and /he|ru|eo/tags/<slug> (daatan#2213). */

const PAGE_LIMIT = 20

export interface TagPageProps {
  params: Promise<{ slug: string }>
  searchParams: Promise<{ page?: string | string[] }>
}

export async function tagMetadata({ params, searchParams }: TagPageProps, locale: string): Promise<Metadata> {
  const { slug } = await params
  const page = parsePageParam((await searchParams).page)
  const tag = await getTagBySlug(slug)

  // Slug unknown, or no forecast an anonymous visitor may view — page body 404s either way.
  if (!tag || tag.count === 0) {
    return { title: 'Tag Not Found', robots: { index: false, follow: false } }
  }

  const [total, t, label] = await Promise.all([
    getVisibleTagPredictionCount(tag.id),
    getTranslations({ locale, namespace: 'tagPage' }),
    getTopicLabel(locale),
  ])
  // English keeps the stored tag name, as it always has.
  const name = locale === 'en' ? tag.name : label(tag.name)
  // Bare: the root layout's `%s | DAATAN` template adds the brand (it was doubled, #2059).
  const title = page > 1 ? t('titlePage', { name, page }) : t('title', { name })
  const description = t('description', { name, count: total })
  const indexable = total >= MIN_INDEXABLE_TAG_FORECASTS
  // Each ?page=N self-canonicals, like /forecasts (daatan#2449); page 1 and junk values keep the
  // bare URL.
  const { canonical, languages } = localeAlternates(`/tags/${tag.slug}`, locale, page)

  return {
    title,
    description,
    // Too few visible forecasts to be worth indexing (daatan#2379); none at all is a transient
    // state, not a dead tag. Either way the URL stays alive. A non-empty thin page stays
    // followable, so its forecast links still count.
    ...(indexable ? {} : { robots: { index: false, follow: total > 0 } }),
    // A noindexed page declares no language alternates.
    alternates: indexable ? { canonical, languages } : { canonical },
    openGraph: { title: `${title} | DAATAN`, description, url: canonical, type: 'website' },
  }
}

export async function TagPageView({ params, searchParams }: TagPageProps, locale: string) {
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

  const [t, label] = await Promise.all([getTranslations({ locale, namespace: 'tagPage' }), getTopicLabel(locale)])
  const name = locale === 'en' ? tag.name : label(tag.name)
  const appUrl = getAppUrl()
  const breadcrumbJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: t('home'), item: locale === 'en' ? appUrl : `${appUrl}/${locale}` },
      { '@type': 'ListItem', position: 2, name: t('forecasts'), item: `${appUrl}${localeHref('/forecasts', locale)}` },
      { '@type': 'ListItem', position: 3, name, item: `${appUrl}${localeHref(`/tags/${tag.slug}`, locale)}` },
    ],
  }

  return (
    <>
      <JsonLd data={breadcrumbJsonLd} />
      <TagFeed tag={{ name, slug: tag.slug }} locale={locale} predictions={initialPredictions} total={total} page={page} limit={PAGE_LIMIT} />
    </>
  )
}
