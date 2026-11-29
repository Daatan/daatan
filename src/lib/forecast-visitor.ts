import { auth } from '@/auth'
import {
  isForecastViewableByVisitor,
  type ForecastForVisibility,
  type VisitorContext,
} from '@/lib/forecast-visibility'

export async function getForecastVisitor(): Promise<VisitorContext> {
  try {
    const session = await auth()
    return { userId: session?.user?.id, role: session?.user?.role }
  } catch {
    return {}
  }
}

/** Checks as an anonymous visitor first, so a public forecast never reads the session. */
export async function isForecastViewableByCurrentVisitor(forecast: ForecastForVisibility): Promise<boolean> {
  return isForecastViewableByVisitor(forecast, {}) || isForecastViewableByVisitor(forecast, await getForecastVisitor())
}
