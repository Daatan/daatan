import { CredentialsSignin, type User } from "next-auth"
import bcrypt from "bcryptjs"
import { prisma } from "@/lib/prisma"
import { createLogger } from "@/lib/logger"
import { checkRateLimit, clearRateLimit } from "@/lib/rate-limit"

const log = createLogger('auth-credentials')

export const SIGNIN_MAX_FAILURES = 10
export const SIGNIN_FAILURE_WINDOW_MS = 15 * 60_000
const MAX_EMAIL_LENGTH = 254

/** Reaches the sign-in form as `result.code`. Only ever thrown after the password matched. */
export class EmailNotVerifiedError extends CredentialsSignin {
  code = 'email_not_verified'
}

export async function authorizeCredentials(
  credentials: Partial<Record<"email" | "password", unknown>> | undefined,
): Promise<User | null> {
  if (!credentials?.email || !credentials?.password) {
    return null
  }

  const email = String(credentials.email)
  if (email.length > MAX_EMAIL_LENGTH) {
    return null
  }

  // Each attempt takes a slot before any DB or bcrypt work, so concurrent
  // attempts can't overshoot the limit; a successful sign-in frees the slots.
  const normalizedEmail = email.trim().toLowerCase()
  const throttleKey = `signin-fail:${normalizedEmail}`
  const slot = checkRateLimit(throttleKey, SIGNIN_MAX_FAILURES, SIGNIN_FAILURE_WINDOW_MS)
  if (!slot.allowed) {
    return null
  }

  const fail = () => {
    if (slot.remaining === 0) {
      log.warn({ email: normalizedEmail }, 'Credentials sign-in throttled after repeated failures')
    }
    return null
  }

  const user = await prisma.user.findUnique({
    where: { email }
  })

  if (!user || !user.password) {
    return fail()
  }

  const isValid = await bcrypt.compare(String(credentials.password), user.password)

  if (!isValid) {
    return fail()
  }

  clearRateLimit(throttleKey)

  if (user.emailVerificationRequired && !user.emailVerified) {
    throw new EmailNotVerifiedError()
  }

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    username: user.username,
    rs: user.rs,
    eloRating: user.eloRating,
  }
}
