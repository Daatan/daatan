import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../oracle', () => ({ getAuthorShadowLeaderboard: vi.fn() }))

import { getAuthorShadowLeaderboard } from '../oracle'
import { clearSharedAuthorBoards, getSharedAuthorBoard } from '../shared-author-board'

const fetchBoard = vi.mocked(getAuthorShadowLeaderboard)
const board = { count: 0, authors: [] }

describe('getSharedAuthorBoard (#2050)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clearSharedAuthorBoards()
    fetchBoard.mockReset()
    fetchBoard.mockResolvedValue(board)
  })
  afterEach(() => vi.useRealTimers())

  it('makes one call for concurrent and later views of the same board', async () => {
    await Promise.all([getSharedAuthorBoard(), getSharedAuthorBoard(), getSharedAuthorBoard()])
    expect(await getSharedAuthorBoard()).toBe(board)
    expect(fetchBoard).toHaveBeenCalledTimes(1)
  })

  it('fetches again after 5 minutes', async () => {
    await getSharedAuthorBoard()
    vi.advanceTimersByTime(5 * 60 * 1000 - 1)
    await getSharedAuthorBoard()
    expect(fetchBoard).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    await getSharedAuthorBoard()
    expect(fetchBoard).toHaveBeenCalledTimes(2)
  })

  it('keeps topics apart', async () => {
    await getSharedAuthorBoard()
    await getSharedAuthorBoard('economy')
    await getSharedAuthorBoard('economy')
    expect(fetchBoard.mock.calls).toEqual([[undefined, undefined], [undefined, 'economy']])
  })

  it('does not keep an unanswered or failed call', async () => {
    fetchBoard.mockResolvedValueOnce(null)
    expect(await getSharedAuthorBoard()).toBeNull()
    fetchBoard.mockRejectedValueOnce(new Error('boom'))
    await expect(getSharedAuthorBoard()).rejects.toThrow('boom')
    expect(await getSharedAuthorBoard()).toBe(board)
    expect(fetchBoard).toHaveBeenCalledTimes(3)
  })

  it('drops the oldest topic when full', async () => {
    for (let i = 0; i <= 100; i++) await getSharedAuthorBoard(`t${i}`)
    await getSharedAuthorBoard('t100')
    expect(fetchBoard).toHaveBeenCalledTimes(101)
    await getSharedAuthorBoard('t0')
    expect(fetchBoard).toHaveBeenCalledTimes(102)
  })
})
