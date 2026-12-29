/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import ApprovalsPage from '../page'

vi.mock('@/components/UserLink', () => ({ UserLink: ({ children }: { children: React.ReactNode }) => <span>{children}</span> }))

const draft = (n: number) => ({
  id: `d${n}`, claimText: `Question ${n}`, slug: `d${n}`, status: 'PENDING_APPROVAL', outcomeType: 'BINARY',
  resolveByDatetime: '2027-03-01T00:00:00Z', resolutionRules: null, source: null,
  createdAt: '2026-12-01T10:00:00Z', publishedAt: null,
  author: { id: 'b', name: 'Bot', username: 'bot', email: 'x@example.com', image: null, isBot: true },
  _count: { commitments: 0, comments: 0 },
  retroSimulation: null,
})

/** A server that pages over the drafts still pending, as the real route does. */
function stubServer(count: number) {
  let pending = Array.from({ length: count }, (_, i) => i + 1)
  const failing = { pages: new Set<number>(), decisions: new Set<string>() }
  const decided: string[] = []
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    const decision = url.match(/\/api\/forecasts\/(d\d+)\/(approve|reject)$/)
    if (decision) {
      const [, id, action] = decision
      if (failing.decisions.has(id)) return { ok: false, json: async () => ({ error: 'No' }) }
      decided.push(`${action} ${id}`)
      pending = pending.filter((n) => `d${n}` !== id)
      return { ok: true, json: async () => ({}) }
    }
    const params = new URL(url, 'http://test').searchParams
    const page = Number(params.get('page'))
    const limit = Number(params.get('limit'))
    if (failing.pages.has(page)) return { ok: false, json: async () => ({}) }
    const predictions = pending.slice((page - 1) * limit, page * limit).map(draft)
    return { ok: true, json: async () => ({ predictions, total: pending.length, pages: Math.ceil(pending.length / limit) }) }
  })
  vi.stubGlobal('fetch', fetchMock)
  return { decided, failing }
}

const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }))
const button = (name: string | RegExp) => screen.getByRole('button', { name })
// The page waits 800ms before it reloads, so that the banner can be read.
const afterReload = { timeout: 3000 }

beforeEach(() => vi.stubGlobal('confirm', vi.fn(() => true)))
afterEach(() => vi.unstubAllGlobals())

describe('ApprovalsPage paging', () => {
  it('reaches every pending draft', async () => {
    stubServer(45)
    render(<ApprovalsPage />)
    expect(await screen.findByText('Question 1')).toBeTruthy()
    expect(screen.getByText('45 forecasts pending approval, 20 of them on this page')).toBeTruthy()
    expect((button('Previous') as HTMLButtonElement).disabled).toBe(true)

    next()
    expect(await screen.findByText('Question 21')).toBeTruthy()
    next()
    expect(await screen.findByText('Question 45')).toBeTruthy()
    expect(screen.getByText('Page 3 of 3')).toBeTruthy()
    expect((button('Next') as HTMLButtonElement).disabled).toBe(true)
  })

  it('approves in bulk only the drafts on the page being shown', async () => {
    const { decided } = stubServer(23)
    render(<ApprovalsPage />)
    await screen.findByText('Question 1')
    fireEvent.click(screen.getByLabelText('Select all on this page (20)'))
    next()
    await screen.findByText('Question 23')
    // The selection made on page 1 is gone, so it cannot be acted on from here.
    expect(screen.queryByRole('button', { name: /selected/ })).toBeNull()

    fireEvent.click(button('Approve all on this page (3)'))
    expect(confirm).toHaveBeenCalledWith('Approve all 3 pending forecasts on this page?')
    await waitFor(() => expect(decided).toEqual(['approve d21', 'approve d22', 'approve d23']))
  })

  it('rejects only the selected drafts and does not select the ones that move up', async () => {
    const { decided } = stubServer(22)
    render(<ApprovalsPage />)
    await screen.findByText('Question 1')
    fireEvent.click(screen.getAllByLabelText('Select forecast')[1])
    fireEvent.click(button('Reject selected (1)'))

    expect(await screen.findByText('Question 21', {}, afterReload)).toBeTruthy()
    expect(decided).toEqual(['reject d2'])
    expect(screen.queryByText('Question 2')).toBeNull()
    expect(screen.getByText('21 forecasts pending approval, 20 of them on this page')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /selected/ })).toBeNull()
  })

  it('goes back a page when the last draft on the last page is decided', async () => {
    stubServer(21)
    render(<ApprovalsPage />)
    await screen.findByText('Question 1')
    next()
    await screen.findByText('Question 21')
    fireEvent.click(screen.getByTitle('Approve — set to ACTIVE'))

    expect(await screen.findByText('Question 1', {}, afterReload)).toBeTruthy()
    expect(screen.getByText('20 forecasts pending approval, 20 of them on this page')).toBeTruthy()
    expect(screen.queryByText(/^Page /)).toBeNull()
  })

  it('says all clear when the last pending draft is decided', async () => {
    stubServer(1)
    render(<ApprovalsPage />)
    fireEvent.click(await screen.findByTitle('Reject — set to VOID'))
    expect(await screen.findByText('All clear!', {}, afterReload)).toBeTruthy()
  })

  it('keeps a draft whose approval failed', async () => {
    const { failing } = stubServer(2)
    failing.decisions.add('d1')
    render(<ApprovalsPage />)
    await screen.findByText('Question 1')
    fireEvent.click(button('Approve all on this page (2)'))

    await waitFor(() => expect(screen.queryByText('Question 2')).toBeNull(), afterReload)
    expect(screen.getByText('Question 1')).toBeTruthy()
    expect(screen.getByText('1 forecast pending approval, 1 of them on this page')).toBeTruthy()
  })

  it('offers no drafts to act on when a page fails to load, and can retry', async () => {
    const { failing } = stubServer(25)
    failing.pages.add(2)
    render(<ApprovalsPage />)
    await screen.findByText('Question 1')
    next()
    expect(await screen.findByText('Could not load pending approvals.')).toBeTruthy()
    expect(screen.queryByText('Question 1')).toBeNull()
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull()

    failing.pages.clear()
    fireEvent.click(button('Retry'))
    expect(await screen.findByText('Question 21')).toBeTruthy()
  })
})
