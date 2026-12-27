import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const { mockAuth } = vi.hoisted(() => ({ mockAuth: vi.fn() }))
vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/capabilities', () => ({ aiResearchEnabled: vi.fn(() => true) }))
vi.mock('@/lib/services/forecast', () => ({ getForecastForResearch: vi.fn() }))
vi.mock('@/lib/services/outcome-time-suggestion', () => ({ suggestOutcomeTime: vi.fn() }))
vi.mock('@/lib/services/telegram', () => ({ notifyServerError: vi.fn(), notifySecurityError: vi.fn() }))

import { getForecastForResearch } from '@/lib/services/forecast'
import { suggestOutcomeTime } from '@/lib/services/outcome-time-suggestion'
import { POST } from '../route'

const call = (body: unknown) =>
  POST(new NextRequest('http://localhost/api/forecasts/p1/outcome-time', { method: 'POST', body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: 'p1' }),
  })

describe('POST /api/forecasts/[id]/outcome-time', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: 'r1', email: 'r@example.com', role: 'RESOLVER' } })
    vi.mocked(getForecastForResearch).mockResolvedValue({ id: 'p1', outcomeType: 'BINARY' } as never)
  })

  it('returns the suggestion for the chosen outcome', async () => {
    const suggestion = { kind: 'deadline', at: '2026-12-20T23:59:59.000Z', event: 'E' } as const
    vi.mocked(suggestOutcomeTime).mockResolvedValue(suggestion)
    const res = await call({ outcome: 'wrong' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ suggestion })
    expect(suggestOutcomeTime).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), 'wrong')
  })

  it('is closed to ordinary users', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u1', email: 'u@example.com', role: 'USER' } })
    expect((await call({ outcome: 'correct' })).status).toBe(403)
  })

  it('refuses an unscored outcome, an unknown forecast and multiple choice', async () => {
    expect((await call({ outcome: 'void' })).status).toBe(400)
    vi.mocked(getForecastForResearch).mockResolvedValueOnce(null)
    expect((await call({ outcome: 'correct' })).status).toBe(404)
    vi.mocked(getForecastForResearch).mockResolvedValueOnce({ id: 'p1', outcomeType: 'MULTIPLE_CHOICE' } as never)
    expect((await call({ outcome: 'correct' })).status).toBe(400)
    expect(suggestOutcomeTime).not.toHaveBeenCalled()
  })
})
