/** @vitest-environment jsdom */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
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
    sources: [{ url: 'https://a.example/1', title: 'Before the event', outlet: 'Outlet', publishedDate: '2026-11-08', stance: -0.4 }],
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

  it('lists the stored sources of a retro draft and offers no new analysis', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ predictions: [draft('a', [])], total: 1 }) })))
    render(<ApprovalsPage />)
    expect((await screen.findByText('Before the event')).getAttribute('href')).toBe('https://a.example/1')
    expect(screen.getByText('NO -0.40')).toBeTruthy()
    expect(screen.queryByText('Analyze context')).toBeNull()
  })

  it('analyzes a forward draft on request and shows the answer with its sources', async () => {
    const forward = { ...draft('t', []), source: 'topic_suggestion', retroSimulation: null }
    const preview = {
      asOf: null, summary: 'Talks resumed.', probability: 62, insufficientData: false,
      sources: [
        { url: 'https://a.example/2', title: 'Used', outlet: 'Outlet', publishedDate: '2026-11-18', stance: 0.5 },
        { url: 'https://a.example/3', title: 'Unused', outlet: null, publishedDate: null, stance: null },
      ],
    }
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => ({
      ok: true, json: async () => (url.endsWith('/analyze') ? preview : { predictions: [forward], total: 1 }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    render(<ApprovalsPage />)
    fireEvent.click(await screen.findByText('Analyze context'))
    expect(await screen.findByText('Oracul now: 62%')).toBeTruthy()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/admin/approvals/t/analyze', { method: 'POST' })
    expect(screen.getByText('Talks resumed.')).toBeTruthy()
    expect(screen.getByText('View sources (2, 1 used by the Oracul)')).toBeTruthy()
    expect(screen.getByText('not used')).toBeTruthy()
  })
})
