/** @vitest-environment jsdom */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import ApprovalsPage from '../page'

vi.mock('@/components/UserLink', () => ({ UserLink: ({ children }: { children: React.ReactNode }) => <span>{children}</span> }))

const draft = (id: string, figures: string[]) => ({
  id, claimText: `Question ${id}`, slug: id, status: 'PENDING_APPROVAL', outcomeType: 'BINARY',
  resolveByDatetime: '2026-11-30T23:59:59Z', resolutionRules: null, source: 'retro_simulation',
  createdAt: '2026-11-18T10:00:00Z', publishedAt: null,
  author: { id: 'b', name: 'Retro', username: 'retro_sim', email: 'x@example.com', image: null, isBot: true },
  _count: { commitments: 0, comments: 0 },
  retroSimulation: {
    asOf: '2026-11-10T00:00:00Z', cutoffAt: '2026-11-17T00:00:00Z', outcome: 'correct', eventText: 'It happened.',
    eventDate: '2026-11-17T00:00:00Z', eventUrl: null, oraculProbability: 0.4, articlesUsed: 4, figures,
  },
})

afterEach(() => vi.unstubAllGlobals())

describe('ApprovalsPage', () => {
  it('marks only the retro draft whose question has a figure to check', async () => {
    const predictions = [draft('a', ['67']), draft('b', [])]
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ predictions, total: 2 }) })))
    render(<ApprovalsPage />)
    expect(await screen.findByText('Question b')).toBeTruthy()
    expect(screen.getAllByText(/Check the figure/).map((e) => e.textContent?.trim())).toEqual(['Check the figure: 67'])
  })
})
