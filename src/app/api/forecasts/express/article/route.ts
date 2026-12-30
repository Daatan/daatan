import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withAuth } from '@/lib/api-middleware'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { previewArticle } from '@/lib/utils/articlePreview'

const bodySchema = z.object({
  url: z.string().trim().max(2000).url().regex(/^https?:\/\//i),
})

/** daatan#2768: headline and source of an article the author puts in place of the found one. */
export const POST = withAuth(async (request, user) => {
  const rl = checkRateLimit(`express-article:${user.id}`, 30, 60 * 60_000)
  if (!rl.allowed) return rateLimitResponse(rl.resetAt)

  const { url } = bodySchema.parse(await request.json())
  return NextResponse.json({ article: await previewArticle(url) })
})
