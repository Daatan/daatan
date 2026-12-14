import { PrismaClient, Prisma } from '@prisma/client'
import { env } from '@/env'
import { logPrismaErrorEvent } from '@/lib/prisma-log'
import { displayAvatar } from '@/lib/avatar-src'

// Create Prisma client using the pg driver adapter (required by Prisma v7).
// pg and @prisma/adapter-pg are loaded via require() inside the function body
// so webpack does not statically bundle them (they use Node.js built-ins that
// are unavailable in the edge runtime compilation).
const createPrismaClient = () => {
  const { Pool } = require('pg') as typeof import('pg')
  const { PrismaPg } = require('@prisma/adapter-pg') as typeof import('@prisma/adapter-pg')
  const pool = new Pool({ connectionString: env.DATABASE_URL })
  const adapter = new PrismaPg(pool)
  // 'error' is event-emitted (not stdout) so the expected P2002 claim
  // collisions from evidence-pool.ts can be dropped before they hit the log —
  // see prisma-log.ts and daatan#1502. query/warn keep their stdout behavior.
  const client = new PrismaClient<Prisma.PrismaClientOptions, 'error'>({
    adapter,
    log:
      env.NODE_ENV === 'development'
        ? ['query', 'warn', { emit: 'event', level: 'error' }]
        : [{ emit: 'event', level: 'error' }],
  })
  client.$on('error', logPrismaErrorEvent)
  // Every read of `user.image`, nested ones included, returns the avatar to show: the uploaded
  // `avatarUrl` if there is one, else the sign-in provider's picture (#2556). Writes are unchanged,
  // and nothing in the app needs the provider's URL on its own.
  return client.$extends({
    result: {
      user: {
        image: { needs: { image: true, avatarUrl: true }, compute: displayAvatar },
      },
    },
  })
}

export type AppPrismaClient = ReturnType<typeof createPrismaClient>
/** The client an interactive `prisma.$transaction(async (tx) => …)` passes; use it, not `Prisma.TransactionClient`. */
export type TransactionClient = Parameters<
  Extract<Parameters<AppPrismaClient['$transaction']>[0], (...args: never[]) => unknown>
>[0]

declare global {
  var prismaClient: AppPrismaClient | undefined
}

// Use cached client in development to prevent hot-reload connection exhaustion
export const prisma: AppPrismaClient = global.prismaClient ?? createPrismaClient()

if (env.NODE_ENV !== 'production') {
  global.prismaClient = prisma
}

export default prisma
