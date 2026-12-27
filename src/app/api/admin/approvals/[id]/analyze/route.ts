import { NextResponse } from 'next/server'
import { apiError, handleRouteError } from '@/lib/api-error'
import { withAuth } from '@/lib/api-middleware'
import { aiResearchEnabled } from '@/lib/capabilities'
import { previewDraft } from '@/lib/services/draft-preview'

// POST /api/admin/approvals/[id]/analyze — a trial analysis of a pending draft; the forecast is not changed
export const POST = withAuth(async (_request, user, { params }) => {
  if (!aiResearchEnabled()) return apiError('AI features are not enabled on this instance', 404)
  try {
    const result = await previewDraft(params.id, user.id)
    return result.ok ? NextResponse.json(result.preview) : apiError(result.error, result.status)
  } catch (error) {
    return handleRouteError(error, 'Failed to analyze the draft')
  }
}, { roles: ['ADMIN', 'APPROVER'] })
