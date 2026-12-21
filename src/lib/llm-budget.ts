import type { NextRequest, NextResponse } from 'next/server'
import { checkRateLimit, rateLimitResponse, clientIp } from '@/lib/rate-limit'
import { notifyLlmBudgetExhausted } from '@/lib/services/telegram'
import { createLogger } from '@/lib/logger'

const log = createLogger('llm-budget')

/**
 * Daily ceilings on the routes that let a visitor or any signed-up user start AI work (an LLM
 * call, an embedding, Oracul, web search). The hourly limit in each route slows one caller;
 * it doesn't stop many accounts or addresses spending together. Each family has:
 *
 * - `site`: one count for everyone, so one day of abuse has a known upper cost;
 * - `perCaller`: what one account (or one address, on public routes) may take of it in a day,
 *   checked first. `site / perCaller` is the number of callers it takes to use the family up,
 *   at least 10 for every family, so one caller can't switch a feature off for everyone.
 *
 * Both sit well above real traffic: they trip on abuse or on real growth. The first refusal of
 * a window sends one Telegram alert per family. Staff (STAFF_ROLES) count towards `site` but
 * are never refused, so an attack can't stop the team from working.
 *
 * Counted in this server process (rate-limit.ts). Production runs one app process, so that is
 * the whole site; a restart or deploy starts the counts again, and a second app process would
 * double each limit.
 *
 * Not here on purpose: cron and webhook paths (they are authenticated by a secret, and a
 * signup flood must not stop evidence or resolution work), admin routes, and resolution
 * research (RESOLVER/ADMIN only, so new signups can't reach it).
 */
export const LLM_DAILY_BUDGET = {
  /** The drafting wizard: express generate/guess/definedness, market match, extract, tag suggestions. */
  'forecast-draft': { site: 1000, perCaller: 100 },
  /** Publishing a forecast: moderation, English normalization, translations, embedding. */
  'forecast-create': { site: 300, perCaller: 20 },
  /** A new comment: one moderation call each. */
  comment: { site: 1000, perCaller: 50 },
  /** A user-requested context update: search plus a summary. The route also allows 10 a day per user. */
  context: { site: 100, perCaller: 10 },
  /** Translation-cache misses on forecasts and comments, per address. */
  translate: { site: 5000, perCaller: 200 },
  /** Similar-forecast lookups, per address: one embedding each. */
  similar: { site: 10000, perCaller: 300 },
} as const

export type LlmBudgetFamily = keyof typeof LLM_DAILY_BUDGET

export const LLM_BUDGET_WINDOW_MS = 24 * 60 * 60_000

const STAFF_ROLES: readonly string[] = ['ADMIN', 'APPROVER', 'RESOLVER']

export interface LlmBudgetCaller {
  key: string
  staff: boolean
}

/** A signed-in caller, counted by account. */
export function budgetCallerForUser(user: { id: string; role: string }): LlmBudgetCaller {
  return { key: `user:${user.id}`, staff: STAFF_ROLES.includes(user.role) }
}

/** A caller on a public route, counted by address. */
export function budgetCallerForIp(request: NextRequest): LlmBudgetCaller {
  return { key: `ip:${clientIp(request)}`, staff: false }
}

const shared = globalThis as typeof globalThis & { __daatanLlmBudgetAlerted?: Map<string, number> }
// family → the resetAt of the window already alerted on, so one empty window sends one alert.
const alerted = (shared.__daatanLlmBudgetAlerted ??= new Map<string, number>())

/**
 * Take one unit of `family`'s daily budget for `caller`. Call it after the route's own limit
 * and input checks, right before the AI work: a request refused earlier must not use up the
 * budget. Returns the 429 response to send when the caller's share or the site's budget is gone.
 */
export function takeLlmBudget(
  family: LlmBudgetFamily,
  caller: LlmBudgetCaller,
): { allowed: true } | { allowed: false; response: NextResponse } {
  const { site, perCaller } = LLM_DAILY_BUDGET[family]

  if (!caller.staff) {
    const own = checkRateLimit(`llm-budget:${family}:${caller.key}`, perCaller, LLM_BUDGET_WINDOW_MS)
    if (!own.allowed) return { allowed: false, response: rateLimitResponse(own.resetAt) }
  }

  const rl = checkRateLimit(`llm-budget:${family}`, site, LLM_BUDGET_WINDOW_MS)
  if (rl.allowed || caller.staff) return { allowed: true }

  if (alerted.get(family) !== rl.resetAt) {
    alerted.set(family, rl.resetAt)
    log.warn({ family, limit: site, resetAt: new Date(rl.resetAt).toISOString() }, 'daily AI budget used up')
    notifyLlmBudgetExhausted(family, site, rl.resetAt)
  }
  return { allowed: false, response: rateLimitResponse(rl.resetAt) }
}

/** Clear the alert memory. For use in tests only; the counts live in rate-limit.ts. */
export function resetLlmBudgetAlerts(): void {
  alerted.clear()
}
