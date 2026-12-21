import { unstable_cache } from 'next/cache'
import { STANDARD_TAGS } from '@/lib/constants'
import { tagSlug } from '@/lib/utils/tag-slug'
import { getCachedSourceLeaderboard, SOURCE_LEADERBOARD_MIN_PREDICTIONS } from '@/lib/services/leaderboard-cached'
import {
  authorKey,
  canonicalOutlet,
  getSourceLeaderboard,
  type AuthorLeaderboardRow,
  type OutletLeaderboardRow,
  type SourceLeaderboardView,
} from '@/lib/services/sourceLeaderboard'

export interface TopicBoard {
  slug: string
  name: string
  outletRows: OutletLeaderboardRow[]
  authorRows: AuthorLeaderboardRow[]
  /** False when the Oracul gave no answer for this topic, so the empty rows mean "unknown". */
  available: boolean
}

export interface TopicRecord {
  slug: string
  name: string
  skillConservative: number
  brierScore: number
  predictions: number
}

// Topics fetched at once. The Oracul nginx allows a burst of 30 per IP (retro infra/nginx/oracle.conf),
// shared with every other daatan→Oracul call, so a refresh must stay well under it (daatan#2050).
const TOPIC_FETCH_CONCURRENCY = 5

/**
 * Every standard topic's board (daatan#1917). One Oracul call per topic, so cached: the shadow
 * boards move slowly and a profile page must not fan out ~20 requests per view. A single call
 * yields both views (getSourceLeaderboard returns outlet and author rows whatever `view` is).
 * When a whole batch gets no answer (the Oracul is down, or refusing us on its rate limit) the
 * rest are marked unavailable: no page waits out a timeout per batch, and we stop adding to the
 * burst. The cost is that source pages miss those topics' records until the next refresh.
 */
export const getTopicBoards = unstable_cache(
  async (): Promise<TopicBoard[]> => {
    const boards: TopicBoard[] = []
    let unanswered = false
    for (let i = 0; i < STANDARD_TAGS.length; i += TOPIC_FETCH_CONCURRENCY) {
      const batch = await Promise.all(
        STANDARD_TAGS.slice(i, i + TOPIC_FETCH_CONCURRENCY).map(async name => {
          const slug = tagSlug(name)
          if (unanswered) return { slug, name, outletRows: [], authorRows: [], available: false }
          const { outletRows, authorRows, available } = await getSourceLeaderboard('outlets', 'skillConservative', 0, slug)
          return { slug, name, outletRows, authorRows, available }
        }),
      )
      boards.push(...batch)
      unanswered = batch.every(b => !b.available)
    }
    return boards
  },
  ['source-topic-boards'],
  { revalidate: 300, tags: ['leaderboard-sources'] },
)

/**
 * Which of these topics rank somebody on the public board, per view (daatan#2615). Enough
 * resolved forecasts in a topic doesn't mean one source has enough of them: on 2026-12-21, 17
 * topics qualified but only 14 ranked an outlet and 7 an author. Standard topics are read from
 * the shared snapshot above; only the others cost a call, and one entry answers both views.
 * A topic whose board is unavailable stays in, so an unanswered call doesn't drop it.
 */
export async function rankedTopics(slugs: string[]): Promise<Record<SourceLeaderboardView, Set<string>>> {
  const snapshot = new Map((await getTopicBoards()).map(b => [b.slug, b]))
  const ranked = { outlets: new Set<string>(), authors: new Set<string>() }
  const isRanked = (r: { predictions: number }) => r.predictions >= SOURCE_LEADERBOARD_MIN_PREDICTIONS
  for (let i = 0; i < slugs.length; i += TOPIC_FETCH_CONCURRENCY) {
    await Promise.all(
      slugs.slice(i, i + TOPIC_FETCH_CONCURRENCY).map(async slug => {
        const board = snapshot.get(slug) ?? (await getCachedSourceLeaderboard('outlets', 'skillConservative', slug))
        if (!board.available || board.outletRows.some(isRanked)) ranked.outlets.add(slug)
        if (!board.available || board.authorRows.some(isRanked)) ranked.authors.add(slug)
      }),
    )
  }
  return ranked
}

const byPredictions = (a: TopicRecord, b: TopicRecord) => b.predictions - a.predictions || a.name.localeCompare(b.name)

/** The outlet's record in each topic it has one in, biggest sample first. */
export function outletTopicRecords(boards: TopicBoard[], outletKeys: Set<string | null>): TopicRecord[] {
  return boards
    .flatMap(b => {
      const row = b.outletRows.find(r => outletKeys.has(canonicalOutlet(r.outletName)))
      return row ? [{ slug: b.slug, name: b.name, skillConservative: row.skillConservative, brierScore: row.brierScore, predictions: row.predictions }] : []
    })
    .sort(byPredictions)
}

/** The author's record (at this outlet) in each topic it has one in, biggest sample first. */
export function authorTopicRecords(boards: TopicBoard[], author: string, outlet: string): TopicRecord[] {
  return boards
    .flatMap(b => {
      const row = b.authorRows.find(
        r => authorKey(r.author) === authorKey(author) && canonicalOutlet(r.outletName) === canonicalOutlet(outlet),
      )
      return row ? [{ slug: b.slug, name: b.name, skillConservative: row.skillConservative, brierScore: row.brierScore, predictions: row.predictions }] : []
    })
    .sort(byPredictions)
}
