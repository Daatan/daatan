import sharp from 'sharp'
import { promises as fs } from 'fs'
import { env } from '@/env'
import { getAppUrl } from '@/lib/branding'
import { toAvatarSrc } from '@/lib/avatar-src'
import { localUploadPath } from '@/lib/services/storage'

const UPLOADS_PREFIX = '/api/uploads/'

/**
 * The `src` for a user's avatar in an OG image. next/og draws PNG and JPEG but leaves WebP blank,
 * without an error, and uploads are WebP (#2507). So an upload is read from disk and passed as a
 * PNG data URI (#2556), which also spares the container a request to its own public hostname.
 * Any other URL is returned as is, for next/og to fetch. Null when the uploaded file is gone.
 */
export async function ogAvatarSrc(image: string): Promise<string | null> {
  const src = toAvatarSrc(image, getAppUrl())
  if (!src.startsWith(UPLOADS_PREFIX) || env.STORAGE_DRIVER !== 'local') return image
  const file = localUploadPath(src.slice(UPLOADS_PREFIX.length).split('/'))
  if (!file) return null
  try {
    const png = await sharp(await fs.readFile(file)).png().toBuffer()
    return `data:image/png;base64,${png.toString('base64')}`
  } catch {
    return null
  }
}
