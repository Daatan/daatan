import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { notifySecurityError } from '@/lib/services/telegram'

vi.mock('@/lib/prisma', () => ({ prisma: {} }))

function sentTexts(): string[] {
  return vi.mocked(global.fetch).mock.calls.map((call) => JSON.parse(String((call[1] as { body: string }).body)).text)
}

describe('notifySecurityError', () => {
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

  // Each test uses its own pathname: the 5-minute cooldown is keyed on pathname + status.
  it('names the client IP when given', async () => {
    notifySecurityError('/api/admin/a', 403, 'Insufficient permissions (requires: ADMIN)', { id: 'u1', email: 'u1@daatan.test' }, '203.0.113.7')
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalled())

    const text = sentTexts()[0]
    expect(text).toContain('Status: <b>403</b>')
    expect(text).toContain('User: <code>u1@daatan.test</code>')
    expect(text).toContain('IP: <code>203.0.113.7</code>')
  })

  it('has no IP line when none is given', async () => {
    notifySecurityError('/api/admin/b', 403, 'Insufficient permissions (requires: ADMIN)', { id: 'u1' })
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalled())

    expect(sentTexts()[0]).not.toContain('IP:')
  })
})
