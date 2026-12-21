import { NextRequest, NextResponse } from 'next/server'
import { apiError, handleRouteError } from '@/lib/api-error'
import { translateComment, getCachedCommentTranslation } from '@/lib/services/translation'
import { parseJsonBody } from '@/lib/api-body'
import { translateBodySchema } from '@/lib/validations/api-inputs'
import { checkRateLimit, rateLimitResponse, clientIp } from '@/lib/rate-limit'
import { findCommentForecast } from '@/lib/services/comment'
import { isForecastViewableByCurrentVisitor } from '@/lib/forecast-visitor'
import { takeLlmBudget, budgetCallerForIp } from '@/lib/llm-budget'


// POST /api/comments/[id]/translate
// Body: { language: string }
// Returns translated comment text
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const { language } = await parseJsonBody(request, translateBodySchema)

    const comment = await findCommentForecast(id)
    if (!comment || comment.deletedAt || (comment.prediction && !(await isForecastViewableByCurrentVisitor(comment.prediction)))) {
      return apiError('Comment not found', 404)
    }

    // A stored translation costs nothing; only a miss reaches the LLM, so only a miss counts.
    const cached = await getCachedCommentTranslation(id, language)
    if (cached !== null) return NextResponse.json({ translatedText: cached })

    const rl = checkRateLimit(`comment-translate:${clientIp(request)}`, 30, 60 * 60_000)
    if (!rl.allowed) return rateLimitResponse(rl.resetAt)
    const budget = takeLlmBudget('translate', budgetCallerForIp(request))
    if (!budget.allowed) return budget.response

    const translatedText = await translateComment(id, language)
    return NextResponse.json({ translatedText })
  } catch (err) {
    return handleRouteError(err, 'translate comment')
  }
}
