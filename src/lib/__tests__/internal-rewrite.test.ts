// @vitest-environment node
/**
 * daatan#2420: the first-visit rewrite (/ → /home) must keep the origin Next handed the proxy.
 * Real NextAuth, not a mock: its auth() wrapper swaps the request origin for NEXTAUTH_URL's,
 * and a rewrite with that origin is proxied out of the process (back through nginx in prod).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { NextFetchEvent } from 'next/dist/server/web/spec-extension/fetch-event'
import { internalRewriteUrl } from '../internal-rewrite'
import proxy from '../../proxy'

// What the standalone server hands the proxy in prod: `${proto}://${HOSTNAME}:${PORT}`.
const SERVER_ORIGIN = 'https://0.0.0.0:3000'

describe('internalRewriteUrl', () => {
  it('swaps the pathname and keeps origin and query', () => {
    expect(internalRewriteUrl(`${SERVER_ORIGIN}/he?utm_source=x`, '/he/home').href).toBe(
      `${SERVER_ORIGIN}/he/home?utm_source=x`,
    )
  })
})

describe('proxy first-visit rewrite', () => {
  const saved = { NEXTAUTH_URL: process.env.NEXTAUTH_URL, AUTH_URL: process.env.AUTH_URL }

  beforeEach(() => {
    process.env.NEXTAUTH_URL = 'https://daatan.com'
    delete process.env.AUTH_URL
  })

  afterEach(() => {
    process.env.NEXTAUTH_URL = saved.NEXTAUTH_URL
    if (saved.AUTH_URL === undefined) delete process.env.AUTH_URL
    else process.env.AUTH_URL = saved.AUTH_URL
  })

  async function run(path: string, cookie?: string) {
    const request = new NextRequest(`${SERVER_ORIGIN}${path}`, {
      headers: { host: 'daatan.com', 'x-forwarded-proto': 'https', ...(cookie && { cookie }) },
    })
    const response = await proxy(request, new NextFetchEvent({ request, page: '/', context: undefined }))
    if (!response) throw new Error('proxy returned no response')
    return response
  }

  it.each([
    ['/', '/home'],
    ['/he', '/he/home'],
    ['/?utm_source=x', '/home?utm_source=x'],
  ])('rewrites %s to %s on the server origin, not NEXTAUTH_URL', async (path, target) => {
    const response = await run(path)
    expect(response.headers.get('x-middleware-rewrite')).toBe(`${SERVER_ORIGIN}${target}`)
  })

  it('does not rewrite once the landing has been seen', async () => {
    const response = await run('/', 'daatan_home_v5_seen=1')
    expect(response.headers.get('x-middleware-rewrite')).toBeNull()
    expect(response.headers.get('x-middleware-next')).toBe('1')
  })
})
