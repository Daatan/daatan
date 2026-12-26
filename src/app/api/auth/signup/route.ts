import { NextRequest, NextResponse } from 'next/server'
import bcrypt from 'bcryptjs'
import { registerSchema } from '@/lib/validations/auth'
import { apiError, handleRouteError } from '@/lib/api-error'
import { slugify } from '@/lib/utils/slugify'
import { createLogger } from '@/lib/logger'
import { notifyNewUserRegistered } from '@/lib/services/telegram'
import { findUserByEmail, findUsernameCollisions, registerUser } from '@/lib/services/user'
import { isReservedUsername } from '@/lib/daatan-account'
import { checkRateLimit, rateLimitResponse, clientIp } from '@/lib/rate-limit'
import { env } from '@/env'
import { isEmailDomainAllowed, isOpenSignupEnabled, parseAllowedDomains } from '@/lib/auth/access'
import { consumeInvite } from '@/lib/services/invite'
import { consentRecord } from '@/lib/auth/consent'
import { issueVerificationEmail } from '@/lib/services/auth-email'
import { getResend } from '@/lib/services/resend'

const log = createLogger('api-auth-signup')

export async function POST(req: NextRequest) {
  const rl = checkRateLimit(`signup:${clientIp(req)}`, 5, 60 * 60 * 1000)
  if (!rl.allowed) return rateLimitResponse(rl.resetAt)

  try {
    const body = await req.json()
    const validatedData = registerSchema.parse(body)
    const { name, email, password } = validatedData
    const inviteToken = typeof body.invite === 'string' ? body.invite.trim() : ''

    if (body.acceptedTerms !== true) {
      return apiError('You must accept the Terms of Service and Privacy Policy', 400)
    }

    // Domain allow-list (self-host). No-op when ALLOWED_EMAIL_DOMAINS is unset.
    if (!isEmailDomainAllowed(email, parseAllowedDomains(env.ALLOWED_EMAIL_DOMAINS))) {
      return apiError('Email domain not allowed', 403)
    }

    const existingUser = await findUserByEmail(email)
    if (existingUser) {
      return apiError('User with this email already exists', 400)
    }

    // Open-signup OR a valid single-use invite. No-op for SaaS (always open).
    // Checked after the email-collision guard so a duplicate signup never burns
    // an invite; consumeInvite is atomic, so concurrent reuse can't both win.
    if (!isOpenSignupEnabled(env.DAATAN_EDITION, env.SELF_HOST_OPEN_SIGNUP)) {
      if (!inviteToken || !(await consumeInvite(inviteToken))) {
        return apiError('Signup is invite-only', 403)
      }
    }

    const hashedPassword = await bcrypt.hash(password, 12)

    const baseUsername = slugify(name).replace(/-/g, '_')
    const baseSlug = slugify(name)

    const collisions = await findUsernameCollisions(baseUsername, baseSlug)

    const existingUsernames = collisions.map(c => c.username).filter((u): u is string => !!u)
    const existingSlugs = collisions.map(c => c.slug).filter((s): s is string => !!s)

    let username = baseUsername
    let slug = baseSlug
    let counter = 1

    while (existingUsernames.includes(username) || isReservedUsername(username)) {
      username = `${baseUsername}${counter}`
      counter++
    }

    counter = 1
    while (existingSlugs.includes(slug) || isReservedUsername(slug)) {
      slug = `${baseSlug}-${counter}`
      counter++
    }

    // Without a mail provider (some self-hosted installs) a confirmation link could never
    // arrive, so none is asked for.
    const verificationRequired = getResend() !== null

    const newUser = await registerUser({
      name, email, hashedPassword, username, slug,
      emailVerificationRequired: verificationRequired,
      ...consentRecord(),
    })

    log.info({ userId: newUser.id, email: newUser.email }, 'User registered successfully')

    notifyNewUserRegistered({
      email: newUser.email!,
      name: newUser.name,
      provider: 'credentials',
    })

    // The account exists by now: a failed send is reported, and the link can be asked for again.
    let emailSent = false
    if (verificationRequired) {
      try {
        emailSent = await issueVerificationEmail(email)
      } catch (err) {
        log.error({ err, userId: newUser.id }, 'Failed to issue the verification email')
      }
    }

    return NextResponse.json({
      verificationRequired,
      emailSent,
      id: newUser.id,
      name: newUser.name,
      email: newUser.email,
      username: newUser.username,
    }, { status: 201 })

  } catch (error) {
    return handleRouteError(error, 'Failed to register user')
  }
}
