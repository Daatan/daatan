import { NextRequest, NextResponse } from 'next/server'
import { createLogger } from '@/lib/logger'
import { env } from '@/env'
import { checkOracleHealth } from '@/lib/services/oracle'
import { notifyOraculForecastUnavailable } from '@/lib/services/telegram'
import { secretsMatch } from '@/lib/cron-auth'

const log = createLogger('cron-oracle-health')

/**
 * GET /api/cron/oracle-health
 *
 * Checks the TruthMachine Oracle /health endpoint and fires a Telegram alert
 * when unreachable or failing. The existing search-health cron covers search
 * provider credits; this covers the forecast Oracul itself.
 *
 * Uses the same Telegram cooldown mechanism as other alerts (5-min window), so
 * repeated calls fire at most one alert per window.
 *
 * Nothing calls this route: no workflow, no EventBridge schedule, and no crontab on
 * the prod box (this comment used to claim a 30-minute one). So the alert only fires
 * on a manual call.
 */
export async function GET(request: NextRequest) {
  const secret = request.headers.get('x-cron-secret')
  const expected = env.BOT_RUNNER_SECRET

  if (!expected || !secret || !secretsMatch(secret, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const healthy = await checkOracleHealth()

  log.info({ healthy }, 'Oracul health check')

  if (!healthy) {
    notifyOraculForecastUnavailable()
    log.warn('Oracul forecast unavailable — Telegram alert fired')
  }

  return NextResponse.json({ ok: true, healthy })
}
