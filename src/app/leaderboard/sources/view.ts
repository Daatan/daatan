import type { SourceLeaderboardView } from '@/lib/services/sourceLeaderboard'

// Shared by the server page and the client component. It must not live in the 'use client'
// module: the server would import a client reference, and calling it throws (#2212).
export const VIEWS: readonly SourceLeaderboardView[] = ['outlets', 'authors']

export function parseView(raw: string | null | undefined): SourceLeaderboardView {
  return raw === 'authors' ? 'authors' : 'outlets'
}

/**
 * The topics the board offers (daatan#2615): only those that rank somebody in the open view. The
 * topic in the URL stays in the list even when it ranks nobody, so an old link, or a switch from
 * outlets to authors, still shows which topic is open.
 */
export function boardTopics<T extends { slug: string }>(
  tags: readonly T[],
  ranked: ReadonlySet<string>,
  selected: string | null,
): T[] {
  return tags.filter(t => ranked.has(t.slug) || t.slug === selected)
}
