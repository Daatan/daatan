import { describe, it, expect } from 'vitest'
import { boardTopics, parseView } from '../view'

describe('boardTopics (daatan#2615)', () => {
  const tags = [
    { slug: 'politics', resolved: 38 },
    { slug: 'ai', resolved: 4 },
    { slug: 'law', resolved: 3 },
    { slug: 'finance', resolved: 0 },
  ]

  it('offers only topics with enough resolved forecasts to rank a source', () => {
    expect(boardTopics(tags, 4, null).map(t => t.slug)).toEqual(['politics', 'ai'])
  })

  it('keeps the topic in the URL even when it is thinner, so an old link shows its chip', () => {
    expect(boardTopics(tags, 4, 'finance').map(t => t.slug)).toEqual(['politics', 'ai', 'finance'])
  })

  it('keeps the incoming order', () => {
    expect(boardTopics([...tags].reverse(), 4, null).map(t => t.slug)).toEqual(['ai', 'politics'])
  })
})

describe('parseView', () => {
  it('defaults to outlets', () => {
    expect(parseView(undefined)).toBe('outlets')
    expect(parseView('authors')).toBe('authors')
  })
})
