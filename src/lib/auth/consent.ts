import { cookies } from 'next/headers'
import { prisma } from '@/lib/prisma'
import { LEGAL_LAST_UPDATED } from '@/components/legal/version'
import { CONSENT_COOKIE } from './consent-cookie'

/** What a new account's row records. */
export function consentRecord() {
  return { termsAcceptedAt: new Date(), termsVersion: LEGAL_LAST_UPDATED }
}

/** True when this request comes from a ticked box next to the current texts. */
export async function hasConsentCookie(): Promise<boolean> {
  return (await cookies()).get(CONSENT_COOKIE)?.value === LEGAL_LAST_UPDATED
}

/**
 * True when a Google sign-in would create an account without consent. An existing Google
 * account, or an existing user with that email, is never blocked (the latter is refused by
 * Auth.js itself as OAuthAccountNotLinked).
 */
export async function isUnconsentedGoogleSignUp(
  providerAccountId: string,
  email: string | null | undefined,
): Promise<boolean> {
  const account = await prisma.account.findUnique({
    where: { provider_providerAccountId: { provider: 'google', providerAccountId } },
    select: { userId: true },
  })
  if (account) return false
  if (email && (await prisma.user.findUnique({ where: { email }, select: { id: true } }))) return false
  return !(await hasConsentCookie())
}
