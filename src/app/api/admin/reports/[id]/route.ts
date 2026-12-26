import { NextResponse } from 'next/server'
import { withAuth } from '@/lib/api-middleware'
import { apiError } from '@/lib/api-error'
import { closeReport } from '@/lib/services/report'

/** Closes a report. It changes nothing about the reported item. */
export const PATCH = withAuth(async (_req, user, { params }) => {
  if (!(await closeReport(params.id, user.id))) return apiError('Report not found', 404)
  return NextResponse.json({ success: true })
}, { roles: ['ADMIN', 'RESOLVER', 'APPROVER'] })
