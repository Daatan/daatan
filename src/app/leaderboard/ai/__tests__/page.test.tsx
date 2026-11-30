import { describe, expect, it, vi } from 'vitest'
import { renderToString } from 'react-dom/server'
import type { MemberLeaderboardRow } from '@/lib/services/ai-panel-leaderboard'

vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }))
vi.mock('@/lib/services/ai-panel-leaderboard', () => ({ getAiLeaderboard: vi.fn() }))

import { getAiLeaderboard } from '@/lib/services/ai-panel-leaderboard'
import AiLeaderboardPage from '../page'

const member = (over: Partial<MemberLeaderboardRow>): MemberLeaderboardRow => ({
  model: 'google/gemini-3.5-flash-lite', mode: 'ungrounded', promptVersion: 'pv1', label: 'Gemini',
  avgBrier: 0.2, count: 9, isOracle: false, isMarket: false, isControl: false, isRetired: false,
  ...over,
})

describe('AI leaderboard page', () => {
  // daatan#2285: a retired model's row carries a badge, so it reads apart from its replacement.
  it('badges a retired member and only that one', async () => {
    vi.mocked(getAiLeaderboard).mockResolvedValue({
      members: [member({}), member({ model: 'google/gemini-2.5-flash', label: 'Gemini · google/gemini-2.5-flash', isRetired: true })],
      humanAvgBrier: null,
      humanCount: 0,
    })

    const html = renderToString(await AiLeaderboardPage())

    expect(html).toContain('>Gemini<')
    expect(html).toContain('>Gemini · google/gemini-2.5-flash<')
    expect(html.match(/retiredBadge/g)).toHaveLength(1)
  })
})
