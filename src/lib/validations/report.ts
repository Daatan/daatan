import { z } from 'zod'

export const REPORT_REASONS = ['spam', 'abuse', 'unlawful', 'infringement', 'other'] as const
export type ReportReason = (typeof REPORT_REASONS)[number]
export const REPORT_DETAILS_MAX = 1000

export const createReportSchema = z
  .object({
    predictionId: z.string().min(1).optional(),
    commentId: z.string().min(1).optional(),
    reason: z.enum(REPORT_REASONS),
    details: z.string().trim().max(REPORT_DETAILS_MAX).optional(),
  })
  .refine((d) => !d.predictionId !== !d.commentId, 'Report exactly one comment or forecast')
