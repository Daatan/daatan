import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { notifyRequoteSummary } from '@/lib/services/telegram'

vi.mock('@/lib/prisma', () => ({ prisma: {} }))

const base = { glided: 0, pinned: 0, maxDeltaPts: 0, divergences: 0 }
const item = (n: number) => ({ id: `p${n}`, slug: `slug-${n}`, claimText: `Claim ${n}` })

async function sent(s: Parameters<typeof notifyRequoteSummary>[0]): Promise<string> {
  notifyRequoteSummary(s)
  await vi.waitFor(() => expect(global.fetch).toHaveBeenCalled())
  return JSON.parse(String((vi.mocked(global.fetch).mock.calls[0][1] as { body: string }).body)).text
}

describe('notifyRequoteSummary', () => {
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

  it('links each forecast whose settled votes are too old to pin, and counts past eight (daatan#2596)', async () => {
    const text = await sent({ ...base, agedPins: Array.from({ length: 10 }, (_, i) => item(i + 1)) })
    expect(text).toContain('too old or too weak to pin: 10')
    expect(text).toContain('/forecasts/slug-1">Claim 1</a>')
    expect(text).toContain('Claim 8')
    expect(text).not.toContain('Claim 9')
    expect(text).toContain('… and 2 more')
    expect(text).not.toContain('both directions')
  })

  it('keeps the conflict list as it was', async () => {
    const text = await sent({ ...base, settlementConflicts: [item(1)] })
    expect(text).toContain('settled votes in both directions: 1')
    expect(text).toContain('Claim 1</a>')
    expect(text).not.toContain('too old')
    expect(text).not.toContain('more')
  })
})
