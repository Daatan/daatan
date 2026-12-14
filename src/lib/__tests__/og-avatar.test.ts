// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import sharp from 'sharp'

const dir = vi.hoisted(() => ({ path: '' }))
vi.mock('@/env', () => ({
  env: {
    get STORAGE_DRIVER() { return 'local' },
    get STORAGE_LOCAL_PATH() { return dir.path },
  },
}))
vi.mock('@/lib/branding', () => ({ getAppUrl: () => 'https://site.example' }))

import { ogAvatarSrc } from '@/lib/og-avatar'
import { localUploadPath } from '@/lib/services/storage'

describe('ogAvatarSrc (#2556)', () => {
  beforeAll(async () => {
    dir.path = mkdtempSync(path.join(tmpdir(), 'og-avatar-'))
    mkdirSync(path.join(dir.path, 'avatars', 'u1'), { recursive: true })
    const webp = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#2F6BFF' } }).webp().toBuffer()
    writeFileSync(path.join(dir.path, 'avatars', 'u1', 'a.webp'), webp)
  })
  afterAll(() => rmSync(dir.path, { recursive: true, force: true }))

  it('turns an uploaded WebP into a PNG data URI, which next/og can draw', async () => {
    const src = await ogAvatarSrc('https://site.example/api/uploads/avatars/u1/a.webp')

    expect(src).toMatch(/^data:image\/png;base64,/)
    const meta = await sharp(Buffer.from(src!.split(',')[1], 'base64')).metadata()
    expect(meta.format).toBe('png')
  })

  it('leaves another host for next/og to fetch', async () => {
    const google = 'https://lh3.googleusercontent.com/a/x=s96-c'
    expect(await ogAvatarSrc(google)).toBe(google)
  })

  it('is null when the uploaded file is gone, so the OG image shows the initial', async () => {
    expect(await ogAvatarSrc('https://site.example/api/uploads/avatars/u1/missing.webp')).toBeNull()
  })

  it('never reads outside the uploads directory', async () => {
    expect(localUploadPath(['..', 'etc', 'passwd'])).toBeNull()
    expect(await ogAvatarSrc('https://site.example/api/uploads/../../etc/passwd')).toBeNull()
  })
})
