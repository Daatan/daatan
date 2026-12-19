/**
 * @jest-environment node
 */
import { describe, it, expect } from 'vitest'
import crypto from 'crypto'
import { hashUrl } from '../hash'

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex')

describe('hashUrl', () => {
  it('normalizes protocol, case and trailing slashes', () => {
    expect(hashUrl('HTTPS://Example.com/a/')).toBe(sha('example.com/a'))
    expect(hashUrl('http://example.com/a')).toBe(sha('example.com/a'))
    expect(hashUrl('https://example.com//')).toBe(sha('example.com'))
  })

  it('returns empty string for empty input', () => {
    expect(hashUrl('')).toBe('')
  })

  it('keeps inner slashes and only strips trailing ones', () => {
    expect(hashUrl('https://example.com/a//b/')).toBe(sha('example.com/a//b'))
    expect(hashUrl('///')).toBe(sha(''))
  })

  it('handles a very long run of trailing slashes quickly', () => {
    const url = 'https://example.com/x' + '/'.repeat(200_000) + 'z'
    const start = Date.now()
    hashUrl(url)
    expect(Date.now() - start).toBeLessThan(1000)
  })
})
