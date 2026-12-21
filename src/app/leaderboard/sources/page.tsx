import { getCachedSourceLeaderboard, SOURCE_LEADERBOARD_MIN_PREDICTIONS } from '@/lib/services/leaderboard-cached'
import { rankedTopics } from '@/lib/services/sourceTopicBoards'
import { listTagsByResolved } from '@/lib/services/tag'
import SourceLeaderboardClient from './SourceLeaderboardClient'
import { boardTopics, parseView, VIEWS } from './view'

// Server-rendered so crawlers see the ranked outlets/authors and their links (#2212).
export default async function SourceLeaderboardPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; tag?: string }>
}) {
  const sp = await searchParams
  const view = parseView(sp.view)
  const tags = await listTagsByResolved()
  // Known slugs only — see the same guard in ../page.tsx.
  const tag = tags.some(t => t.slug === sp.tag) ? sp.tag! : null
  // Below the floor in resolved forecasts nobody can be ranked, so those topics need no lookup.
  const candidates = tags.filter(t => t.resolved >= SOURCE_LEADERBOARD_MIN_PREDICTIONS).map(t => t.slug)
  const [board, ranked] = await Promise.all([
    getCachedSourceLeaderboard(view, 'skillConservative', tag),
    rankedTopics(candidates),
  ])
  const topics = boardTopics(tags, ranked[view], tag)
  return (
    <SourceLeaderboardClient
      authorRows={board.authorRows ?? []}
      outletRows={board.outletRows ?? []}
      hidden={{ authors: board.hiddenAuthors ?? 0, outlets: board.hiddenOutlets ?? 0, min: board.minPredictions ?? 0 }}
      tags={topics.map(({ name, slug }) => ({ name, slug }))}
      tagViews={VIEWS.filter(v => tag !== null && ranked[v].has(tag))}
    />
  )
}
