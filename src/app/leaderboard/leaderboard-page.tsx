import type { Metadata } from 'next'
import { unstable_cache } from 'next/cache'
import { getTranslations } from 'next-intl/server'
import { getLeaderboard } from '@/lib/services/leaderboard'
import { getCachedLeaderboard } from '@/lib/services/leaderboard-cached'
import { listTags } from '@/lib/services/tag'
import { JsonLd } from '@/components/JsonLd'
import { getAppUrl } from '@/lib/branding'
import { localeAlternates } from '@/lib/locale-alternates'
import { ogLocale } from '@/lib/og-locale'
import LeaderboardClient from './LeaderboardClient'
import { FETCH_LIMIT, INITIAL_SORT } from './sort'

/** The user board, shared by /leaderboard (locale 'en') and /he|ru|eo/leaderboard (daatan#2213). */

export interface LeaderboardPageProps {
  searchParams: Promise<{ tag?: string }>
}

export async function leaderboardMetadata(locale: string): Promise<Metadata> {
  const t = await getTranslations({ locale, namespace: 'leaderboard' })
  const alternates = localeAlternates('/leaderboard', locale)
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates,
    openGraph: { url: alternates.canonical, type: 'website', locale: ogLocale(locale) },
  }
}

// Top 10 by ELO moves slowly; 5min TTL is plenty fresh and avoids a DB
// hit on every leaderboard request.
const fetchTopUsersForJsonLd = unstable_cache(
  async () => (await getLeaderboard(10, 'elo')) ?? [],
  ['leaderboard-jsonld-top10-elo'],
  { revalidate: 300, tags: ['leaderboard'] },
)

export async function LeaderboardJsonLd({ locale }: { locale: string }) {
  let topUsers: Array<{ id: string; name: string | null; username: string | null }> = []
  try {
    topUsers = await fetchTopUsersForJsonLd()
  } catch {
    topUsers = []
  }
  const t = await getTranslations({ locale, namespace: 'leaderboard' })

  return (
    <JsonLd
      data={{
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        name: t('jsonLdName'),
        description: t('jsonLdDescription'),
        numberOfItems: topUsers.length,
        itemListElement: topUsers.map((u, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          url: `${getAppUrl()}/profile/${u.username ?? u.id}`,
          name: u.name ?? u.username ?? t('anonymous'),
        })),
      }}
    />
  )
}

// Server-rendered so crawlers see the ranked table and profile links, not a spinner (#2212).
export async function LeaderboardPageView({ searchParams }: LeaderboardPageProps, locale: string) {
  const { tag } = await searchParams
  const tags = await listTags()
  // Only known slugs reach the cached compute: each distinct ?tag= is its own cache entry,
  // and this page, unlike /api/, is open to crawlers and not rate-limited.
  const initialTag = tags.some(t => t.slug === tag) ? tag! : null
  const users = await getCachedLeaderboard(Number(FETCH_LIMIT), INITIAL_SORT, initialTag ?? undefined)
  return (
    <LeaderboardClient
      initialUsers={users ?? []}
      initialTags={tags.map(({ name, slug }) => ({ name, slug }))}
      initialTag={initialTag}
      locale={locale}
    />
  )
}
