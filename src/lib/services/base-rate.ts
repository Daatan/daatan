import type { ClaimArchetype } from '@prisma/client'
import { createLogger } from '@/lib/logger'
import { prisma } from '@/lib/prisma'

const log = createLogger('base-rate')

/** Spread-ready `{ base_rate }` for an Oracul request: the share of resolved questions of
 *  this archetype that came true (daatan#1644 item 2.6), or `{}` when none has resolved.
 *
 *  Uses the view's all-tags row: a question has several tags and the field holds one number,
 *  while a single threshold tag has fewer than 5 resolved questions (2026-12-28).
 *
 *  Never throws. Retro accepts the field and does not use it, so a failed lookup must not
 *  cost a forecast. */
export async function withBaseRate(
  archetype: ClaimArchetype | null | undefined,
): Promise<{ base_rate?: number }> {
  if (!archetype) return {}
  try {
    const [row] = await prisma.$queryRaw<{ base_rate: number }[]>`
      SELECT base_rate FROM archetype_tag_base_rates
      WHERE claim_archetype = ${archetype} AND tag_id IS NULL`
    return row ? { base_rate: row.base_rate } : {}
  } catch (err) {
    log.warn({ err, archetype }, 'event=base_rate_lookup_failed')
    return {}
  }
}
