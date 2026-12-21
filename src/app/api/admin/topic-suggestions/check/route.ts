import { NextResponse, type NextRequest } from 'next/server'
import { env } from '@/env'
import { withAuth } from '@/lib/api-middleware'
import { handleRouteError } from '@/lib/api-error'
import { secretsMatch } from '@/lib/cron-auth'
import { parseOptionalJsonBody } from '@/lib/api-body'
import { topicDraftCheckBodySchema } from '@/lib/validations/api-inputs'
import { removeAnsweredTopicDrafts } from '@/lib/services/topic-suggestions/answered'

async function run(request: NextRequest) {
  const { mode = 'dry-run', after } = await parseOptionalJsonBody(request, topicDraftCheckBodySchema)
  const result = await removeAnsweredTopicDrafts({ apply: mode === 'apply', after })
  return NextResponse.json({ ...result, mode })
}

const authed = withAuth(async (request: NextRequest) => {
  try {
    return await run(request)
  } catch (error) {
    return handleRouteError(error, 'Topic draft check failed')
  }
}, { roles: ['ADMIN'] })

/**
 * Is the answer to a waiting topic draft already known? (daatan#2620). `{ mode?, after? }`.
 * **`mode` defaults to `dry-run`**, which writes nothing; `apply` voids those drafts, each with a
 * line in the clean Telegram channel. One call checks what fits its time budget and returns
 * `next`; pass that as `after` to go on.
 *
 * Auth: an ADMIN session, OR the `x-cron-secret` (BOT_RUNNER_SECRET) header, like the topic run
 * itself. Driven daily by `topic-suggestions.yml`, right after the new drafts are saved.
 */
export async function POST(request: NextRequest) {
  const secret = request.headers.get('x-cron-secret')
  if (secret && env.BOT_RUNNER_SECRET && secretsMatch(secret, env.BOT_RUNNER_SECRET)) {
    try {
      return await run(request)
    } catch (error) {
      return handleRouteError(error, 'Topic draft check failed')
    }
  }
  return authed(request, { params: Promise.resolve({}) })
}
