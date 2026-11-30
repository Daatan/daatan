import { Prisma, type PredictionStatus } from '@prisma/client'

/**
 * Statuses where the forecast hasn't been published to the public yet.
 * These pages have no useful crawl content and no committed users yet, so
 * we 404 them for unrelated visitors to avoid Google's "Soft 404" verdict.
 *
 * VOID and UNRESOLVABLE are deliberately excluded: those forecasts were
 * once active and may have committed users who legitimately need to look
 * back at what happened. They stay reachable with `robots: { index: false }`
 * (handled in generateMetadata) and rely on the rich SSR content from
 * comments + situation snapshots to not look like a Soft 404.
 */
export const UNPUBLISHED_STATUSES: readonly PredictionStatus[] = ['DRAFT', 'PENDING_APPROVAL']

export interface VisitorContext {
  userId?: string | null
  role?: 'ADMIN' | 'APPROVER' | string | null
}

export type ForecastForVisibility = { isPublic: boolean; status: string } & (
  | { authorId: string }
  | { author: { id: string } }
)

export function isPrivilegedVisitor(visitor: VisitorContext): boolean {
  return visitor.role === 'ADMIN' || visitor.role === 'APPROVER'
}

export function isForecastViewableByVisitor(
  forecast: ForecastForVisibility,
  visitor: VisitorContext,
): boolean {
  const authorId = 'authorId' in forecast ? forecast.authorId : forecast.author.id
  const isOwner = visitor.userId != null && visitor.userId === authorId
  if (isOwner || isPrivilegedVisitor(visitor)) return true

  if (!forecast.isPublic) return false
  if ((UNPUBLISHED_STATUSES as readonly string[]).includes(forecast.status)) return false

  return true
}

/** `visibleForecastWhere` for an anonymous visitor, for pages that render the same for everyone. */
export function publishedForecastWhere(): Prisma.PredictionWhereInput {
  return { isPublic: true, status: { notIn: [...UNPUBLISHED_STATUSES] } }
}

/**
 * `publishedForecastWhere` as a raw-SQL condition, for queries that alias `predictions` as `p`.
 */
export const PUBLISHED_FORECAST_SQL = Prisma.sql`p."isPublic" AND p.status::text NOT IN (${Prisma.join([...UNPUBLISHED_STATUSES])})`

/**
 * The same rule as `isForecastViewableByVisitor`, as a Prisma filter for list queries.
 * `undefined` for privileged visitors: they see every forecast.
 */
export function visibleForecastWhere(visitor: VisitorContext): Prisma.PredictionWhereInput | undefined {
  if (isPrivilegedVisitor(visitor)) return undefined
  const published = publishedForecastWhere()
  return visitor.userId ? { OR: [{ authorId: visitor.userId }, published] } : published
}
