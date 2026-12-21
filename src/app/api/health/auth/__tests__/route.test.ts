import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const SECRET = 'GOCSPX-abcdefghijklmnopqrstuvwxyz123'
const CRON = 'cron-secret-for-tests'

vi.mock('@/env', () => ({
  env: {
    GOOGLE_CLIENT_ID: '1234567890-abc.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'GOCSPX-abcdefghijklmnopqrstuvwxyz123',
    NEXTAUTH_SECRET: 'n'.repeat(64),
    NEXTAUTH_URL: 'https://example.test',
    DAATAN_EDITION: 'saas',
    BOT_RUNNER_SECRET: 'cron-secret-for-tests',
  },
}))

import { GET } from '../route'

const get = (query = '', headers: Record<string, string> = {}) =>
  GET(new Request(`http://localhost/api/health/auth${query}`, { headers }))

describe('GET /api/health/auth', () => {
  beforeEach(() => {
    global.fetch = vi.fn().mockResolvedValue({ json: async () => ({ error: 'invalid_grant' }) }) as never
  })
  afterEach(() => vi.restoreAllMocks())

  it('answers only that it is up without the cron secret', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'ok' })
  })

  it.each([['no header', {}], ['a wrong secret', { 'x-cron-secret': 'nope' }]])(
    'refuses the Google check with %s, without calling Google',
    async (_label, headers) => {
      const res = await get('?verify=true', headers)
      expect(res.status).toBe(401)
      expect(global.fetch).not.toHaveBeenCalled()
    },
  )

  it('reports configuration to the cron secret without echoing any fragment of a secret', async () => {
    const res = await get('', { 'x-cron-secret': CRON })
    const text = await res.text()
    const body = JSON.parse(text)

    expect(res.status).toBe(200)
    expect(body.diagnostics.GOOGLE_CLIENT_SECRET).toEqual({ set: true, length: SECRET.length })
    expect(body.diagnostics.NEXTAUTH_SECRET).toEqual({ set: true, length: 64 })
    // First/last characters of the secret must never appear in the response.
    expect(text).not.toContain(SECRET.slice(0, 4))
    expect(text).not.toContain(SECRET.slice(-4))
  })

  it('runs the Google check for the cron secret', async () => {
    const res = await get('?verify=true', { 'x-cron-secret': CRON })
    expect(res.status).toBe(200)
    expect((await res.json()).google_verification).toBe('passed')
    expect(global.fetch).toHaveBeenCalledOnce()
  })
})
