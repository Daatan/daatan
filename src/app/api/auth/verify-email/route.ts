import { NextRequest, NextResponse } from 'next/server'
import { verifyEmailSchema } from '@/lib/validations/auth'
import { confirmEmail } from '@/lib/services/auth-email'
import { handleRouteError } from '@/lib/api-error'
import { checkRateLimit, rateLimitResponse, clientIp } from '@/lib/rate-limit'

/** A POST from the confirmation page, not the emailed link itself: mail scanners open links. */
export async function POST(req: NextRequest) {
  const rl = checkRateLimit(`verify-email:${clientIp(req)}`, 20, 60 * 60_000)
  if (!rl.allowed) return rateLimitResponse(rl.resetAt)

  try {
    const { email, token } = verifyEmailSchema.parse(await req.json())
    if (!(await confirmEmail(email, token))) {
      return NextResponse.json({ error: 'Invalid or expired link' }, { status: 400 })
    }
    return NextResponse.json({ ok: true })
  } catch (err) {
    return handleRouteError(err, 'Failed to verify the email')
  }
}
