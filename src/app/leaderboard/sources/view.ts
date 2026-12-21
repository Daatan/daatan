import type { SourceLeaderboardView } from '@/lib/services/sourceLeaderboard'

// Shared by the server page and the client component. It must not live in the 'use client'
// module: the server would import a client reference, and calling it throws (#2212).
export function parseView(raw: string | null | undefined): SourceLeaderboardView {
  return raw === 'authors' ? 'authors' : 'outlets'
}

/**
 * The topics the board offers (daatan#2615): only those with at least `min` resolved forecasts,
 * since a source needs `min` scored predictions in a topic to be ranked there. The topic in the
 * URL stays in the list even when thinner, so an old link still shows which topic is open.
 */
export function boardTopics<T extends { slug: string; resolved: number }>(
  tags: readonly T[],
  min: number,
  selected: string | null,
): T[] {
  return tags.filter(t => t.resolved >= min || t.slug === selected)
}
