import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const { notifyLlmBudgetExhausted } = vi.hoisted(() => ({ notifyLlmBudgetExhausted: vi.fn() }))
vi.mock('@/lib/services/telegram', () => ({ notifyLlmBudgetExhausted }))

import {
  takeLlmBudget,
  resetLlmBudgetAlerts,
  budgetCallerForUser,
  LLM_DAILY_BUDGET,
  LLM_BUDGET_WINDOW_MS,
  type LlmBudgetCaller,
} from '@/lib/llm-budget'
import { checkRateLimit, resetRateLimitStore } from '@/lib/rate-limit'

const { site, perCaller } = LLM_DAILY_BUDGET.context
const user = (n: number): LlmBudgetCaller => budgetCallerForUser({ id: `u${n}`, role: 'USER' })
const admin = budgetCallerForUser({ id: 'admin', role: 'ADMIN' })

/** Spend a caller's whole daily share; every call must be allowed. */
const spendShare = (caller: LlmBudgetCaller) => {
  for (let i = 0; i < perCaller; i++) expect(takeLlmBudget('context', caller).allowed).toBe(true)
}
/** Use up the site budget with as many full-share callers as it takes. */
const drainSite = (from = 0) => {
  for (let n = from; n < from + site / perCaller; n++) spendShare(user(n))
}

describe('takeLlmBudget', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetRateLimitStore()
    resetLlmBudgetAlerts()
    notifyLlmBudgetExhausted.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('gives every family a per-caller share that takes 10 or more callers to empty the site budget', () => {
    for (const { site: s, perCaller: p } of Object.values(LLM_DAILY_BUDGET)) {
      expect(s / p).toBeGreaterThanOrEqual(10)
    }
  })

  it('stops one caller at its daily share and leaves the family open for the next', () => {
    spendShare(user(1))

    const refused = takeLlmBudget('context', user(1))
    expect(refused.allowed).toBe(false)
    if (refused.allowed) return
    expect(refused.response.status).toBe(429)
    expect(Number(refused.response.headers.get('Retry-After'))).toBe(LLM_BUDGET_WINDOW_MS / 1000)
    expect(notifyLlmBudgetExhausted).not.toHaveBeenCalled()

    expect(takeLlmBudget('context', user(2)).allowed).toBe(true)
  })

  it('refuses everyone once enough callers have used up the site budget, and alerts once', () => {
    drainSite()

    expect(takeLlmBudget('context', user(999)).allowed).toBe(false)
    expect(takeLlmBudget('context', user(998)).allowed).toBe(false)
    expect(notifyLlmBudgetExhausted).toHaveBeenCalledTimes(1)
    expect(notifyLlmBudgetExhausted).toHaveBeenCalledWith('context', site, expect.any(Number))
  })

  it('never refuses staff, beyond a share or with the site budget used up', () => {
    drainSite()
    expect(takeLlmBudget('context', user(999)).allowed).toBe(false)
    for (let i = 0; i < perCaller * 3; i++) expect(takeLlmBudget('context', admin).allowed).toBe(true)
  })

  it('counts staff calls towards the site budget', () => {
    for (let i = 0; i < perCaller * 3; i++) takeLlmBudget('context', admin)
    // The probe takes one unit itself.
    expect(checkRateLimit('llm-budget:context', site, LLM_BUDGET_WINDOW_MS).remaining).toBe(site - perCaller * 3 - 1)
  })

  it('counts every family on its own', () => {
    drainSite()
    expect(takeLlmBudget('context', user(999)).allowed).toBe(false)
    expect(takeLlmBudget('forecast-create', user(999)).allowed).toBe(true)
  })

  it('opens again when the window ends, and alerts again when the next window runs out', () => {
    drainSite()
    expect(takeLlmBudget('context', user(999)).allowed).toBe(false)

    vi.advanceTimersByTime(LLM_BUDGET_WINDOW_MS)
    drainSite(1000) // every call allowed: the budget opened again
    expect(takeLlmBudget('context', user(998)).allowed).toBe(false)
    expect(notifyLlmBudgetExhausted).toHaveBeenCalledTimes(2)
  })

  it('shares one count across separately loaded copies of the limiter', async () => {
    // Route handlers are bundled apart; the budget only works if they see the same store.
    checkRateLimit('shared-key', 2, 60_000)
    vi.resetModules()
    const fresh = await import('@/lib/rate-limit')

    expect(fresh.checkRateLimit('shared-key', 2, 60_000).allowed).toBe(true)
    expect(fresh.checkRateLimit('shared-key', 2, 60_000).allowed).toBe(false)
  })
})
