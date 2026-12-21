import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/env', () => ({ env: { BOT_RUNNER_SECRET: 'cron-secret-for-tests' } }))
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), connection: vi.fn() }))
const notify = vi.fn()
vi.mock('@/lib/services/telegram', () => ({ notifySearchHealthDigest: (...a: unknown[]) => notify(...a) }))
vi.mock('@/lib/services/oracleSearch', () => ({ SEARCH_LOW_CREDITS_THRESHOLD: 100 }))

import { GET } from '../route'

const get = (headers: Record<string, string> = {}) => GET(new Request('http://localhost/api/health/search', { headers }))

describe('GET /api/health/search', () => {
  beforeEach(() => {
    notify.mockReset()
    global.fetch = vi.fn() as never
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it.each([['no header', {}], ['a wrong secret', { 'x-cron-secret': 'nope' }]])(
    'is a 401 with %s, and calls no provider and sends no alert',
    async (_label, headers) => {
      vi.stubEnv('SERPER_API_KEY', 'k')
      const res = await get(headers)
      expect(res.status).toBe(401)
      expect(global.fetch).not.toHaveBeenCalled()
      expect(notify).not.toHaveBeenCalled()
    },
  )

  it('checks the providers for the cron secret', async () => {
    vi.stubEnv('SERPER_API_KEY', '')
    vi.stubEnv('SERPAPI_API_KEY', '')
    const res = await get({ 'x-cron-secret': 'cron-secret-for-tests' })
    expect(res.status).toBe(200)
    expect((await res.json()).overall).toBe('ok')
  })
})
