import { describe, expect, it } from 'vitest'
import { safeCallbackPath } from '../callback-path'

const origin = window.location.origin

describe('safeCallbackPath', () => {
  it.each([
    ['/', '/'],
    ['/settings', '/settings'],
    ['/forecasts/abc?tab=sources&x=1#comments', '/forecasts/abc?tab=sources&x=1#comments'],
    ['/he/forecasts/abc', '/he/forecasts/abc'],
    ['/search?next=https://example.com', '/search?next=https://example.com'],
    [`${origin}/settings?a=1`, '/settings?a=1'],
    [origin, '/'],
  ])('keeps the same-site target %s', (raw, expected) => {
    expect(safeCallbackPath(raw)).toBe(expected)
  })

  it.each([
    null,
    undefined,
    '',
    'https://evil.example',
    'https://evil.example/settings',
    '//evil.example',
    '///evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    ' //evil.example',
    '/.//evil.example',
    '/a/..//evil.example',
    `${origin}//evil.example`,
    `${origin}@evil.example`,
    `${origin}.evil.example`,
    'javascript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,x',
    'http://',
  ])('falls back to / for %j', (raw) => {
    expect(safeCallbackPath(raw)).toBe('/')
  })

  it.each(['/settings', '/a/b/../../x', '/%2F/evil.example', '/ok//evil.example'])(
    'returns something that still resolves to this site for %s',
    (raw) => {
      expect(new URL(safeCallbackPath(raw), origin).origin).toBe(origin)
    },
  )
})
