import { NextResponse } from 'next/server'

interface Entry {
  count: number
  windowStart: number
  windowMs: number
}

// One store per server process, kept on globalThis: route handlers are bundled separately,
// and a key two routes share (the daily budgets in llm-budget.ts) must see one count, not
// one per bundle that happened to load this module.
const shared = globalThis as typeof globalThis & {
  __daatanRateLimit?: { store: Map<string, Entry>; lastEvict: number }
}
const state = (shared.__daatanRateLimit ??= { store: new Map<string, Entry>(), lastEvict: Date.now() })
const store = state.store

// Every 10 minutes, evict entries older than twice their own window to prevent
// unbounded growth (callers use windows from one minute to one day).
function maybeEvict() {
  const now = Date.now()
  if (now - state.lastEvict < 10 * 60_000) return
  state.lastEvict = now
  for (const [key, entry] of store.entries()) {
    if (now - entry.windowStart > entry.windowMs * 2) store.delete(key)
  }
}

export function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
): { allowed: boolean; remaining: number; resetAt: number } {
  const now = Date.now()
  maybeEvict()

  const entry = store.get(key)
  if (!entry || now - entry.windowStart >= windowMs) {
    store.set(key, { count: 1, windowStart: now, windowMs })
    return { allowed: true, remaining: maxRequests - 1, resetAt: now + windowMs }
  }

  if (entry.count >= maxRequests) {
    return { allowed: false, remaining: 0, resetAt: entry.windowStart + windowMs }
  }

  entry.count++
  return { allowed: true, remaining: maxRequests - entry.count, resetAt: entry.windowStart + windowMs }
}

export function rateLimitResponse(resetAt: number): NextResponse {
  const retryAfterSecs = Math.ceil((resetAt - Date.now()) / 1000)
  return NextResponse.json(
    { error: 'Rate limit exceeded. Try again later.' },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfterSecs),
        'X-RateLimit-Reset': String(Math.ceil(resetAt / 1000)),
      },
    },
  )
}

export { clientIp } from '@/lib/client-ip'

/** Forget one key's count, e.g. once the guarded action has succeeded. */
export function clearRateLimit(key: string): void {
  store.delete(key)
}

/** Clear all rate-limit state. For use in tests only. */
export function resetRateLimitStore(): void {
  store.clear()
}
