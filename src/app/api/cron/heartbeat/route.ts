import { NextRequest, NextResponse } from 'next/server'
import { createLogger } from '@/lib/logger'
import { env } from '@/env'
import { notifyDailySummary } from '@/lib/services/telegram'
import { getOraculSearchHealth } from '@/lib/services/oracleSearch'
import { prisma } from '@/lib/prisma'
import { secretsMatch } from '@/lib/cron-auth'

const log = createLogger('cron-heartbeat')

/**
 * GET /api/cron/heartbeat
 *
 * Sends a "server is alive" Telegram message directly from the app process
 * running on EC2.
 *
 * The only trigger is GitHub Actions (.github/workflows/heartbeat.yml): its cron
 * asks for 09:00 UTC daily, and GitHub starts it 6–12 h late (Nov 2026). A GitHub
 * Actions outage therefore stops the heartbeat too. No EC2 crontab calls it; one
 * would make it independent of GitHub:
 *   0 12 * * * curl -sf -H "x-cron-secret: $BOT_RUNNER_SECRET" https://daatan.com/api/cron/heartbeat
 *
 * Protected by x-cron-secret header (same secret as BOT_RUNNER_SECRET).
 */
export async function GET(request: NextRequest) {
  const secret = request.headers.get('x-cron-secret')
  const expected = env.BOT_RUNNER_SECRET

  if (!expected || !secret || !secretsMatch(secret, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const version = env.NEXT_PUBLIC_APP_VERSION || 'unknown'
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000)

  const [newUsers, published, commitments, resolutions, health] = await Promise.all([
    prisma.user.count({ where: { createdAt: { gte: since } } }),
    prisma.prediction.count({ where: { publishedAt: { gte: since } } }),
    prisma.commitment.count({ where: { createdAt: { gte: since } } }),
    prisma.prediction.count({ where: { resolvedAt: { gte: since } } }),
    getOraculSearchHealth(),
  ])

  const search = health
    ? { usable: health.usable_count, total: Object.keys(health.providers).length }
    : null

  notifyDailySummary({ version, newUsers, published, commitments, resolutions, search })
  log.info({ version, newUsers, published, commitments, resolutions }, 'Daily summary sent')

  return NextResponse.json({ ok: true, version, newUsers, published, commitments, resolutions })
}
