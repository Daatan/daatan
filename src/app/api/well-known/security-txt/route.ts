import { connection } from 'next/server'
import { getAppUrl } from '@/lib/branding'
import { isSelfHosted } from '@/lib/edition'

export const SECURITY_CONTACT = 'mailto:security@daatan.com'
/** RFC 9116 recommends an Expires value less than a year out. */
const EXPIRES_AFTER_DAYS = 180

/**
 * RFC 9116 security.txt, served at /.well-known/security.txt via the rewrite in
 * next.config.js (Next's static server 404s dot-prefixed public/ paths — see the
 * assetlinks route). Built per request: Expires rolls forward from today, and
 * the contact is daatan.com's, so a self-hosted install serves none (404).
 */
export async function GET() {
  await connection()
  if (isSelfHosted()) {
    return new Response('Not Found', { status: 404 })
  }
  const expires = new Date(Date.now() + EXPIRES_AFTER_DAYS * 24 * 60 * 60 * 1000)
  expires.setUTCHours(0, 0, 0, 0)
  const body = [
    `Contact: ${SECURITY_CONTACT}`,
    `Expires: ${expires.toISOString()}`,
    'Preferred-Languages: en, he, ru',
    `Canonical: ${getAppUrl()}/.well-known/security.txt`,
    '',
  ].join('\n')
  return new Response(body, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  })
}
