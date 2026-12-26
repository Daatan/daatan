import type { JWT } from "next-auth/jwt"
import { prisma } from "@/lib/prisma"
import { createLogger } from "@/lib/logger"

const log = createLogger('auth')

const PROFILE_TTL_MS = 5 * 60 * 1000

/**
 * The Node-side part of the `jwt` callback: one user read per call.
 *
 * `sessionVersion` is compared on every call, so a password reset ends older sessions at their
 * next request. The profile fields cached in the token are re-read on sign-in, on `update()` and
 * every 5 minutes; in between only the version is selected.
 *
 * Returns null to end the session.
 */
export async function refreshSessionToken(
  token: JWT,
  { isSignIn, trigger }: { isSignIn: boolean; trigger?: string },
): Promise<JWT | null> {
  if (!token.sub) return token

  const cachedAt = token.cachedAt as number | undefined
  const stale = !cachedAt || Date.now() - cachedAt > PROFILE_TTL_MS
  // `update()` from the client (after an avatar upload, #2556) re-reads the row now instead of
  // waiting out the TTL. Its payload is ignored: everything below comes from the database.
  const reload = isSignIn || stale || trigger === 'update'

  try {
    const dbUser = await prisma.user.findUnique({
      where: { id: token.sub },
      select: reload
        ? { sessionVersion: true, role: true, username: true, name: true, image: true, avatarUrl: true, rs: true, eloRating: true }
        : { sessionVersion: true },
    })

    if (!dbUser) {
      token.userDeleted = true
      return token
    }

    // Tokens issued before the column existed carry no version and count as 0.
    if (isSignIn) token.sessionVersion = dbUser.sessionVersion
    else if ((token.sessionVersion ?? 0) !== dbUser.sessionVersion) return null

    if (!reload) return token

    token.role = dbUser.role
    token.username = dbUser.username
    token.name = dbUser.name ?? token.name
    token.picture = dbUser.avatarUrl || dbUser.image || token.picture
    token.rs = dbUser.rs
    token.eloRating = dbUser.eloRating
    token.cachedAt = Date.now()
    token.userDeleted = undefined
  } catch (error) {
    log.error({ err: error }, 'Error fetching user for JWT cache')
  }
  return token
}
