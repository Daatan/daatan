import { headers } from 'next/headers'
import { createLogger } from '@/lib/logger'
import { clientIpFromHeaders } from '@/lib/client-ip'

const log = createLogger('auth-audit')

interface SignInAuditInput {
  userId: string | undefined
  provider: string | undefined
  isNewUser?: boolean
}

/**
 * One structured log line per successful sign-in: which account, which provider,
 * from which address. Sessions are JWTs, so nothing else records a sign-in — the
 * `sessions` table stays empty and nginx logs show the request but not the account.
 *
 * Called from the NextAuth `signIn` event, which gets no request object; the client
 * address comes from the request-scoped `headers()` (the OAuth callback and the
 * credentials POST both run inside a route handler). Never throws: an audit line
 * must not be able to fail a sign-in.
 */
export async function logSignIn({ userId, provider, isNewUser }: SignInAuditInput): Promise<void> {
  try {
    let ip = 'unknown'
    try {
      ip = clientIpFromHeaders(await headers())
    } catch {
      // Outside a request scope (scripts, tests) — keep 'unknown'.
    }
    log.info(
      { userId: userId ?? null, provider: provider ?? 'unknown', ip, isNewUser: Boolean(isNewUser) },
      'User signed in',
    )
  } catch {
    // Logging must never break authentication.
  }
}
