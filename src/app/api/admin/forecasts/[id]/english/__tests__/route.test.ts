import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/services/telegram', () => ({
  notifyServerError: vi.fn(),
  notifySecurityError: vi.fn(),
}))
vi.mock('@/lib/services/english-correction', () => ({ correctEnglishTranslation: vi.fn() }))

import { auth } from '@/auth'
import { correctEnglishTranslation } from '@/lib/services/english-correction'
import { POST } from '../route'

const mockAuth = vi.mocked(auth as unknown as () => Promise<unknown>)
const mockCorrect = vi.mocked(correctEnglishTranslation)

function post(body: unknown) {
  return POST(
    new NextRequest('http://localhost/api/admin/forecasts/p1/english', { method: 'POST', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: 'p1' }) },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: 'u1', role: 'ADMIN' } })
})

describe('POST /api/admin/forecasts/[id]/english (daatan#2473)', () => {
  it('is admin-only', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u2', role: 'RESOLVER' } })
    expect((await post({ resolutionRules: 'Resolves YES if' })).status).toBe(403)
    expect(mockCorrect).not.toHaveBeenCalled()
  })

  it('refuses a field that would clear the English', async () => {
    expect((await post({ detailsText: '   ' })).status).toBe(400)
    expect(mockCorrect).not.toHaveBeenCalled()
  })

  it('passes the check findings through on 409', async () => {
    const mismatches = [{ original: 'a', english: 'b', why: 'c' }]
    mockCorrect.mockResolvedValue({ ok: false, status: 409, error: 'diff', mismatches })
    const res = await post({ resolutionRules: 'Resolves YES if X' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'diff', mismatches })
  })

  it('saves', async () => {
    mockCorrect.mockResolvedValue({ ok: true, changed: ['resolutionRules'], check: 'ok' })
    const res = await post({ resolutionRules: ' Resolves YES if X ', acknowledgeMismatch: true })
    expect(res.status).toBe(200)
    expect(mockCorrect).toHaveBeenCalledWith('p1', { resolutionRules: 'Resolves YES if X', acknowledgeMismatch: true }, 'u1')
  })
})
