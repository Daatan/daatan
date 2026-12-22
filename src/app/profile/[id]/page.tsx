import { notFound, permanentRedirect, redirect } from 'next/navigation'
import type { Metadata } from 'next'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { UserProfileView } from '@/components/profile/UserProfileView'
import { buildProfileUrl } from '@/components/profile/profile-url'
import { loadProfileScores, loadProfileTab } from '@/lib/services/profile'
import type { ProfileTab } from '@/lib/services/profile'
import { JsonLd } from '@/components/JsonLd'
import { getAppUrl } from '@/lib/branding'
import { isDaatanAccount } from '@/lib/daatan-account'
import { publishedForecastWhere } from '@/lib/forecast-visibility'


const VALID_TABS: ProfileTab[] = ['created', 'participated', 'resolved']

// Users without a username are still reachable by id (the lookup matches either), so the
// id is their canonical path — `/profile/${username}` alone yielded `/profile/null` (#2052).
function profileUrl(user: { id: string; username: string | null }): string {
  return `${getAppUrl()}/profile/${user.username ?? user.id}`
}

type ProfileSearchParams = { tag?: string; tab?: string; page?: string }

interface ProfilePageProps {
  params: Promise<{ id: string }>
  searchParams: Promise<ProfileSearchParams>
}

function parseProfileQuery({ tag, tab, page }: ProfileSearchParams) {
  return {
    selectedTag: tag || null,
    tab: VALID_TABS.includes(tab as ProfileTab) ? (tab as ProfileTab) : 'created',
    page: Math.max(1, parseInt(page ?? '1', 10) || 1),
  }
}

/** The profile's forecast and commitment counts, over forecasts an anonymous visitor may view: what the profile lists. */
function publicProfileCounts() {
  const published = publishedForecastWhere()
  return {
    select: {
      predictions: { where: published },
      commitments: { where: { prediction: published } },
    },
  }
}

export async function generateMetadata({ params, searchParams }: ProfilePageProps): Promise<Metadata> {
  const { id } = await params
  const { selectedTag, tab, page } = parseProfileQuery(await searchParams)
  const user = await prisma.user.findFirst({
    where: { OR: [{ id }, { username: id }] },
    select: {
      id: true,
      name: true,
      username: true,
      isPublic: true,
      _count: publicProfileCounts(),
    },
  })

  // A non-public profile reads as an unknown one: the page is a 404 and the name stays out of the title.
  if (!user?.isPublic) {
    return { title: 'User Not Found', robots: { index: false } }
  }

  const hasContent = user._count.predictions > 0 || user._count.commitments > 0
  // Bare: the root layout's `%s | DAATAN` template adds the brand (#2059).
  const title = user.username
    ? `${user.name} (@${user.username}) — Forecast Track Record`
    : `${user.name} — Forecast Track Record`
  const description = `Check out ${user.name}'s prediction track record on DAATAN.`
  const url = profileUrl(user)
  // A tab, topic or later page of the profile. Google ignored a canonical to the bare profile and
  // indexed these instead of it, so they are noindexed (daatan#2379). No canonical then: paired
  // with a noindex it could take the bare profile out of the index too.
  const isFilteredView = selectedTag !== null || tab !== 'created' || page > 1

  return {
    title,
    description,
    // null, not absent: otherwise the root layout's homepage hreflang links are inherited.
    alternates: isFilteredView ? null : { canonical: url },
    openGraph: {
      title: `${title} | DAATAN`,
      description,
      type: 'profile',
      url,
    },
    twitter: { card: 'summary_large_image', title: `${title} | DAATAN`, description },
    ...(!hasContent || isFilteredView ? { robots: { index: false, follow: true } } : {}),
  }
}

export default async function PublicProfilePage({ params, searchParams }: ProfilePageProps) {
  const { id } = await params
  const { selectedTag, tab, page } = parseProfileQuery(await searchParams)

  // Outside loadPublicProfile's try/catch: redirect() throws internally
  const [session, target] = await Promise.all([
    auth(),
    prisma.user.findFirst({
      where: { OR: [{ id }, { username: id }] },
      select: { id: true, username: true, isPublic: true },
    }),
  ])
  const hrefOn = (path: string) => buildProfileUrl(path, { tab, tag: selectedTag, page }, new URLSearchParams())
  if (target && session?.user?.id === target.id) {
    redirect(hrefOn('/profile'))
  }
  // Before the redirect below, which would give away the username behind an id.
  if (!target?.isPublic) {
    notFound()
  }
  // One URL per profile (daatan#2379): the id URL moves to the username one.
  if (target.username && id !== target.username) {
    permanentRedirect(hrefOn(`/profile/${target.username}`))
  }

  const { user, userTags, scores, tabData, personJsonLd, breadcrumbJsonLd } = await loadPublicProfile({ id, selectedTag, tab, page })

  return (
    <>
      <JsonLd data={personJsonLd} />
      <JsonLd data={breadcrumbJsonLd} />
      <UserProfileView
        user={user}
        userTags={userTags}
        selectedTag={selectedTag}
        isOwnProfile={false}
        scores={scores}
        tabData={tabData}
      />
    </>
  )
}

async function loadPublicProfile({ id, selectedTag, tab, page }: { id: string; selectedTag: string | null; tab: ProfileTab; page: number }) {
  try {
    const user = await prisma.user.findFirst({
      where: { OR: [{ id }, { username: id }] },
      select: {
        id: true,
        name: true,
        image: true,
        username: true,
        role: true,
        website: true,
        twitterHandle: true,
        rs: true,
        mu: true,
        sigma: true,
        eloRating: true,
        createdAt: true,
        _count: publicProfileCounts(),
      },
    })

    if (!user) {
      notFound()
    }

    const committed = { ...publishedForecastWhere(), commitments: { some: { userId: user.id } } }
    const userTagsRaw = await prisma.tag.findMany({
      where: { predictions: { some: committed } },
      select: {
        name: true,
        slug: true,
        _count: { select: { predictions: { where: committed } } },
      },
    })
    const userTags = userTagsRaw
      .sort((a, b) => b._count.predictions - a._count.predictions)
      .map(({ name, slug, _count }) => ({ name, slug, count: _count.predictions }))

    const [scores, tabData] = await Promise.all([
      loadProfileScores({ userId: user.id, selectedTag }),
      loadProfileTab({ userId: user.id, isPublic: true, selectedTag, tab, page }),
    ])

    const appUrl = getAppUrl()
    const url = profileUrl(user)
    const personJsonLd = {
      '@context': 'https://schema.org',
      '@type': isDaatanAccount(user) ? 'Organization' : 'Person',
      name: user.name,
      ...(user.username && { identifier: `@${user.username}` }),
      url,
      ...(user.image && { image: user.image }),
      ...(user.website && { sameAs: [user.website] }),
    }

    const breadcrumbJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: appUrl },
        {
          '@type': 'ListItem',
          position: 2,
          name: user.name ?? user.username,
          item: url,
        },
      ],
    }

    return { user, userTags, scores, tabData, personJsonLd, breadcrumbJsonLd }
  } catch (error) {
    createLogger('public-profile').error({ err: error, userId: id }, 'Public profile page error')
    notFound()
  }
}
