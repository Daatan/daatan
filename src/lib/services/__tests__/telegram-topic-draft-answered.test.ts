import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { notifyTopicDraftAnswered } from '@/lib/services/telegram'

vi.mock('@/lib/prisma', () => ({ prisma: {} }))

const draft = { id: 'p1', slug: 'megaspeed', claimText: 'The US will blacklist <Megaspeed>.', createdAt: new Date('2026-12-17T10:00:00Z') }

describe('notifyTopicDraftAnswered (daatan#2620)', () => {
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

  const sent = async () => {
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalled())
    return JSON.parse(String((vi.mocked(global.fetch).mock.calls[0][1] as { body: string }).body)).text as string
  }

  it('carries the answer, the drafting date, the reasoning and the articles, escaped', async () => {
    notifyTopicDraftAnswered(draft, { outcome: 'correct', reasoning: 'Listed on 2026-11-23 & confirmed.', links: ['https://a.com/1?x=1&y=2'] })
    const text = await sent()
    expect(text).toContain('Topic draft removed: its answer is already known')
    expect(text).toContain('&lt;Megaspeed&gt;')
    expect(text).toContain('<b>yes, it happened</b>. Drafted 2026-12-17.')
    expect(text).toContain('Listed on 2026-11-23 &amp; confirmed.')
    expect(text).toContain('https://a.com/1?x=1&amp;y=2')
    expect(text).toContain('/forecasts/megaspeed')
  })

  it('says when the event can no longer happen', async () => {
    notifyTopicDraftAnswered(draft, { outcome: 'wrong', reasoning: 'r', links: ['https://a.com/1'] })
    expect(await sent()).toContain('no, it can no longer happen')
  })
})
