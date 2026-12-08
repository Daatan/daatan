/**
 * The Resend client and the one send path for every app email (daatan#2499).
 *
 * The SDK does not throw on an API failure: `emails.send()` resolves to `{ data: null, error }`
 * for a bad key, an unverified domain, an invalid `from` or a rate limit. The senders used to
 * only await it inside try/catch, so every refusal was logged as a sent email.
 */

import { Resend } from 'resend'
import type { createLogger } from '@/lib/logger'

type Logger = Pick<ReturnType<typeof createLogger>, 'info' | 'error'>

let _resend: Resend | null = null

/** Null when RESEND_API_KEY is unset: callers skip the email. */
export function getResend(): Resend | null {
  if (!process.env.RESEND_API_KEY) return null
  return (_resend ??= new Resend(process.env.RESEND_API_KEY))
}

export interface EmailMessage {
  from:    string
  to:      string
  subject: string
  html:    string
}

/**
 * Sends one email and logs the outcome; never throws. Returns Resend's email id, the key to the
 * email in Resend's dashboard, or null when Resend refused it or the call failed. `what` names
 * the email in the log ("password reset email"); `context` is added to every line and must not
 * hold the recipient's address.
 */
export async function sendEmail(
  client:  Resend,
  message: EmailMessage,
  log:     Logger,
  what:    string,
  context: Record<string, unknown> = {},
): Promise<string | null> {
  try {
    const { data, error } = await client.emails.send(message)
    if (error) {
      log.error(
        { ...context, resendError: { name: error.name, statusCode: error.statusCode, message: error.message } },
        `Resend refused the ${what}`,
      )
      return null
    }
    if (!data?.id) {
      log.error(context, `Resend returned no id for the ${what}`)
      return null
    }
    log.info({ ...context, resendId: data.id }, `Resend accepted the ${what}`)
    return data.id
  } catch (err) {
    log.error({ ...context, err }, `Failed to send the ${what}`)
    return null
  }
}
