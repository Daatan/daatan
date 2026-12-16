import { NextRequest, NextResponse } from 'next/server'
import { apiError, handleRouteError } from '@/lib/api-error'
import { isForecastViewableByCurrentVisitor } from '@/lib/forecast-visitor'
import { outletArticles, toPanelSources } from '@/lib/panel-sources'
import { getForecastVisibility } from '@/lib/services/context'
import { getForecastVoters } from '@/lib/services/forecast-sources'

/**
 * GET /api/forecasts/[id]/outlet-articles?outlet=<host> — every article of one outlet in the
 * sources panel, for a card's "Show all" (daatan#2453). The page itself carries only the first
 * `ARTICLES_PER_OUTLET`. Same visibility rule as the forecast page; nothing is read for a caller
 * who can't see the forecast.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: idOrSlug } = await params
    const outlet = request.nextUrl.searchParams.get('outlet')
    if (!outlet) return apiError('outlet is required', 400)

    const forecast = await getForecastVisibility(idOrSlug)
    if (!forecast || !(await isForecastViewableByCurrentVisitor(forecast))) {
      return apiError('Prediction not found', 404)
    }

    const roster = toPanelSources(await getForecastVoters(forecast.id))
    return NextResponse.json({ articles: outletArticles(roster, outlet) })
  } catch (error) {
    return handleRouteError(error, 'Failed to fetch outlet articles')
  }
}
