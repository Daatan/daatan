/**
 * Auth email service — handles transactional emails and token management for
 * email verification and password reset flows.
 *
 * Unlike dispatchEmail(), this sends directly via Resend without checking
 * user.emailNotifications, because auth emails are always mandatory.
 */

import { randomBytes } from 'crypto'
import { prisma, type TransactionClient } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { getAppName, getAppUrl, getNoreplyEmail } from '@/lib/branding'
import { getResend, sendEmail } from '@/lib/services/resend'

const log = createLogger('auth-email')

// APP_ENV, not NEXT_PUBLIC_ENV: staging runs the same promoted Docker image as
// production, so this must read the runtime instance var — see src/env.ts.
const isStaging  = process.env.APP_ENV === 'staging'

const VERIFY_TTL_MS = 24 * 60 * 60_000
const SEND_TIMEOUT_MS = 10_000

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

export function generateToken(): string {
  return randomBytes(32).toString('hex')
}

/**
 * Creates (or replaces) a VerificationToken for the given email + purpose.
 * - 'verify' → identifier = email         (24h TTL recommended)
 * - 'reset'  → identifier = "reset:email" (1h TTL recommended)
 */
export async function createVerificationToken(
  email:   string,
  purpose: 'verify' | 'reset',
  ttlMs:   number,
): Promise<string> {
  const identifier = purpose === 'reset' ? `reset:${email}` : email
  const token      = generateToken()
  const expires    = new Date(Date.now() + ttlMs)

  // Replace any existing token for this identifier
  await prisma.verificationToken.deleteMany({ where: { identifier } })
  await prisma.verificationToken.create({ data: { identifier, token, expires } })

  return token
}

/**
 * Spends a single-use token and runs `apply` in the same transaction, so a failed write leaves
 * the link usable. False when the token is unknown, used or expired.
 */
async function consumeToken(
  identifier: string,
  token:      string,
  apply:      (tx: TransactionClient) => Promise<unknown>,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.verificationToken.deleteMany({
      where: { identifier, token, expires: { gt: new Date() } },
    })
    if (count === 0) return false
    await apply(tx)
    return true
  })
}

/** Also confirms the address (the link went to it) and ends the account's existing sessions. */
export async function resetUserPassword(email: string, token: string, hashedPassword: string): Promise<boolean> {
  return consumeToken(`reset:${email}`, token, (tx) =>
    tx.user.update({
      where: { email },
      data: { password: hashedPassword, emailVerified: new Date(), sessionVersion: { increment: 1 } },
    }),
  )
}

export async function confirmEmail(email: string, token: string): Promise<boolean> {
  return consumeToken(email, token, (tx) =>
    tx.user.update({ where: { email }, data: { emailVerified: new Date() } }),
  )
}

/** Creates a fresh confirmation link and emails it. False when it could not be sent. */
export async function issueVerificationEmail(email: string): Promise<boolean> {
  const token = await createVerificationToken(email, 'verify', VERIFY_TTL_MS)
  return sendVerificationEmail(email, token)
}

/** For "send the link again": does nothing unless the account is still waiting for it. */
export async function resendVerificationEmail(email: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { emailVerificationRequired: true, emailVerified: true },
  })
  if (!user?.emailVerificationRequired || user.emailVerified) return
  await issueVerificationEmail(email)
}

// ---------------------------------------------------------------------------
// Email senders
// ---------------------------------------------------------------------------

export async function sendVerificationEmail(to: string, token: string): Promise<boolean> {
  const client = getResend()
  if (!client) {
    log.warn('RESEND_API_KEY not set — skipping verification email')
    return false
  }

  const link    = `${getAppUrl()}/auth/verify-email?token=${token}&email=${encodeURIComponent(to)}`
  const subject = isStaging ? '[staging] Verify your email' : 'Verify your email'

  const send = sendEmail(client, {
    from: getNoreplyEmail(),
    to,
    subject,
    html: buildAuthEmail({
      title:      'Verify your email address',
      message:    `Click the button below to verify your email and activate your ${getAppName()} account. This link expires in 24 hours. If you did not create this account, do not confirm it.`,
      buttonText: 'Verify email',
      link,
    }),
  }, log, 'verification email')

  // Sign-up waits for this answer, so a provider that hangs must not hang the form.
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(resolve, SEND_TIMEOUT_MS, null) })
  const id = await Promise.race([send, timeout])
  clearTimeout(timer)
  return id !== null
}

export async function sendPasswordResetEmail(to: string, token: string): Promise<void> {
  const client = getResend()
  if (!client) {
    log.warn('RESEND_API_KEY not set — skipping password reset email')
    return
  }

  const link    = `${getAppUrl()}/auth/reset-password?token=${token}&email=${encodeURIComponent(to)}`
  const subject = isStaging ? '[staging] Reset your password' : 'Reset your password'

  await sendEmail(client, {
    from: getNoreplyEmail(),
    to,
    subject,
    html: buildAuthEmail({
      title:      'Reset your password',
      message:    'Click the button below to set a new password. This link expires in 1 hour. If you did not request a password reset, you can safely ignore this email.',
      buttonText: 'Reset password',
      link,
    }),
  }, log, 'password reset email')
}

// ---------------------------------------------------------------------------
// HTML builder
// ---------------------------------------------------------------------------

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function buildAuthEmail(params: {
  title:      string
  message:    string
  buttonText: string
  link:       string
}): string {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:system-ui,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 16px">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0"
             style="background:#fff;border-radius:12px;padding:40px;border:1px solid #e5e7eb">
        <tr><td>
          <h2 style="margin:0 0 16px;font-size:20px;color:#111827">${escapeHtml(params.title)}</h2>
          <p style="margin:0;font-size:15px;color:#4b5563;line-height:1.6">${escapeHtml(params.message)}</p>
          <p style="margin:32px 0 0">
            <a href="${params.link}"
               style="display:inline-block;padding:10px 20px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;font-size:14px">
              ${escapeHtml(params.buttonText)} &rarr;
            </a>
          </p>
          <hr style="margin:32px 0;border:none;border-top:1px solid #e5e7eb">
          <p style="margin:0;font-size:12px;color:#9ca3af">
            This is a security email from
            <a href="${getAppUrl()}" style="color:#6b7280">${escapeHtml(getAppName())}</a>.
            If you did not request this, you can safely ignore it.
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`
}
