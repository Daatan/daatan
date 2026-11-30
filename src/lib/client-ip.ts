import type { NextRequest } from 'next/server'

/** Extract the real client IP from standard proxy headers. */
export function clientIp(request: NextRequest): string {
  return clientIpFromHeaders(request.headers)
}

/** Same as `clientIp`, for code that has the headers but no request (e.g. `await headers()`). */
export function clientIpFromHeaders(headers: Pick<Headers, 'get'>): string {
  return (
    headers.get('x-real-ip') ||
    headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  )
}
