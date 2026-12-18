/**
 * Run `worker` over `items`, at most `concurrency` at a time, inside one time budget for the
 * whole run. Each call is told how many milliseconds are left. Once less than `minCallMs` is
 * left no new call starts: the remaining items come back as `notStarted`, so the caller can
 * report them instead of losing them.
 */
export async function runWithinBudget<T, R>(
  items: readonly T[],
  worker: (item: T, remainingMs: number) => Promise<R>,
  opts: { concurrency: number; budgetMs: number; minCallMs: number },
): Promise<{ results: R[]; notStarted: T[] }> {
  const deadline = Date.now() + opts.budgetMs
  const results: R[] = []
  const notStarted: T[] = []
  let next = 0

  const lane = async () => {
    while (next < items.length) {
      const item = items[next++]
      const remainingMs = deadline - Date.now()
      if (remainingMs < opts.minCallMs) notStarted.push(item)
      else results.push(await worker(item, remainingMs))
    }
  }

  await Promise.all(Array.from({ length: Math.min(opts.concurrency, items.length) }, lane))
  return { results, notStarted }
}
