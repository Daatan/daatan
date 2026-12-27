import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withAuth } from '@/lib/api-middleware'
import { apiError, handleRouteError } from '@/lib/api-error'
import { getForecastForResearch } from '@/lib/services/forecast'
import { suggestOutcomeTime } from '@/lib/services/outcome-time-suggestion'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { aiResearchEnabled } from '@/lib/capabilities'

const LIMIT = 30
const WINDOW = 60 * 60_000 // 1 hour

const bodySchema = z.object({ outcome: z.enum(['correct', 'wrong']) })

/** POST /api/forecasts/[id]/outcome-time — suggest when the outcome became known (daatan#2739). */
export const POST = withAuth(
  async (request, user, { params }) => {
    if (!aiResearchEnabled()) return apiError('AI features are not enabled on this instance', 404)
    const parsed = bodySchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return apiError('outcome must be "correct" or "wrong"', 400)

    const rl = checkRateLimit(`outcome-time:${user.id}`, LIMIT, WINDOW)
    if (!rl.allowed) return rateLimitResponse(rl.resetAt)
    try {
      const forecast = await getForecastForResearch(params.id)
      if (!forecast) return apiError('Prediction not found', 404)
      if (forecast.outcomeType !== 'BINARY') return apiError('Only binary forecasts need an outcome time', 400)
      return NextResponse.json({ suggestion: await suggestOutcomeTime(forecast, parsed.data.outcome) })
    } catch (err) {
      return handleRouteError(err, 'Failed to suggest the outcome time')
    }
  },
  { roles: ['RESOLVER', 'ADMIN'] },
)
