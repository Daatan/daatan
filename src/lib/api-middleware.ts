import { NextRequest, NextResponse } from 'next/server'
import type { Session } from 'next-auth'
import { auth } from '@/auth'
import { apiError, handleRouteError } from '@/lib/api-error'
import { createLogger } from '@/lib/logger'
import { notifyServerError, notifySecurityError } from '@/lib/services/telegram'
import { recordValidationFailure, stuckUserRouteLabel } from '@/lib/services/stuck-user-alert'
import { alertCreateFailure, createStep } from '@/lib/services/create-failure-alert'
import { clientIp } from '@/lib/client-ip'
import { z } from 'zod'
import type { UserRole } from '@prisma/client'
import type { AuthUser } from '@/lib/types/user'

export type { AuthUser }

const log = createLogger('api-middleware')

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** Route handler context with typed params (resolved). */
export interface RouteContext {
  params: Record<string, string>
}

/** Raw Next.js 15 context where params is always a Promise. */
interface RawRouteContext {
  params: Promise<Record<string, string>>
}

/** Options for the withAuth wrapper. */
interface WithAuthOptions {
  /** Allowed roles. If empty/undefined, any authenticated user is allowed. */
  roles?: UserRole[]
}

/**
 * Wrap a route handler with authentication and optional role checks.
 * Eliminates the auth() + null check + role check boilerplate.
 */
export function withAuth(
  handler: (
    request: NextRequest,
    user: AuthUser,
    context: RouteContext,
  ) => Promise<NextResponse | Response>,
  options?: WithAuthOptions,
) {
  return async (request: NextRequest, rawContext: RawRouteContext) => {
    let session: Session | null = null
    // Taken before the handler reads the body, for the creation-failure alert (daatan#2772).
    const step = createStep(request.method, request.nextUrl.pathname)
    let requestCopy: Request | null = null
    try {
      session = await auth()

      if (!session?.user?.id) {
        // Logged, not pushed to Telegram: signed-out visitors and crawlers reach these routes all
        // day, and one ping per path told nobody who was calling. Repeated refusals from one
        // client are alerted on from the access logs, outside the app.
        log.warn(
          { pathname: request.nextUrl.pathname, method: request.method, ip: clientIp(request) },
          'Missing session in withAuth',
        )
        return apiError('Unauthorized', 401)
      }

      const user = session.user as AuthUser

      if (options?.roles && options.roles.length > 0) {
        if (!options.roles.includes(user.role)) {
          // A signed-in account calling a route above its role: rare, so it still pings, now
          // with the client IP.
          const pathname = request.nextUrl.pathname
          const ip = clientIp(request)
          log.warn(
            { pathname, method: request.method, userId: user.id, role: user.role, requires: options.roles, ip },
            'Insufficient role in withAuth',
          )
          notifySecurityError(
            pathname,
            403,
            `Insufficient permissions (requires: ${options.roles.join(', ')})`,
            { id: user.id, email: user.email },
            ip,
          )
          return apiError('Forbidden: Insufficient permissions', 403)
        }
      }

      // Audit trail: one line per authenticated write (who, what, from where).
      // Reads are not logged — too noisy for the value.
      if (WRITE_METHODS.has(request.method)) {
        log.info(
          { userId: user.id, method: request.method, pathname: request.nextUrl.pathname, ip: clientIp(request) },
          'Authenticated API write',
        )
      }

      const context: RouteContext = { params: await rawContext.params }
      if (step) requestCopy = request.clone()
      const response = await handler(request, user, context)
      if (response.status === 400) await trackValidationFailure(request, user, response)
      if (step && requestCopy && response.status >= 400) {
        await alertCreateFailure({ user, step, status: response.status, error: await failureIssue(response), requestCopy })
      }
      return response
    } catch (error) {
      const pathname = request.nextUrl.pathname
      log.error({
        err: error,
        url: pathname,
        userId: session?.user?.id,
      }, 'API route error caught in withAuth middleware')
      // Notify TG for unexpected 500-level errors (not user input/auth errors)
      if (error instanceof Error && !(error instanceof z.ZodError)) {
        notifyServerError(pathname, error)
      }
      const response = handleRouteError(error)
      if (session?.user?.id && response.status === 400) {
        await trackValidationFailure(request, session.user as AuthUser, response)
      }
      if (step && requestCopy && session?.user?.id) {
        // An unexpected error answers with a generic text; the alert carries the real one.
        const issue = response.status < 500 ? await failureIssue(response) : error instanceof Error ? error.message : String(error)
        await alertCreateFailure({ user: session.user as AuthUser, step, status: response.status, error: issue, requestCopy })
      }
      return response
    }
  }
}

/** Feed 400s on the forecast create/publish path to the stuck-user detector (#1787).
 *  ZodErrors and handler-returned 400s are both user-input failures that never
 *  reach notifyServerError, so repeated ones would otherwise go unseen. */
async function trackValidationFailure(request: NextRequest, user: AuthUser, response: Response): Promise<void> {
  const route = stuckUserRouteLabel(request.method, request.nextUrl.pathname)
  if (!route) return
  recordValidationFailure({ user, route, issue: await failureIssue(response) })
}

/** The first field error of a failed response, else its error text. */
async function failureIssue(response: Response): Promise<string> {
  const fallback = `HTTP ${response.status}`
  try {
    const body = await response.clone().json() as { error?: unknown; details?: Array<{ path?: unknown[]; message?: unknown }> }
    const first = body.details?.[0]
    return first
      ? `${(first.path ?? []).join('.') || '(root)'}: ${String(first.message)}`
      : typeof body.error === 'string' ? body.error : fallback
  } catch {
    return fallback // Non-JSON body.
  }
}
