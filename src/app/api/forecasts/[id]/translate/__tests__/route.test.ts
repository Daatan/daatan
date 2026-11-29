/**
 * @jest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { findUnique, authMock, getCached, translate } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  authMock: vi.fn(),
  getCached: vi.fn(),
  translate: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: authMock }))
vi.mock('@/lib/prisma', () => ({ prisma: { prediction: { findUnique } } }))
vi.mock('@/lib/services/translation', () => ({
  DISPLAY_TRANSLATED_FIELDS: ['claimText', 'detailsText', 'resolutionRules', 'headline'],
  getCachedPredictionTranslation: getCached,
  translatePrediction: translate,
}))

import { POST } from '../route'
import { resetRateLimitStore } from '@/lib/rate-limit'

const call = () =>
  POST(
    new NextRequest('http://localhost/api/forecasts/p1/translate', {
      method: 'POST',
      body: JSON.stringify({ language: 'he' }),
    }),
    { params: Promise.resolve({ id: 'p1' }) },
  )

const row = {
  claimText: 'Claim', detailsText: null, resolutionRules: null, headline: null,
  isPublic: true, status: 'ACTIVE', authorId: 'author-1',
}
const cached = { claimText: 'תחזית' }

const sessions = {
  anonymous: null,
  'another user': { user: { id: 'other-1', role: 'USER' } },
  owner: { user: { id: 'author-1', role: 'USER' } },
  admin: { user: { id: 'admin-1', role: 'ADMIN' } },
  approver: { user: { id: 'approver-1', role: 'APPROVER' } },
}

describe('POST /api/forecasts/[id]/translate — visibility rule', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetRateLimitStore()
    getCached.mockResolvedValue(cached)
    translate.mockResolvedValue(cached)
  })

  it('returns the cached translation of a public forecast to anyone', async () => {
    authMock.mockResolvedValue(null)
    findUnique.mockResolvedValue(row)
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(cached)
    expect(authMock).not.toHaveBeenCalled()
  })

  describe.each([
    ['a draft', { status: 'DRAFT' }],
    ['a pending-approval forecast', { status: 'PENDING_APPROVAL' }],
    ['an unlisted forecast', { isPublic: false }],
  ])('%s', (_label, overrides) => {
    it.each(['anonymous', 'another user'] as const)('is a 404 for %s, the same as an unknown id, even when cached', async (who) => {
      authMock.mockResolvedValue(sessions[who])
      findUnique.mockResolvedValue(null)
      const unknown = await call()
      findUnique.mockResolvedValue({ ...row, ...overrides })
      const res = await call()

      expect(res.status).toBe(404)
      expect(await res.json()).toEqual(await unknown.json())
      expect(translate).not.toHaveBeenCalled()
    })

    it.each(['owner', 'admin', 'approver'] as const)('is translated for the %s', async (who) => {
      authMock.mockResolvedValue(sessions[who])
      findUnique.mockResolvedValue({ ...row, ...overrides })
      const res = await call()
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual(cached)
    })
  })
})
