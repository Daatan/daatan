import { beforeEach, describe, it, expect, vi } from 'vitest'

vi.mock('next/cache', () => ({ unstable_cache: <T,>(fn: T) => fn }))
vi.mock('../sourceLeaderboard', () => ({
  getSourceLeaderboard: vi.fn(),
  canonicalOutlet: (n: string) => (n === 'ynetnews.com' ? 'ynet.co.il' : n),
  authorKey: (n: string) => n.toLowerCase(),
}))
vi.mock('../leaderboard-cached', () => ({
  getCachedSourceLeaderboard: vi.fn(),
  SOURCE_LEADERBOARD_MIN_PREDICTIONS: 4,
}))

import { STANDARD_TAGS } from '@/lib/constants'
import { getCachedSourceLeaderboard } from '../leaderboard-cached'
import { getSourceLeaderboard, type SourceLeaderboardResult } from '../sourceLeaderboard'
import { authorTopicRecords, getTopicBoards, outletTopicRecords, rankedTopics, type TopicBoard } from '../sourceTopicBoards'

const outlet = (outletName: string, predictions: number) => ({
  id: outletName, outletName, skillConservative: 1, brierScore: 0.2, authorCount: 1, predictions, articles: 1,
})
const author = (a: string, outletName: string, predictions: number) => ({
  id: `${a}-${outletName}`, author: a, outletName, skillConservative: 1, brierScore: 0.2, predictions, articles: 1,
})

const boards: TopicBoard[] = [
  { slug: 'economy', name: 'Economy', outletRows: [outlet('ynet.co.il', 3)], authorRows: [author('Ann', 'ynet.co.il', 1)], available: true },
  { slug: 'conflict', name: 'Conflict', outletRows: [outlet('ynet.co.il', 23), outlet('jpost.com', 15)], authorRows: [author('ann', 'ynetnews.com', 9)], available: true },
  { slug: 'elections', name: 'Elections', outletRows: [], authorRows: [], available: true },
]

describe('topic records (#1917)', () => {
  it('lists only the topics the outlet has a record in, biggest sample first', () => {
    const rows = outletTopicRecords(boards, new Set(['ynet.co.il']))
    expect(rows.map(r => [r.slug, r.predictions])).toEqual([['conflict', 23], ['economy', 3]])
  })

  it('matches an author across spelling and outlet alias', () => {
    const rows = authorTopicRecords(boards, 'Ann', 'ynet.co.il')
    expect(rows.map(r => [r.slug, r.predictions])).toEqual([['conflict', 9], ['economy', 1]])
  })

  it('is empty when nothing matches', () => {
    expect(outletTopicRecords(boards, new Set(['walla.co.il']))).toEqual([])
  })
})

const result = (over: Partial<SourceLeaderboardResult> = {}): SourceLeaderboardResult => ({
  view: 'outlets', sortBy: 'skillConservative', minPredictions: 0, hiddenAuthors: 0, hiddenOutlets: 0,
  outletRows: [], authorRows: [], available: true, ...over,
})

beforeEach(() => {
  vi.mocked(getSourceLeaderboard).mockReset()
  vi.mocked(getCachedSourceLeaderboard).mockReset()
})

describe('getTopicBoards (#2050)', () => {
  it('makes one Oracul call per topic, at most 5 in flight', async () => {
    let inFlight = 0
    let peak = 0
    vi.mocked(getSourceLeaderboard).mockImplementation(async (_view, _sort, _min, tag) => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise(r => setTimeout(r, 1))
      inFlight--
      return result({ outletRows: [outlet(`${tag}.com`, 1)], authorRows: [author('Ann', `${tag}.com`, 1)] })
    })

    const boards = await getTopicBoards()

    expect(getSourceLeaderboard).toHaveBeenCalledTimes(STANDARD_TAGS.length)
    expect(peak).toBeLessThanOrEqual(5)
    expect(boards).toHaveLength(STANDARD_TAGS.length)
    expect(boards[0].outletRows[0].outletName).toBe(`${boards[0].slug}.com`)
    expect(boards[0].authorRows[0].outletName).toBe(`${boards[0].slug}.com`)
  })

  it('stops after a batch with no answers, and marks every topic unavailable', async () => {
    vi.mocked(getSourceLeaderboard).mockResolvedValue(result({ available: false }))

    const boards = await getTopicBoards()

    expect(getSourceLeaderboard).toHaveBeenCalledTimes(5)
    expect(boards).toHaveLength(STANDARD_TAGS.length)
    expect(boards.every(b => !b.available)).toBe(true)
  })
})

describe('rankedTopics (#2615)', () => {
  it('keeps, per view, only topics that rank somebody', async () => {
    vi.mocked(getSourceLeaderboard).mockImplementation(async (_view, _sort, _min, tag) =>
      tag === 'politics' ? result({ outletRows: [outlet('a.com', 9)], authorRows: [author('Ann', 'a.com', 4)] })
      : tag === 'economy' ? result({ outletRows: [outlet('a.com', 4)], authorRows: [author('Ann', 'a.com', 3)] })
      : result({ outletRows: [outlet('a.com', 3)] }))

    const ranked = await rankedTopics(['politics', 'economy', 'ai'])
    expect([...ranked.outlets]).toEqual(['politics', 'economy'])
    expect([...ranked.authors]).toEqual(['politics'])
    expect(getCachedSourceLeaderboard).not.toHaveBeenCalled()
  })

  it('looks up a topic outside the standard list once, for both views', async () => {
    vi.mocked(getSourceLeaderboard).mockResolvedValue(result())
    vi.mocked(getCachedSourceLeaderboard).mockImplementation(async (_view, _sort, tag) =>
      tag === 'chess' ? result({ outletRows: [outlet('chess.com', 9)], authorRows: [author('Ann', 'chess.com', 2)] }) : result())

    const ranked = await rankedTopics(['chess', 'nba'])
    expect([...ranked.outlets]).toEqual(['chess'])
    expect([...ranked.authors]).toEqual([])
    expect(vi.mocked(getCachedSourceLeaderboard).mock.calls).toEqual([
      ['outlets', 'skillConservative', 'chess'], ['outlets', 'skillConservative', 'nba'],
    ])
  })

  it('keeps every topic when the Oracul gives no answer', async () => {
    vi.mocked(getSourceLeaderboard).mockResolvedValue(result({ available: false }))
    vi.mocked(getCachedSourceLeaderboard).mockResolvedValue(result({ available: false }))

    const ranked = await rankedTopics(['politics', 'chess'])
    expect([...ranked.outlets].sort()).toEqual(['chess', 'politics'])
    expect([...ranked.authors].sort()).toEqual(['chess', 'politics'])
  })
})
