import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { withAuth } from '@/lib/api-middleware'
import { apiError } from '@/lib/api-error'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { createReportSchema } from '@/lib/validations/report'
import { createReport, findReportableComment, findReportableForecast } from '@/lib/services/report'
import { isForecastViewableByVisitor } from '@/lib/forecast-visibility'
import { notifyContentReported } from '@/lib/services/telegram'

export const POST = withAuth(async (request, user) => {
  const rl = checkRateLimit(`reports:${user.id}`, 10, 60 * 60_000)
  if (!rl.allowed) return rateLimitResponse(rl.resetAt)

  const data = createReportSchema.parse(await request.json())

  const comment = data.commentId ? await findReportableComment(data.commentId) : null
  if (data.commentId && (!comment || comment.deletedAt)) return apiError('Comment not found', 404)

  const forecast = data.predictionId ? await findReportableForecast(data.predictionId) : (comment?.prediction ?? null)
  if (data.predictionId && !forecast) return apiError('Prediction not found', 404)
  if (forecast && !isForecastViewableByVisitor(forecast, { userId: user.id, role: user.role })) {
    return apiError(comment ? 'Comment not found' : 'Prediction not found', 404)
  }
  if (!comment && forecast?.author.isBot) return apiError('This forecast cannot be reported', 400)
  if ((comment ?? forecast)?.authorId === user.id) return apiError('You cannot report your own content', 400)

  try {
    await createReport({ reporterId: user.id, ...data, details: data.details || undefined })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return apiError('You have already reported this', 409)
    }
    throw error
  }

  notifyContentReported({
    kind: comment ? 'comment' : 'forecast',
    text: comment ? comment.text : forecast!.claimText,
    reason: data.reason,
    details: data.details,
  })

  return NextResponse.json({ success: true }, { status: 201 })
})
