import type { NextRequest } from 'next/server'
import { createLogger } from '@/lib/logger'
import { notifyForecastCreationFailed } from '@/lib/services/telegram'

const log = createLogger('create-failure-alert')

/**
 * Alerts on the first failed attempt to create a forecast (daatan#2772). The stuck-user
 * detector (#1787) waits for three validation failures, and a user may give up before that.
 * Draft failures reported inside the express/generate stream answer 200, so that route calls
 * notifyForecastCreationFailed itself.
 */
const CREATE_STEPS: Array<{ pattern: RegExp; step: string }> = [
  { pattern: /^\/api\/forecasts\/express\/generate\/?$/, step: 'Draft' },
  { pattern: /^\/api\/forecasts\/import-market\/?$/, step: 'Import from a market' },
  { pattern: /^\/api\/forecasts\/?$/, step: 'Create' },
  { pattern: /^\/api\/forecasts\/[^/]+\/publish\/?$/, step: 'Publish' },
]

/** The step of forecast creation this request is, else null. */
export function createStep(method: string, pathname: string): string | null {
  if (method !== 'POST') return null
  return CREATE_STEPS.find((s) => s.pattern.test(pathname))?.step ?? null
}

/** What the user was working on. `copy` is a clone taken before the handler read the body. */
async function requestText(copy: NextRequest | Request): Promise<string | undefined> {
  try {
    const body = (await copy.json()) as Record<string, unknown> | null
    return [body?.claimText, body?.userInput, body?.url].find((v): v is string => typeof v === 'string' && v !== '')
  } catch {
    return undefined // No body (publish) or not JSON.
  }
}

/** Never throws: an alert must not change what the user gets back. */
export async function alertCreateFailure(input: {
  user: { id: string; name?: string | null }
  step: string
  status: number
  error: string
  requestCopy: NextRequest | Request
}): Promise<void> {
  try {
    notifyForecastCreationFailed({
      user: input.user,
      step: input.step,
      error: `${input.status}: ${input.error}`,
      text: await requestText(input.requestCopy),
    })
  } catch (err) {
    log.warn({ err, step: input.step }, 'Failed to send the creation-failure alert')
  }
}
