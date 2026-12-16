import { NextRequest, NextResponse } from 'next/server'
import { apiError, handleRouteError } from '@/lib/api-error'
import { isForecastViewableByCurrentVisitor } from '@/lib/forecast-visitor'
import { getForecastVisibility, getPreviousUpdates } from '@/lib/services/context'

/**
 * GET /api/forecasts/[id]/context/previous?before=<snapshot id> — the context updates older than
 * the one the page shows, for its "previous updates" list (daatan#2453). Same visibility rule as
 * the forecast page; nothing is read for a caller who can't see the forecast.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: idOrSlug } = await params
    const before = request.nextUrl.searchParams.get('before')
    if (!before) return apiError('before is required', 400)

    const forecast = await getForecastVisibility(idOrSlug)
    if (!forecast || !(await isForecastViewableByCurrentVisitor(forecast))) {
      return apiError('Prediction not found', 404)
    }

    return NextResponse.json({ snapshots: await getPreviousUpdates(forecast.id, before) })
  } catch (error) {
    return handleRouteError(error, 'Failed to fetch previous updates')
  }
}
