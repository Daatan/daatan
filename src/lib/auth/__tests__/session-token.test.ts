import { describe, it, expect, vi, beforeEach } from 'vitest'

const { findUnique } = vi.hoisted(() => ({ findUnique: vi.fn() }))
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique } } }))

import { refreshSessionToken } from '../session-token'

const row = (sessionVersion: number) => ({ sessionVersion, role: 'USER', username: 'a', name: 'A', rs: 100, eloRating: 1500 })

describe('session version check (#2220)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('records the version at sign-in, whatever the token held before', async () => {
    findUnique.mockResolvedValue(row(3))
    const token = await refreshSessionToken({ sub: 'u1' }, { isSignIn: true })
    expect(token).toMatchObject({ sessionVersion: 3 })
  })

  it('keeps a session issued before the column existed', async () => {
    findUnique.mockResolvedValue(row(0))
    const token = await refreshSessionToken({ sub: 'u1', cachedAt: Date.now() }, { isSignIn: false })
    expect(token).not.toBeNull()
  })

  it('ends a session at its next request after a reset, without waiting for the profile cache', async () => {
    findUnique.mockResolvedValue(row(1))
    await expect(refreshSessionToken({ sub: 'u1', cachedAt: Date.now() }, { isSignIn: false })).resolves.toBeNull()
    await expect(refreshSessionToken({ sub: 'u1', sessionVersion: 0 }, { isSignIn: false })).resolves.toBeNull()
  })

  it('reads the user once per call: the version alone while the profile is fresh', async () => {
    findUnique.mockResolvedValue({ sessionVersion: 0 })
    await refreshSessionToken({ sub: 'u1', cachedAt: Date.now() }, { isSignIn: false })
    expect(findUnique).toHaveBeenCalledTimes(1)
    expect(findUnique.mock.calls[0][0].select).toEqual({ sessionVersion: true })
  })

  it('keeps the cached session when the read fails', async () => {
    findUnique.mockRejectedValue(new Error('db down'))
    const token = await refreshSessionToken({ sub: 'u1', role: 'USER' }, { isSignIn: false })
    expect(token).toMatchObject({ role: 'USER' })
  })

  it('marks a deleted user', async () => {
    findUnique.mockResolvedValue(null)
    const token = await refreshSessionToken({ sub: 'u1', cachedAt: Date.now() }, { isSignIn: false })
    expect(token).toMatchObject({ userDeleted: true })
  })
})
