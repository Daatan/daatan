import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { authMock, db } = vi.hoisted(() => ({
  authMock: vi.fn(),
  db: {
    prediction: { findUnique: vi.fn() },
    contextSnapshot: { findFirst: vi.fn() },
    user: { findUnique: vi.fn() },
    commitment: { findUnique: vi.fn() },
  },
}))

vi.mock('@/auth', () => ({ auth: authMock }))
vi.mock('@/lib/prisma', () => ({ prisma: db }))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('@/lib/services/telegram', () => ({
  notifyNewCommitment: vi.fn(),
  notifyServerError: vi.fn(),
  notifySecurityError: vi.fn(),
}))
vi.mock('@/lib/services/daatan-author', () => ({ notifyForecastOwner: vi.fn() }))
vi.mock('@/lib/services/ai-estimate', () => ({ triggerAiProbabilityEstimate: vi.fn() }))

import { POST } from '../route'
import { createCommitment } from '@/lib/services/commitment'

const forecast = {
  id: 'f1',
  claimText: 'A claim',
  isPublic: true,
  status: 'ACTIVE',
  authorId: 'author-1',
  outcomeType: 'BINARY',
  settled: false,
  resolveByDatetime: new Date('2099-01-01'),
  claimDeadline: null,
  options: [],
}

const sessions = {
  'another user': { user: { id: 'other-1', role: 'USER' } },
  owner: { user: { id: 'author-1', role: 'USER' } },
  admin: { user: { id: 'admin-1', role: 'ADMIN' } },
  approver: { user: { id: 'approver-1', role: 'APPROVER' } },
}

const call = () =>
  POST(
    new NextRequest('http://localhost/api/forecasts/f1/commit', {
      method: 'POST',
      body: JSON.stringify({ confidence: 40 }),
    }),
    { params: Promise.resolve({ id: 'f1' }) },
  )

const ALREADY_COMMITTED = { status: 400, body: { error: 'Already committed to this prediction' } }
const NOT_COMMITTABLE = { status: 400, body: { error: 'Can only commit to active or pending approval predictions' } }
const AUTHOR_ONLY = { status: 403, body: { error: 'Only the author can stake on a forecast pending approval' } }

describe('POST /api/forecasts/[id]/commit — visibility rule', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    db.contextSnapshot.findFirst.mockResolvedValue(null)
    db.user.findUnique.mockImplementation(({ where }: { where: { id: string } }) => Promise.resolve({ id: where.id, rs: 100 }))
    // An existing commitment stops the request right after the eligibility checks.
    db.commitment.findUnique.mockResolvedValue({ id: 'existing' })
  })

  it('is a 404 for an unknown forecast', async () => {
    authMock.mockResolvedValue(sessions['another user'])
    db.prediction.findUnique.mockResolvedValue(null)
    const res = await call()
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Prediction not found' })
  })

  it('checks eligibility as before for another user on a public forecast', async () => {
    authMock.mockResolvedValue(sessions['another user'])
    db.prediction.findUnique.mockResolvedValue(forecast)
    const res = await call()
    expect(res.status).toBe(ALREADY_COMMITTED.status)
    expect(await res.json()).toEqual(ALREADY_COMMITTED.body)
  })

  describe.each([
    ['a draft', { status: 'DRAFT' }, { owner: NOT_COMMITTABLE, admin: NOT_COMMITTABLE, approver: NOT_COMMITTABLE }],
    ['a pending-approval forecast', { status: 'PENDING_APPROVAL' }, { owner: ALREADY_COMMITTED, admin: AUTHOR_ONLY, approver: AUTHOR_ONLY }],
    ['an unlisted forecast', { isPublic: false }, { owner: ALREADY_COMMITTED, admin: ALREADY_COMMITTED, approver: ALREADY_COMMITTED }],
  ] as const)('on %s', (_label, overrides, viewers) => {
    it('is a 404 for another user, the same as an unknown forecast', async () => {
      authMock.mockResolvedValue(sessions['another user'])
      db.prediction.findUnique.mockResolvedValue(null)
      const unknown = await call()
      db.prediction.findUnique.mockResolvedValue({ ...forecast, ...overrides })
      const res = await call()

      expect(res.status).toBe(404)
      expect(await res.json()).toEqual(await unknown.json())
      expect(db.commitment.findUnique).not.toHaveBeenCalled()
    })

    it.each(['owner', 'admin', 'approver'] as const)('answers the %s as before', async (who) => {
      authMock.mockResolvedValue(sessions[who])
      db.prediction.findUnique.mockResolvedValue({ ...forecast, ...overrides })
      const res = await call()
      expect(res.status).toBe(viewers[who].status)
      expect(await res.json()).toEqual(viewers[who].body)
    })
  })
})

describe('createCommitment without a viewer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    db.contextSnapshot.findFirst.mockResolvedValue(null)
    db.user.findUnique.mockResolvedValue({ id: 'other-1', rs: 100 })
    db.commitment.findUnique.mockResolvedValue({ id: 'existing' })
  })

  it('applies only the eligibility checks, for internal callers', async () => {
    db.prediction.findUnique.mockResolvedValue({ ...forecast, status: 'PENDING_APPROVAL' })
    expect(await createCommitment('other-1', 'f1', { confidence: 40 })).toEqual({ ok: false, ...AUTHOR_ONLY.body, status: 403 })

    db.prediction.findUnique.mockResolvedValue({ ...forecast, isPublic: false })
    expect(await createCommitment('other-1', 'f1', { confidence: 40 })).toEqual({ ok: false, ...ALREADY_COMMITTED.body, status: 400 })
  })
})
