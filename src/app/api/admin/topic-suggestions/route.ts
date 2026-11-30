import { NextResponse, type NextRequest } from 'next/server'
import { env } from '@/env'
import { withAuth } from '@/lib/api-middleware'
import { handleRouteError } from '@/lib/api-error'
import { secretsMatch } from '@/lib/cron-auth'
import { parseOptionalJsonBody } from '@/lib/api-body'
import { topicSuggestionsBodySchema } from '@/lib/validations/api-inputs'
import { SUGGEST_DEFAULTS, findTopicSuggestions } from '@/lib/services/topic-suggestions/suggest'
import { createTopicDrafts, expireStaleTopicDrafts } from '@/lib/services/topic-suggestions/drafts'

async function run(request: NextRequest) {
  const { mode, ...knobs } = await parseOptionalJsonBody(request, topicSuggestionsBodySchema)
  const result = await findTopicSuggestions({ ...SUGGEST_DEFAULTS, ...knobs })
  // `mode` is echoed so the workflow can tell an older server, which ignores it, from a run
  // that drafted nothing.
  if (mode !== 'apply') return NextResponse.json({ ...result, mode: 'dry-run' })
  const expired = await expireStaleTopicDrafts(new Date())
  const { drafts, errors } = await createTopicDrafts(result.suggestions)
  return NextResponse.json({ ...result, mode: 'apply', drafts, draftErrors: errors, expired })
}

const authed = withAuth(async (request: NextRequest) => {
  try {
    return await run(request)
  } catch (error) {
    return handleRouteError(error, 'Topic suggestions failed')
  }
}, { roles: ['ADMIN'] })

/**
 * This week's stories and the open forecast questions they raise (daatan#2308).
 * `{ days?, threshold?, minSources?, maxClusters?, mode? }`, defaults in `SUGGEST_DEFAULTS`.
 * **`mode` defaults to `dry-run`**, which writes nothing; `apply` saves each suggestion as a
 * private PENDING_APPROVAL draft by the Daatan account and lists them in `drafts`, after voiding
 * the pending drafts whose deadline is under EXPIRY_HORIZON_DAYS away (`expired`).
 *
 * Auth: an ADMIN session, OR the `x-cron-secret` (BOT_RUNNER_SECRET) header, so the
 * `topic-suggestions` workflow can drive it — same pattern as the retro candidates route.
 */
export async function POST(request: NextRequest) {
  const secret = request.headers.get('x-cron-secret')
  if (secret && env.BOT_RUNNER_SECRET && secretsMatch(secret, env.BOT_RUNNER_SECRET)) {
    try {
      return await run(request)
    } catch (error) {
      return handleRouteError(error, 'Topic suggestions failed')
    }
  }
  return authed(request, { params: Promise.resolve({}) })
}
