import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import messages from '../../../../../messages/en.json'

const { push, signIn, session, params, router } = vi.hoisted(() => {
  const push = vi.fn()
  return {
    push,
    signIn: vi.fn(),
    session: { status: 'unauthenticated' },
    params: { value: new URLSearchParams() },
    router: { push, refresh: vi.fn() },
  }
})
vi.mock('next/navigation', () => ({ useRouter: () => router, useSearchParams: () => params.value }))
vi.mock('next-auth/react', () => ({ signIn, useSession: () => session }))
vi.mock('@/lib/analytics', () => ({ analytics: { signIn: vi.fn() } }))

import SignInClient from '../SignInClient'
import SignupClient from '../../signup/SignupClient'

const show = (ui: React.ReactElement) =>
  render(<NextIntlClientProvider locale="en" messages={messages}>{ui}</NextIntlClientProvider>)

const CASES = [
  ['https://evil.example/login', '/'],
  ['//evil.example', '/'],
  ['/settings?tab=push', '/settings?tab=push'],
  [`${window.location.origin}/settings`, '/settings'],
]

describe.each(CASES)('callbackUrl=%s', (raw, expected) => {
  beforeEach(() => {
    vi.clearAllMocks()
    session.status = 'unauthenticated'
    params.value = new URLSearchParams({ callbackUrl: raw })
    signIn.mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }))
  })

  it(`sends an already signed-in visitor to ${expected}`, () => {
    session.status = 'authenticated'
    show(<SignInClient />)
    expect(push.mock.calls).toEqual([[expected]])
  })

  it(`goes to ${expected} after a password sign-in`, async () => {
    const { container } = show(<SignInClient />)
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(push.mock.calls).toEqual([[expected]]))
    expect(signIn).toHaveBeenCalledWith('credentials', expect.objectContaining({ callbackUrl: expected }))
  })

  it(`hands ${expected} to Google sign-in`, async () => {
    show(<SignInClient />)
    fireEvent.click(screen.getByRole('button', { name: /google/i }))
    await waitFor(() => expect(signIn).toHaveBeenCalledWith('google', { callbackUrl: expected }))
  })

  it(`goes to ${expected} after sign-up`, async () => {
    const { container } = show(<SignupClient />)
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(push.mock.calls).toEqual([[expected]]))
  })
})
