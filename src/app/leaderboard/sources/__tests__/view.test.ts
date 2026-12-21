import { describe, it, expect } from 'vitest'
import { boardTopics, parseView } from '../view'

describe('boardTopics (daatan#2615)', () => {
  const tags = [{ slug: 'politics' }, { slug: 'nba' }, { slug: 'economy' }, { slug: 'finance' }]
  const ranked = new Set(['economy', 'politics'])

  it('offers only topics that rank somebody, in the incoming order', () => {
    expect(boardTopics(tags, ranked, null).map(t => t.slug)).toEqual(['politics', 'economy'])
  })

  it('keeps the topic in the URL even when it ranks nobody, so an old link shows its chip', () => {
    expect(boardTopics(tags, ranked, 'nba').map(t => t.slug)).toEqual(['politics', 'nba', 'economy'])
  })
})

describe('parseView', () => {
  it('defaults to outlets', () => {
    expect(parseView(undefined)).toBe('outlets')
    expect(parseView('authors')).toBe('authors')
  })
})
