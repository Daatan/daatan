import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { checkRateLimit, clearRateLimit, resetRateLimitStore } from '@/lib/rate-limit'

describe('checkRateLimit', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetRateLimitStore()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('allows up to the limit within a window, then blocks', () => {
    expect(checkRateLimit('k', 2, 60_000).allowed).toBe(true)
    expect(checkRateLimit('k', 2, 60_000).allowed).toBe(true)
    expect(checkRateLimit('k', 2, 60_000).allowed).toBe(false)
  })

  it('clearRateLimit forgets one key only', () => {
    checkRateLimit('a', 1, 60_000)
    checkRateLimit('b', 1, 60_000)
    clearRateLimit('a')

    expect(checkRateLimit('a', 1, 60_000).allowed).toBe(true)
    expect(checkRateLimit('b', 1, 60_000).allowed).toBe(false)
  })

  it('evicts each entry by its own window, not the caller’s', () => {
    const longWindow = 30 * 60_000
    checkRateLimit('long', 1, longWindow)
    vi.advanceTimersByTime(11 * 60_000)

    checkRateLimit('short', 1, 60_000)

    expect(checkRateLimit('long', 1, longWindow).allowed).toBe(false)
  })
})
