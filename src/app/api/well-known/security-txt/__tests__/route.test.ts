import { describe, it, expect, vi, beforeEach } from 'vitest'

const m = vi.hoisted(() => ({ selfHosted: false }))

vi.mock('next/server', () => ({ connection: async () => {} }))
vi.mock('@/lib/edition', () => ({ isSelfHosted: () => m.selfHosted }))
vi.mock('@/lib/branding', () => ({ getAppUrl: () => 'https://daatan.com' }))

import { GET } from '../route'

function fields(body: string): Record<string, string> {
  return Object.fromEntries(
    body
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const i = line.indexOf(': ')
        return [line.slice(0, i), line.slice(i + 2)]
      }),
  )
}

describe('GET /api/well-known/security-txt', () => {
  beforeEach(() => {
    m.selfHosted = false
  })

  it('serves an RFC 9116 security.txt with a contact and a canonical URL', async () => {
    const res = await GET()

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
    const f = fields(await res.text())
    expect(f.Contact).toBe('mailto:security@daatan.com')
    expect(f.Canonical).toBe('https://daatan.com/.well-known/security.txt')
    expect(f['Preferred-Languages']).toBe('en, he, ru')
  })

  it('sets Expires in the future but under a year out (RFC 9116 §2.5.5)', async () => {
    const f = fields(await (await GET()).text())
    const expires = Date.parse(f.Expires)
    const day = 24 * 60 * 60 * 1000

    expect(Number.isNaN(expires)).toBe(false)
    expect(expires).toBeGreaterThan(Date.now() + 30 * day)
    expect(expires).toBeLessThan(Date.now() + 365 * day)
  })

  it('serves nothing on a self-hosted install, whose contact is not daatan.com', async () => {
    m.selfHosted = true

    const res = await GET()

    expect(res.status).toBe(404)
  })
})
