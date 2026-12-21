import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { alertRouteKey, notifyResourceNotFound, notifySecurityError } from '@/lib/services/telegram'

vi.mock('@/lib/prisma', () => ({ prisma: {} }))

// The cooldown state is module-level, so each test starts at its own clock time, a window
// (5 min) or more after the previous one.
let clock = Date.UTC(2026, 11, 21, 12, 0, 0)
const nextWindow = () => {
  clock += 60 * 60 * 1000
  vi.setSystemTime(clock)
}
const sends = () => vi.mocked(global.fetch).mock.calls.length
const settle = () => new Promise((r) => setImmediate(r))

describe('alertRouteKey', () => {
  it('collapses ids and drops the query string', () => {
    expect(alertRouteKey('/api/forecasts/cmx94vwl502a001jz5v9p633x?x=1')).toBe('/api/forecasts/:id')
    expect(alertRouteKey('/api/comments/abc123')).toBe('/api/comments/:id')
    expect(alertRouteKey('/api/admin/forecasts/cmx94vwl502a001jz5v9p633x/outcome-cutoff')).toBe(
      '/api/admin/forecasts/:id/outcome-cutoff',
    )
  })

  it('keeps short word segments', () => {
    expect(alertRouteKey('/api/admin/users')).toBe('/api/admin/users')
  })
})

describe('alert flood limits', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    nextWindow()
    vi.stubEnv('APP_ENV', 'staging') // anything but 'development', which short-circuits
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'tok')
    vi.stubEnv('TELEGRAM_CHAT_ID', '-100')
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true }) }) as never
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('sends one 404 alert for many ids on the same route', async () => {
    for (let i = 0; i < 20; i++) notifyResourceNotFound(`/api/forecasts/cmprobe${i}aaaaaaaaaaaaaaaaa`, 'Prediction not found')
    await settle()
    expect(sends()).toBe(1)
  })

  it('caps 404 alerts across made-up paths at 5 per window, then allows more in the next', async () => {
    for (let i = 0; i < 20; i++) notifyResourceNotFound(`/api/probe-${'abcdefghijklmnopqrst'[i]}`)
    await settle()
    expect(sends()).toBe(5)

    nextWindow()
    notifyResourceNotFound('/api/probe-z')
    await settle()
    expect(sends()).toBe(6)
  })

  it('caps refused-request alerts separately from 404 alerts', async () => {
    for (let i = 0; i < 10; i++) notifySecurityError(`/api/admin/p${'abcdefghij'[i]}`, 403, 'Insufficient permissions')
    notifyResourceNotFound('/api/forecasts/x')
    await settle()
    expect(sends()).toBe(6) // 5 security + 1 not-found
  })

  it('shows the real path in the alert, not the route key', async () => {
    notifyResourceNotFound('/api/forecasts/cmx94vwl502a001jz5v9p633x', 'Prediction not found')
    await settle()
    const text = JSON.parse(String((vi.mocked(global.fetch).mock.calls[0][1] as { body: string }).body)).text
    expect(text).toContain('/api/forecasts/cmx94vwl502a001jz5v9p633x')
  })
})
