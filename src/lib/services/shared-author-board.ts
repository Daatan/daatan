import { getAuthorShadowLeaderboard, type OracleAuthorShadowResponse } from '@/lib/services/oracle'

const TTL_MS = 5 * 60 * 1000
// `?tag=` comes from the URL, so the number of keys is bounded.
const MAX_BOARDS = 100

const boards = new Map<string, { expiresAt: number; board: Promise<OracleAuthorShadowResponse | null> }>()

/**
 * The Oracul's author board, one fetch per topic shared by every page for 5 minutes (daatan#2050).
 * Author, source and forecast pages each need the whole board; when every view fetched its own, a
 * crawler on /authors used up the Oracul's per-IP rate limit and creation estimates got 429.
 *
 * Kept in memory, not in `unstable_cache`: that one skips its lookup inside another `unstable_cache`,
 * which is where the boards call this, and it would store a failed fetch for the full 5 minutes.
 * A failed fetch (null) is shared only while in flight. Callers must not mutate the result.
 */
export function getSharedAuthorBoard(tag?: string): Promise<OracleAuthorShadowResponse | null> {
  const key = tag ?? ''
  const now = Date.now()
  const hit = boards.get(key)
  if (hit && hit.expiresAt > now) return hit.board

  for (const [k, v] of boards) if (v.expiresAt <= now) boards.delete(k)
  if (boards.size >= MAX_BOARDS) boards.delete(boards.keys().next().value as string)

  const entry = { expiresAt: now + TTL_MS, board: getAuthorShadowLeaderboard(undefined, tag) }
  boards.set(key, entry)
  const forget = () => {
    if (boards.get(key) === entry) boards.delete(key)
  }
  entry.board.then(data => {
    if (data === null) forget()
  }, forget)
  return entry.board
}

/** For tests. */
export function clearSharedAuthorBoards(): void {
  boards.clear()
}
