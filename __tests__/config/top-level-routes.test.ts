// @vitest-environment node
/**
 * The proxy answers 404 for any first path segment not listed in
 * src/lib/top-level-routes.ts. A route, public file or locale added without
 * updating that list would silently 404 in production, so these tests derive
 * the real set from the filesystem and config and compare.
 */

import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'
import fs from 'fs'
import path from 'path'
import {
  APP_ROUTE_SEGMENTS,
  LOCALE_SEGMENTS,
  PUBLIC_SEGMENTS,
  isUnknownTopLevelPath,
  notFoundResponse,
} from '../../src/lib/top-level-routes'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(__dirname, '../..')
const APP_DIR = path.join(ROOT, 'src/app')

/** Root metadata file conventions and the URL each one serves. */
const METADATA_FILES: Record<string, string> = {
  robots: 'robots.txt',
  sitemap: 'sitemap.xml',
  manifest: 'manifest.webmanifest',
  'opengraph-image': 'opengraph-image',
  'twitter-image': 'twitter-image',
  icon: 'icon',
  'apple-icon': 'apple-icon',
}

/** First segments served by src/app: route dirs, route groups' children, metadata files. */
function appSegments(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = entry.name
    if (entry.isDirectory()) {
      if (name.startsWith('(') && name.endsWith(')')) {
        out.push(...appSegments(path.join(dir, name)))
        continue
      }
      // Dynamic segments ([locale]) are covered by LOCALE_SEGMENTS; private
      // (_x), parallel (@x) and test folders serve no URL.
      if (name.startsWith('[') || name.startsWith('_') || name.startsWith('@') || name === '__tests__') continue
      out.push(name)
      continue
    }
    const base = name.replace(/\.(tsx?|jsx?|txt|xml|webmanifest|png|jpe?g|ico|svg)$/, '')
    if (base in METADATA_FILES) out.push(METADATA_FILES[base])
  }
  return out
}

describe('top-level route allowlist matches the app', () => {
  it('APP_ROUTE_SEGMENTS equals the first segments src/app serves', () => {
    const expected = [...new Set(appSegments(APP_DIR))].sort()
    expect(
      [...APP_ROUTE_SEGMENTS].sort(),
      'src/lib/top-level-routes.ts APP_ROUTE_SEGMENTS is out of date with src/app. ' +
        'Add the new route there, or the proxy will answer it with 404.',
    ).toEqual(expected)
  })

  it('PUBLIC_SEGMENTS equals the top-level entries of public/', () => {
    const expected = fs.readdirSync(path.join(ROOT, 'public')).sort()
    expect(
      [...PUBLIC_SEGMENTS].sort(),
      'src/lib/top-level-routes.ts PUBLIC_SEGMENTS is out of date with public/.',
    ).toEqual(expected)
  })

  it('LOCALE_SEGMENTS equals ALLOWED_LOCALES in the [locale] layout', () => {
    const src = fs.readFileSync(path.join(APP_DIR, '[locale]/layout.tsx'), 'utf-8')
    const match = src.match(/ALLOWED_LOCALES\s*=\s*\[([^\]]*)\]/)
    expect(match, 'ALLOWED_LOCALES not found in src/app/[locale]/layout.tsx').not.toBeNull()
    const locales = [...match![1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]).sort()
    expect([...LOCALE_SEGMENTS].sort()).toEqual(locales)
  })

  it('every rewrite source in next.config.js passes the proxy', async () => {
    // Rewrites run after the proxy, so a rewrite whose first segment is not
    // allowlisted would never be reached. (Redirects run before it.)
    const nextConfig = require(path.join(ROOT, 'next.config.js'))
    const rewrites = await nextConfig.rewrites()
    const list = Array.isArray(rewrites)
      ? rewrites
      : [...(rewrites.beforeFiles ?? []), ...(rewrites.afterFiles ?? []), ...(rewrites.fallback ?? [])]
    for (const { source } of list) {
      expect(isUnknownTopLevelPath(source), `rewrite source ${source} would be 404ed by the proxy`).toBe(false)
    }
  })
})

describe('isUnknownTopLevelPath', () => {
  it.each([
    '/',
    '/forecasts',
    '/forecasts/some-slug',
    '/he',
    '/ru/leaderboard',
    '/eo/forecasts/x',
    '/api/health',
    '/_next/static/chunks/a.js',
    '/__nextjs_original-stack-frame',
    '/.well-known/assetlinks.json',
    '/.well-known/security.txt',
    '/sw.js',
    '/robots.txt',
    '/opengraph-image',
  ])('lets %s through', (p) => {
    expect(isUnknownTopLevelPath(p)).toBe(false)
  })

  it.each([
    '/.env',
    '/.git/config',
    '/wp-admin',
    '/wp-login.php',
    '/digest',
    '/forecast',
    '/en',
    '/About',
    '/_not-found',
    '/admin.php',
  ])('flags %s as unknown', (p) => {
    expect(isUnknownTopLevelPath(p)).toBe(true)
  })
})

describe('unknown-path 404', () => {
  it('notFoundResponse is a noindex HTML 404 linking home', async () => {
    const res = notFoundResponse()
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('x-robots-tag')).toBe('noindex')
    const body = await res.text()
    expect(body).toContain('<meta name="robots" content="noindex">')
    expect(body).toContain('href="/"')
  })

  it('the proxy answers unknown paths directly and never rewrites them', () => {
    // A proxy rewrite is fetched back through nginx in production; rewriting an
    // unknown path to /_not-found re-entered the proxy and looped (502/429).
    const src = fs.readFileSync(path.join(ROOT, 'src/proxy.ts'), 'utf-8')
    const branch = src.match(/if \(isUnknownTopLevelPath\(pathname\)\) \{([\s\S]*?)\n  \}/)
    expect(branch, 'unknown-path branch not found in src/proxy.ts').not.toBeNull()
    expect(branch![1]).toContain('return notFoundResponse()')
    expect(branch![1]).not.toMatch(/rewrite|redirect/)
  })
})
