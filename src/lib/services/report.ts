import { prisma } from '@/lib/prisma'
import type { ReportReason } from '@/lib/validations/report'

const forecastSelect = {
  id: true,
  slug: true,
  claimText: true,
  authorId: true,
  isPublic: true,
  status: true,
  author: { select: { isBot: true } },
} as const

/** What may be reported, with enough of it to check visibility and to notify. */
export async function findReportableForecast(id: string) {
  return prisma.prediction.findUnique({ where: { id }, select: forecastSelect })
}

export async function findReportableComment(id: string) {
  return prisma.comment.findUnique({
    where: { id },
    select: { id: true, text: true, authorId: true, deletedAt: true, prediction: { select: forecastSelect } },
  })
}

export async function createReport(data: {
  reporterId: string
  predictionId?: string
  commentId?: string
  reason: ReportReason
  details?: string
}) {
  return prisma.contentReport.create({ data, select: { id: true } })
}

export async function listOpenReports(target: 'comment' | 'forecast') {
  return prisma.contentReport.findMany({
    where: { closedAt: null, ...(target === 'comment' ? { commentId: { not: null } } : { predictionId: { not: null } }) },
    orderBy: { createdAt: 'asc' },
    take: 100,
    select: {
      id: true,
      reason: true,
      details: true,
      createdAt: true,
      reporter: { select: { name: true, username: true } },
      comment: { select: { text: true, deletedAt: true, prediction: { select: { id: true, slug: true } } } },
      prediction: { select: { id: true, slug: true, claimText: true } },
    },
  })
}

/** False when there is no open report with that id. */
export async function closeReport(id: string, closedById: string) {
  const { count } = await prisma.contentReport.updateMany({
    where: { id, closedAt: null },
    data: { closedAt: new Date(), closedById },
  })
  return count > 0
}
