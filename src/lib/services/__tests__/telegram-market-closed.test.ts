import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { notifyMarketClosedWhileOpen } from '@/lib/services/telegram'

vi.mock('@/lib/prisma', () => ({ prisma: {} }))

function sentTexts(): string[] {
  return vi.mocked(global.fetch).mock.calls.map((call) => JSON.parse(String((call[1] as { body: string }).body)).text)
}

const forecast = {
  id: 'p1',
  claimText: 'Anna Kelly will be appointed as <press secretary>.',
  slug: 'anna-kelly',
  status: 'ACTIVE',
  resolveByDatetime: new Date('2026-12-31T23:59:59Z'),
}
const market = { provider: 'POLYMARKET', url: 'https://polymarket.com/event/x/y', resolvedOutcome: 'No', inverted: false }

describe('notifyMarketClosedWhileOpen (daatan#2369)', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ENV', 'staging') // anything but 'development', which short-circuits
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'tok')
    vi.stubEnv('TELEGRAM_CHAT_ID', '-100')
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true }) }) as never
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('names the outcome, the claim side, the status and the deadline', async () => {
    notifyMarketClosedWhileOpen(forecast, market)
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalled())

    const text = sentTexts()[0]
    expect(text).toContain('Linked market closed, forecast still open')
    expect(text).toContain("Polymarket settled <b>No</b>, which points to the claim's <b>NO</b>.")
    expect(text).toContain('Forecast is ACTIVE, resolves by 2026-12-31.')
    expect(text).toContain('check before resolving')
    expect(text).toContain('&lt;press secretary&gt;')
    expect(text).toContain('<a href="https://polymarket.com/event/x/y">Market →</a>')
  })

  it('flips the claim side for an inverted link', async () => {
    notifyMarketClosedWhileOpen(forecast, { ...market, resolvedOutcome: 'Yes', inverted: true, provider: 'KALSHI' })
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalled())

    expect(sentTexts()[0]).toContain("Kalshi settled <b>Yes</b>, which points to the claim's <b>NO</b> (inverted link).")
  })

  it('reports a non-binary or missing outcome without guessing a side', async () => {
    notifyMarketClosedWhileOpen(forecast, { ...market, resolvedOutcome: 'Argentina' })
    notifyMarketClosedWhileOpen(forecast, { ...market, resolvedOutcome: null })
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2))

    const [named, missing] = sentTexts()
    expect(named).toContain('Polymarket settled <b>Argentina</b>.')
    expect(named).not.toContain("claim's")
    expect(missing).toContain('Polymarket closed the market without reporting an outcome.')
  })
})
