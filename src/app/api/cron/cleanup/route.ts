import { NextRequest, NextResponse } from 'next/server'
import { cleanupOldNotifications } from '@/lib/services/notification'
import { createLogger } from '@/lib/logger'
import { env } from '@/env'
import { secretsMatch } from '@/lib/cron-auth'

const log = createLogger('cron-cleanup')

/**
 * GET /api/cron/cleanup
 * Deletes notifications older than 90 days.
 * Protected by x-cron-secret header (same secret as BOT_RUNNER_SECRET).
 *
 * Nothing calls this route: no workflow, no EventBridge schedule, and no crontab on
 * the prod box (this comment used to claim a daily 03:00 one). Scheduling it is a
 * separate decision — the first run would delete the whole >90-day backlog at once.
 */
export async function GET(request: NextRequest) {
  const secret = request.headers.get('x-cron-secret')
  const expected = env.BOT_RUNNER_SECRET

  if (!expected || !secret || !secretsMatch(secret, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const deleted = await cleanupOldNotifications(90)
    log.info({ deleted }, 'Cron cleanup completed')
    return NextResponse.json({ ok: true, deleted })
  } catch (err) {
    log.error({ err }, 'Cron cleanup failed')
    return NextResponse.json({ error: String(err) }, { status: 500 })
  }
}
