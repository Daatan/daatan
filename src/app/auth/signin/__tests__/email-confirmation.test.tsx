import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import messages from '../../../../../messages/en.json'

const { signIn, router, params } = vi.hoisted(() => ({
  signIn: vi.fn(),
  router: { push: vi.fn(), refresh: vi.fn() },
  params: { value: new URLSearchParams() },
}))
vi.mock('next/navigation', () => ({ useRouter: () => router, useSearchParams: () => params.value }))
vi.mock('next-auth/react', () => ({ signIn, useSession: () => ({ status: 'unauthenticated' }) }))
vi.mock('@/lib/analytics', () => ({ analytics: { signIn: vi.fn() } }))

import SignInClient from '../SignInClient'
import VerifyEmailClient from '../../verify-email/VerifyEmailClient'

const show = (ui: React.ReactElement) =>
  render(<NextIntlClientProvider locale="en" messages={messages}>{ui}</NextIntlClientProvider>)
const t = messages.auth.verifyEmail

describe('email confirmation screens (#2220)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    params.value = new URLSearchParams()
  })

  it('offers the link again when sign-in waits for confirmation', async () => {
    signIn.mockResolvedValue({ error: 'CredentialsSignin', code: 'email_not_verified' })
    const { container } = show(<SignInClient />)
    fireEvent.change(container.querySelector('#email')!, { target: { value: 'a@example.com' } })
    fireEvent.change(container.querySelector('#password')!, { target: { value: 'secret-pass' } })
    fireEvent.submit(container.querySelector('form')!)
    expect(await screen.findByText(messages.auth.signin.emailNotVerified)).toBeTruthy()
    expect(screen.getByText(t.resend)).toBeTruthy()
    expect(router.push).not.toHaveBeenCalled()
  })

  it('confirms only on the button press, and offers a new link when the old one is spent', async () => {
    params.value = new URLSearchParams({ email: 'a@example.com', token: 'used' })
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 400 })
    vi.stubGlobal('fetch', fetchMock)
    show(<VerifyEmailClient />)
    expect(fetchMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText(t.confirm))
    await waitFor(() => expect(screen.getByText(t.invalidLink)).toBeTruthy())
    expect(screen.getByText(t.resend)).toBeTruthy()
    vi.unstubAllGlobals()
  })
})
