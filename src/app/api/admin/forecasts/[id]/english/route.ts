import { NextResponse } from 'next/server'
import { z } from 'zod'
import { apiError } from '@/lib/api-error'
import { withAuth } from '@/lib/api-middleware'
import { correctEnglishTranslation } from '@/lib/services/english-correction'

// Limits match PATCH /api/forecasts/[id]. A field can be corrected, not cleared.
const bodySchema = z.object({
  claimText: z.string().trim().min(5).max(500).optional(),
  detailsText: z.string().trim().min(1).max(2000).optional(),
  resolutionRules: z.string().trim().min(1).max(1000).optional(),
  acknowledgeMismatch: z.boolean().optional(),
})

/**
 * POST /api/admin/forecasts/[id]/english — correct the English canonical of a non-English
 * forecast and keep the author's original (daatan#2473). 409 carries the meaning check's
 * `mismatches`; nothing is saved until the request repeats with `acknowledgeMismatch`.
 */
export const POST = withAuth(
  async (request, user, { params }) => {
    const parsed = bodySchema.safeParse(await request.json())
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message ?? 'Invalid body', 400)

    const result = await correctEnglishTranslation(params.id, parsed.data, user.id)
    if (!result.ok) {
      return NextResponse.json({ error: result.error, mismatches: result.mismatches }, { status: result.status })
    }
    return NextResponse.json({ changed: result.changed, check: result.check })
  },
  { roles: ['ADMIN'] },
)
