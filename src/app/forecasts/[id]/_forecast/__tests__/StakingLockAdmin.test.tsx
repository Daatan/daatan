import { render, screen, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useSession } from 'next-auth/react'
import { StakingLockAdmin } from '../StakingLockAdmin'
import type { Prediction } from '../types'

vi.mock('next-auth/react', () => ({ useSession: vi.fn() }))

const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh }),
}))

vi.mock('react-hot-toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

const DAY = 86_400_000
const forecast = (status: string, deadlineInDays = 20) =>
  ({ id: 'pred-1', status, resolveByDatetime: new Date(Date.now() + deadlineInDays * DAY).toISOString() }) as unknown as Prediction

const as = (role: string) =>
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: 'u1', role } }, status: 'authenticated',
  } as never)

const patch = (status: string) => ['/api/admin/forecasts/pred-1', {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ status }),
}]

const globalFetch = global.fetch
afterEach(() => { global.fetch = globalFetch })
beforeEach(() => { vi.clearAllMocks() })

describe('StakingLockAdmin', () => {
  it.each(['USER', 'RESOLVER'])('renders nothing for %s', (role) => {
    as(role)
    const { container } = render(<StakingLockAdmin prediction={forecast('ACTIVE')} onChanged={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it.each(['RESOLVED_CORRECT', 'PENDING_APPROVAL', 'DRAFT', 'VOID'])('renders nothing on a %s forecast', (status) => {
    as('ADMIN')
    const { container } = render(<StakingLockAdmin prediction={forecast(status)} onChanged={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('closes staking on an active forecast by moving it to PENDING', async () => {
    as('ADMIN')
    global.fetch = vi.fn().mockResolvedValue({ ok: true })
    const onChanged = vi.fn()
    render(<StakingLockAdmin prediction={forecast('ACTIVE')} onChanged={onChanged} />)

    await act(async () => {
      screen.getByRole('button', { name: /close staking/i }).click()
    })

    expect(global.fetch).toHaveBeenCalledWith(...patch('PENDING'))
    expect(onChanged).toHaveBeenCalledWith('PENDING')
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('reopens a closed forecast whose deadline has not ended', async () => {
    as('ADMIN')
    global.fetch = vi.fn().mockResolvedValue({ ok: true })
    const onChanged = vi.fn()
    render(<StakingLockAdmin prediction={forecast('PENDING')} onChanged={onChanged} />)

    await act(async () => {
      screen.getByRole('button', { name: /reopen staking/i }).click()
    })

    expect(global.fetch).toHaveBeenCalledWith(...patch('ACTIVE'))
    expect(onChanged).toHaveBeenCalledWith('ACTIVE')
  })

  it('offers no reopen once the deadline has ended: the sweep would close it again', () => {
    as('ADMIN')
    const { container } = render(<StakingLockAdmin prediction={forecast('PENDING', -2)} onChanged={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('leaves the page alone when the change fails', async () => {
    as('ADMIN')
    global.fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => ({ error: 'A retro simulation cannot be made live' }) })
    const onChanged = vi.fn()
    render(<StakingLockAdmin prediction={forecast('PENDING')} onChanged={onChanged} />)

    await act(async () => {
      screen.getByRole('button', { name: /reopen staking/i }).click()
    })

    expect(onChanged).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
