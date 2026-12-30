import { vi, describe, it, expect, beforeEach } from 'vitest'

const { mockAuth, mockPreview } = vi.hoisted(() => ({ mockAuth: vi.fn(), mockPreview: vi.fn() }))
vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/utils/articlePreview', () => ({ previewArticle: mockPreview }))

import { NextRequest } from 'next/server'
import { resetRateLimitStore } from '@/lib/rate-limit'
import { POST } from '../route'

const call = (body: object) => POST(
  new NextRequest('http://localhost/api/forecasts/express/article', { method: 'POST', body: JSON.stringify(body) }),
  { params: Promise.resolve({}) },
) as Promise<Response>

describe('POST /api/forecasts/express/article', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetRateLimitStore()
    mockAuth.mockResolvedValue({ user: { id: 'u1', email: 'u@x', name: 'U', role: 'USER' } })
  })

  it('returns the article behind the link', async () => {
    const article = { url: 'https://a.com/x', title: 'T', snippet: '', source: 'a.com' }
    mockPreview.mockResolvedValue(article)
    const res = await call({ url: ' https://a.com/x ' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ article })
    expect(mockPreview).toHaveBeenCalledWith('https://a.com/x')
  })

  it.each(['javascript:alert(1)', 'ftp://a.com/x', 'not a link'])('refuses %s', async url => {
    expect((await call({ url })).status).toBe(400)
    expect(mockPreview).not.toHaveBeenCalled()
  })

  it('needs a signed-in user', async () => {
    mockAuth.mockResolvedValue(null)
    expect((await call({ url: 'https://a.com/x' })).status).toBe(401)
  })
})
