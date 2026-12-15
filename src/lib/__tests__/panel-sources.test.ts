import { describe, it, expect } from 'vitest'
import { toPanelSources } from '../panel-sources'
import type { ContributingSource } from '@/lib/services/forecast-sources'

const source = (over: Partial<ContributingSource> = {}): ContributingSource => ({
  url: 'https://example.com/a',
  title: 'A headline',
  source: 'example.com',
  author: 'A. Writer',
  publishedAt: '2026-12-15T00:00:00+00:00',
  similarity: 0.28,
  stance: -1,
  certainty: 0.95,
  claim: 'A long sentence the panel never shows.',
  oracleProbability: 3,
  outcome: null,
  origin: 'both',
  settled: true,
  outletName: 'Example',
  personName: 'A. Writer',
  authorLinkable: true,
  ...over,
})

describe('toPanelSources (daatan#2453)', () => {
  it('keeps every field the panel reads and drops the four it does not', () => {
    expect(toPanelSources([source()])).toEqual([
      {
        url: 'https://example.com/a',
        title: 'A headline',
        source: 'example.com',
        author: 'A. Writer',
        publishedAt: '2026-12-15T00:00:00+00:00',
        stance: -1,
        certainty: 0.95,
        origin: 'both',
        settled: true,
        outletName: 'Example',
        personName: 'A. Writer',
        authorLinkable: true,
      },
    ])
  })

  it('drops articles with no stance, which the panel hides, but not a neutral one', () => {
    const out = toPanelSources([source({ stance: null }), source({ url: 'https://example.com/b', stance: 0 })])
    expect(out.map((s) => s.url)).toEqual(['https://example.com/b'])
  })
})
