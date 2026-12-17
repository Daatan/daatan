import { describe, it, expect } from 'vitest'
import { ARTICLES_PER_OUTLET, buildSourcesPanel, outletArticles, toPanelSources, type PanelSource } from '../panel-sources'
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

describe('buildSourcesPanel (daatan#2453)', () => {
  const daysAgo = (n: number) => new Date(Date.UTC(2026, 11, 15) - n * 86_400_000).toISOString()
  let n = 0
  const art = (over: Partial<ContributingSource> = {}): PanelSource =>
    toPanelSources([source({ url: `https://big.com/${n++}`, source: 'Big', stance: 0.5, certainty: 0.5, settled: null, publishedAt: daysAgo(0), ...over })])[0]
  const repeat = (count: number, over: Partial<ContributingSource>) => Array.from({ length: count }, () => art(over))
  const card = (roster: PanelSource[]) => buildSourcesPanel(roster)!.outlets[0]

  it('is null without a single vote', () => {
    expect(buildSourcesPanel([])).toBeNull()
  })

  it('counts every number over all articles, not over the ones it carries', () => {
    const weak = repeat(20, { stance: -0.5, certainty: 0.1 })
    const strong = repeat(ARTICLES_PER_OUTLET, { stance: 1, certainty: 0.9 })
    const panel = buildSourcesPanel([...weak, ...strong, art({ url: 'https://small.com/1', stance: 0 })])!
    expect(panel.total).toBe(31)
    // (20 × 25% + 10 × 100% + 1 × 50%) / 31
    expect(panel.leanPct).toBe(50)
    expect(panel.outlets.map((o) => [o.domain, o.total, o.side, o.pct])).toEqual([['big.com', 30, 'yes', 100], ['small.com', 1, 'neutral', null]])
    expect(panel.outlets[0].range).toEqual({ min: 25, max: 100 })
    expect(panel.outlets[0].articles).toEqual(strong)
  })

  it('prefers the strongest articles of the last 30 days to stronger old ones', () => {
    const lead = art({ stance: 1, certainty: 1, publishedAt: daysAgo(1) })
    const old = repeat(15, { stance: 0.9, certainty: 0.9, publishedAt: daysAgo(31) })
    const recent = repeat(ARTICLES_PER_OUTLET - 1, { stance: 0.2, publishedAt: daysAgo(29) })
    const weakest = art({ stance: 0.16, publishedAt: daysAgo(0) })
    expect(card([...old, weakest, ...recent, lead]).articles).toEqual([lead, ...recent])
  })

  it('fills the card with the strongest older ones when too few are recent', () => {
    const recent = repeat(2, { stance: 0.2 })
    const old = repeat(12, { stance: 0.8, publishedAt: daysAgo(90) })
    const older = repeat(5, { stance: 0.3, publishedAt: daysAgo(60) })
    expect(card([...older, ...old, ...recent]).articles).toEqual([...old.slice(0, 8), ...recent])
  })

  it('picks the newest of equally strong articles', () => {
    const week = repeat(ARTICLES_PER_OUTLET, { publishedAt: daysAgo(7) })
    const today = repeat(3, { publishedAt: daysAgo(0) })
    const shown = card([...week, ...today]).articles
    expect(today.every((s) => shown.includes(s))).toBe(true)
  })

  it('always carries the lead, whose number is on the badge, however old', () => {
    const lead = art({ stance: -1, certainty: 1, publishedAt: daysAgo(200) })
    const c = card([...repeat(30, { stance: 0.5 }), lead])
    expect([c.side, c.pct]).toEqual(['no', 0])
    expect(c.articles).toHaveLength(ARTICLES_PER_OUTLET)
    expect(c.articles[0]).toBe(lead)
  })

  it('carries a settling article when the card is flagged for one', () => {
    const settling = art({ stance: 0.2, certainty: 0.2, settled: true, publishedAt: daysAgo(100) })
    const c = card([...repeat(30, { stance: 0.5 }), settling])
    expect(c.settled).toBe(true)
    expect(c.articles).toContain(settling)
    expect(c.articles).toHaveLength(ARTICLES_PER_OUTLET)
  })

  it('names the card after the first article with a source, as the roster orders them', () => {
    const c = card([art({ source: null }), art({ source: 'First' }), art({ source: 'Strongest', stance: 1, certainty: 1 })])
    expect(c.name).toBe('First')
    expect(c.articles[0].source).toBe('Strongest')
  })

  it('does not call every article old because of one date in the future', () => {
    const recent = repeat(ARTICLES_PER_OUTLET, { stance: 0.2, publishedAt: new Date(Date.now() - 86_400_000).toISOString() })
    const old = repeat(15, { stance: 0.4, publishedAt: '2020-01-01T00:00:00Z' })
    const future = art({ url: 'https://other.com/1', publishedAt: '2099-01-01T00:00:00Z' })
    const shown = card([...old, ...recent, future]).articles
    expect(shown.filter((s) => recent.includes(s))).toHaveLength(ARTICLES_PER_OUTLET - 1)
  })

  it('gives "Show all" every article of the outlet, starting with the same lead', () => {
    const roster = [...repeat(30, { stance: 0.3 }), art({ stance: 0.9 }), art({ url: 'https://www.big.com/www' }), art({ url: 'https://small.com/1' })]
    const c = card(roster)
    const all = outletArticles(roster, c.domain)
    expect(all).toHaveLength(c.total)
    expect(all[0]).toBe(c.articles[0])
    expect(outletArticles(roster, 'nowhere.com')).toEqual([])
  })

  describe('Telegram channels (daatan#2581)', () => {
    const post = (channel: string, name: string | null, over: Partial<ContributingSource> = {}) =>
      art({ url: `https://t.me/${channel}/${n++}`, source: name, outletName: null, ...over })

    it('gives every channel its own card, numbers and link', () => {
      const panel = buildSourcesPanel([
        post('orlybarlev', 'Or-ly Barlev', { stance: -0.4 }),
        ...Array.from({ length: 3 }, () => post('amitsegal', 'Amit Segal', { stance: 0.6 })),
        post('ben_caspit', 'Ben Caspit', { stance: -1, certainty: 1 }),
      ])!
      expect(panel.outlets.map((o) => [o.domain, o.name, o.total, o.side, o.href])).toEqual([
        ['t.me/amitsegal', 'Amit Segal', 3, 'yes', '/sources/Amit%20Segal'],
        ['t.me/orlybarlev', 'Or-ly Barlev', 1, 'no', '/sources/Or-ly%20Barlev'],
        ['t.me/ben_caspit', 'Ben Caspit', 1, 'no', '/sources/Ben%20Caspit'],
      ])
      expect(panel.total).toBe(5)
    })

    it('reads one channel from any spelling of its post URL', () => {
      const panel = buildSourcesPanel([
        art({ url: 'https://t.me/amitsegal/1', source: 'Amit Segal' }),
        art({ url: 'https://t.me/s/amitsegal/2', source: 'Amit Segal' }),
        art({ url: 'https://www.t.me/AmitSegal/3?single', source: 'Amit Segal' }),
      ])!
      expect(panel.outlets.map((o) => [o.domain, o.total])).toEqual([['t.me/amitsegal', 3]])
    })

    it('names a channel with no label by its handle and gives it no link', () => {
      const c = card([post('somechannel', null)])
      expect([c.name, c.href]).toEqual(['t.me/somechannel', null])
    })

    it('"Show all" returns that channel only', () => {
      const roster = [...Array.from({ length: 12 }, () => post('amitsegal', 'Amit Segal')), post('ben_caspit', 'Ben Caspit')]
      const c = card(roster)
      expect(c.articles).toHaveLength(ARTICLES_PER_OUTLET)
      const all = outletArticles(roster, c.domain)
      expect(all).toHaveLength(12)
      expect(all.every((s) => s.source === 'Amit Segal')).toBe(true)
    })

    it('leaves private chats and other hosts grouped by host', () => {
      const panel = buildSourcesPanel([
        art({ url: 'https://t.me/c/1234/5', source: null }),
        art({ url: 'https://x.com/orlybarlev/status/1', source: 'Or-ly Barlev' }),
        art({ url: 'https://x.com/YairGolan1/status/2', source: 'Or-ly Barlev' }),
      ])!
      expect(panel.outlets.map((o) => [o.domain, o.total])).toEqual([['x.com', 2], ['t.me', 1]])
    })
  })
})
