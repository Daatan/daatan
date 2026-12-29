/**
 * @jest-environment node
 */
import { describe, it, expect } from 'vitest'
import { articleKey, canonicalKey } from '../canonical-url'

describe('canonicalKey', () => {
  it('strips www, tracking params, and fragments; lowercases host', () => {
    expect(canonicalKey('https://WWW.Reuters.com/a?utm_source=rss&id=5#top')).toBe('https://reuters.com/a?id=5')
  })

  it('treats www/non-www and tracking-only variants as the same key', () => {
    expect(canonicalKey('https://www.bbc.com/x?fbclid=abc')).toBe(canonicalKey('https://bbc.com/x'))
  })

  it('keeps non-tracking query params', () => {
    expect(canonicalKey('https://site.com/p?page=2')).toContain('page=2')
  })

  it('falls back to the raw string when unparseable', () => {
    expect(canonicalKey('not a url')).toBe('not a url')
  })
})

describe('articleKey', () => {
  it.each([
    ['www', 'https://www.pbs.org/newshour/a', 'https://pbs.org/newshour/a'],
    ['traffic_source', 'https://aljazeera.com/news/a?traffic_source=rss', 'https://aljazeera.com/news/a'],
    ['xtor', 'https://bbc.com/news/articles/a?xtor=AL-72-%5Bpartner%5D', 'https://www.bbc.com/news/articles/a'],
    ['.tsrc', 'https://247wallst.com/a/?.tsrc=rss', 'https://247wallst.com/a/'],
    ['protocol, case and trailing slash', 'http://Site.com/A/', 'https://site.com/a'],
  ])('is equal for one article under two addresses: %s', (_name, a, b) => {
    expect(articleKey(a)).toBe(articleKey(b))
  })

  it.each([
    ['https://youtube.com/watch?v=a1', 'https://youtube.com/watch?v=b2'],
    ['https://site.com/story.php?id=1', 'https://site.com/story.php?id=2'],
    ['https://edition.cnn.com/a', 'https://cnn.com/a'],
  ])('keeps different pages apart: %s and %s', (a, b) => {
    expect(articleKey(a)).not.toBe(articleKey(b))
  })
})
