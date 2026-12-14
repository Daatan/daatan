import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// The local storage driver (#2507) returns a path; the route stores it as an absolute URL on this
// site (as for the Daatan account's avatar, #2301), which toAvatarSrc turns back into a path.
const { mockAuth, mockPrisma, mockPutObject } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockPrisma: { user: { update: vi.fn() } },
  mockPutObject: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/prisma', () => ({ prisma: mockPrisma }))
vi.mock('@/lib/services/telegram', () => ({ notifyServerError: vi.fn(), notifySecurityError: vi.fn() }))
vi.mock('@/lib/services/storage', () => ({ getStorage: () => ({ putObject: mockPutObject }) }))
vi.mock('sharp', () => ({
  default: vi.fn(() => ({
    resize: vi.fn().mockReturnThis(),
    webp: vi.fn().mockReturnThis(),
    toBuffer: vi.fn().mockResolvedValue(Buffer.from('webp')),
  })),
}))

import { POST } from '@/app/api/profile/avatar/route'
import { getAppUrl } from '@/lib/branding'
import { toAvatarSrc } from '@/lib/avatar-src'

function upload() {
  const formData = new FormData()
  formData.append('avatar', new File(['img'], 'a.jpg', { type: 'image/jpeg' }))
  return new NextRequest('http://localhost/api/profile/avatar', { method: 'POST', body: formData })
}

describe('POST /api/profile/avatar with the local driver', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: 'user-1', email: 'a@example.com' } })
  })

  it('stores an absolute URL on this site that next/image gets back as a path', async () => {
    mockPutObject.mockResolvedValue('/api/uploads/avatars/user-1/abc.webp')

    const res = await POST(upload(), { params: Promise.resolve({}) })

    expect(res.status).toBe(200)
    const { avatarUrl } = await res.json()
    expect(avatarUrl).toBe(`${getAppUrl()}/api/uploads/avatars/user-1/abc.webp`)
    expect(mockPrisma.user.update).toHaveBeenCalledWith({ where: { id: 'user-1' }, data: { avatarUrl } })
    expect(toAvatarSrc(avatarUrl, getAppUrl())).toBe('/api/uploads/avatars/user-1/abc.webp')
  })

  it('keeps an object-store URL as the driver returned it', async () => {
    mockPutObject.mockResolvedValue('https://bucket.example.com/avatars/user-1/abc.webp')

    const res = await POST(upload(), { params: Promise.resolve({}) })

    expect((await res.json()).avatarUrl).toBe('https://bucket.example.com/avatars/user-1/abc.webp')
  })
})
