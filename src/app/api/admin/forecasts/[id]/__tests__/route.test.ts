import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/services/telegram', () => ({
  notifyServerError: vi.fn(),
  notifySecurityError: vi.fn(),
}))
vi.mock('@/lib/services/forecast', () => ({
  getForecastById: vi.fn(),
  updateForecastStatus: vi.fn(),
  deleteForecast: vi.fn(),
}))
vi.mock('@/lib/services/indexnow', () => ({ notifySearchEngines: vi.fn() }))
vi.mock('@/lib/services/retro-simulation', () => ({ getRetroSimulation: vi.fn() }))
vi.mock('@/lib/services/topic-suggestions/drafts', () => ({ isPendingTopicDraft: vi.fn() }))

import { auth } from '@/auth'
import { updateForecastStatus } from '@/lib/services/forecast'
import { getRetroSimulation } from '@/lib/services/retro-simulation'
import { isPendingTopicDraft } from '@/lib/services/topic-suggestions/drafts'
import { PATCH } from '../route'

const mockAuth = vi.mocked(auth as unknown as () => Promise<unknown>)

function patch(status: string) {
  return PATCH(
    new NextRequest('http://localhost/api/admin/forecasts/p1', { method: 'PATCH', body: JSON.stringify({ status }) }),
    { params: Promise.resolve({ id: 'p1' }) },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: 'u1', role: 'ADMIN' } })
  vi.mocked(getRetroSimulation).mockResolvedValue(null)
  vi.mocked(updateForecastStatus).mockResolvedValue({ id: 'p1', slug: 'p1', status: 'ACTIVE' } as never)
})

describe('PATCH /api/admin/forecasts/[id]: topic drafts (daatan#2308)', () => {
  it('refuses to make a pending topic draft live by a status flip', async () => {
    vi.mocked(isPendingTopicDraft).mockResolvedValue(true)
    for (const status of ['ACTIVE', 'PENDING']) expect((await patch(status)).status).toBe(409)
    expect(isPendingTopicDraft).toHaveBeenCalledWith('p1')
    expect(updateForecastStatus).not.toHaveBeenCalled()
  })

  it('still lets an admin void a pending topic draft, without looking it up', async () => {
    vi.mocked(isPendingTopicDraft).mockResolvedValue(true)
    const res = await patch('VOID')
    expect(res.status).toBe(200)
    expect(isPendingTopicDraft).not.toHaveBeenCalled()
    expect(updateForecastStatus).toHaveBeenCalledWith('p1', 'VOID')
  })

  it('leaves everything else alone', async () => {
    vi.mocked(isPendingTopicDraft).mockResolvedValue(false)
    expect((await patch('ACTIVE')).status).toBe(200)
    expect(updateForecastStatus).toHaveBeenCalledWith('p1', 'ACTIVE')
  })
})
