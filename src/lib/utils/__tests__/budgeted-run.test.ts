import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithinBudget } from '@/lib/utils/budgeted-run'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('runWithinBudget', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('never runs more than `concurrency` calls at once, runs them all, and keeps their order', async () => {
    let running = 0
    let most = 0
    const run = runWithinBudget(
      [1, 2, 3, 4, 5],
      async (n) => {
        most = Math.max(most, ++running)
        await sleep((6 - n) * 1_000) // later items finish first
        running--
        return n * 10
      },
      { concurrency: 2, budgetMs: 100_000, minCallMs: 20_000 },
    )
    await vi.runAllTimersAsync()

    const { results, notStarted } = await run
    expect(most).toBe(2)
    expect(results).toEqual([10, 20, 30, 40, 50])
    expect(notStarted).toEqual([])
  })

  it('tells each call the time left and starts none when too little is left', async () => {
    const left: number[] = []
    const run = runWithinBudget(
      ['a', 'b', 'c', 'd'],
      async (item, remainingMs) => {
        left.push(remainingMs)
        await sleep(45_000)
        return item
      },
      { concurrency: 1, budgetMs: 100_000, minCallMs: 20_000 },
    )
    await vi.runAllTimersAsync()

    const { results, notStarted } = await run
    expect(left).toEqual([100_000, 55_000])
    expect(results).toEqual(['a', 'b'])
    expect(notStarted).toEqual(['c', 'd'])
  })

  it('returns empty lists for no items', async () => {
    const worker = vi.fn()
    expect(await runWithinBudget([], worker, { concurrency: 2, budgetMs: 1, minCallMs: 1 })).toEqual({
      results: [],
      notStarted: [],
    })
    expect(worker).not.toHaveBeenCalled()
  })
})
