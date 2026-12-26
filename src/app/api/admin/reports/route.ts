import { NextResponse } from 'next/server'
import { withAuth } from '@/lib/api-middleware'
import { listOpenReports } from '@/lib/services/report'

export const GET = withAuth(async (req) => {
  const target = new URL(req.url).searchParams.get('target') === 'forecast' ? 'forecast' : 'comment'
  return NextResponse.json({ reports: await listOpenReports(target) })
}, { roles: ['ADMIN', 'RESOLVER', 'APPROVER'] })
