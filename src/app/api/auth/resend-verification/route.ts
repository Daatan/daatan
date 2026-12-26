import { NextRequest, NextResponse, after } from 'next/server'
import { forgotPasswordSchema } from '@/lib/validations/auth'
import { resendVerificationEmail } from '@/lib/services/auth-email'
import { handleRouteError } from '@/lib/api-error'
import { createLogger } from '@/lib/logger'
import { checkRateLimit, rateLimitResponse, clientIp } from '@/lib/rate-limit'

const log = createLogger('resend-verification')

const HOUR_MS = 60 * 60_000

/**
 * The answer is the same for an unknown address, a confirmed one and a waiting one, and the
 * lookup and send run after it, so response time does not differ either.
 */
export async function POST(req: NextRequest) {
  const rl = checkRateLimit(`resend-verification:${clientIp(req)}`, 5, HOUR_MS)
  if (!rl.allowed) return rateLimitResponse(rl.resetAt)

  try {
    const { email } = forgotPasswordSchema.parse(await req.json())

    // Counted for any address, existing or not.
    const perAddress = checkRateLimit(`resend-verification-to:${email}`, 3, HOUR_MS)
    if (!perAddress.allowed) return rateLimitResponse(perAddress.resetAt)

    after(async () => {
      try {
        await resendVerificationEmail(email)
      } catch (err) {
        log.error({ err }, 'resend-verification error')
      }
    })

    return NextResponse.json({ ok: true })
  } catch (err) {
    return handleRouteError(err, 'Failed to resend the verification email')
  }
}
