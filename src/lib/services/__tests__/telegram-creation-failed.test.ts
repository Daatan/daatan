import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { notifyForecastCreationFailed } from '@/lib/services/telegram'

vi.mock('@/lib/prisma', () => ({ prisma: {} }))

const sent = () => vi.mocked(global.fetch).mock.calls.map((c) => JSON.parse(String((c[1] as { body: string }).body)))

describe('notifyForecastCreationFailed (daatan#2772)', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ENV', 'production')
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'tok')
    vi.stubEnv('TELEGRAM_CHAT_ID', '-100')
    vi.stubEnv('TELEGRAM_CLEAN_CHAT_ID', '-200')
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true }) }) as never
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  // Each test uses its own user id: the cooldown is keyed on user + step + error.
  it('goes to the clean channel with who, when, step, error and escaped text', () => {
    notifyForecastCreationFailed({ user: { id: 'u1', name: 'Ann' }, step: 'Create', error: '400: bad date', text: 'A <b> claim' })
    const [msg] = sent()
    expect(msg.chat_id).toBe('-200')
    for (const part of ['Ann', 'u1', '(Israel)', 'Step: Create', '400: bad date', 'A &lt;b&gt; claim']) expect(msg.text).toContain(part)
  })

  it('sends a repeat once, but a different error at once', () => {
    const fail = (error: string) => notifyForecastCreationFailed({ user: { id: 'u2' }, step: 'Create', error })
    fail('400: a'); fail('400: a'); fail('400: b')
    expect(sent()).toHaveLength(2)
  })
})
