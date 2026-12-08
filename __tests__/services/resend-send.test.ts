import { beforeEach, describe, expect, it, vi } from 'vitest'

// daatan#2499: Resend's SDK resolves to { data: null, error } on an API failure instead of
// throwing, and the senders used to log every such refusal as a sent email.

const { send, log, findUnique } = vi.hoisted(() => ({
  send: vi.fn(),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  findUnique: vi.fn(),
}))

vi.mock('resend', () => ({
  Resend: class {
    emails = { send }
  },
}))
vi.mock('@/lib/logger', () => ({ createLogger: () => log }))
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique } } }))
vi.mock('@/lib/branding', () => ({
  getAppName: () => 'Daatan',
  getAppUrl: () => 'https://daatan.com',
  getNoreplyEmail: () => 'Daatan <noreply@daatan.com>',
}))

import { getResend, sendEmail } from '@/lib/services/resend'
import { sendPasswordResetEmail, sendVerificationEmail } from '@/lib/services/auth-email'
import { dispatchEmail } from '@/lib/services/email'

const ADDRESS = 'someone@example.com'
const REFUSED = {
  data: null,
  error: { name: 'validation_error', statusCode: 403, message: 'The daatan.com domain is not verified.' },
  headers: null,
}
const ACCEPTED = { data: { id: 're-id-123' }, error: null, headers: null }
const MESSAGE = { from: 'Daatan <noreply@daatan.com>', to: ADDRESS, subject: 'Hi', html: '<p>Hi</p>' }

// Every logged object and message, flattened, to check the address never reaches the log.
const allLogged = () =>
  JSON.stringify([log.debug, log.info, log.warn, log.error].flatMap((fn) => fn.mock.calls))

beforeEach(() => {
  vi.clearAllMocks()
  process.env.RESEND_API_KEY = 're_test'
})

describe('sendEmail', () => {
  const client = () => getResend()!

  it('a refusal is logged as an error with what Resend said, and returns null', async () => {
    send.mockResolvedValueOnce(REFUSED)
    expect(await sendEmail(client(), MESSAGE, log, 'test email', { userId: 'u1' })).toBeNull()
    expect(log.error).toHaveBeenCalledWith(
      { userId: 'u1', resendError: { name: 'validation_error', statusCode: 403, message: 'The daatan.com domain is not verified.' } },
      'Resend refused the test email',
    )
    expect(log.info).not.toHaveBeenCalled()
  })

  it('an accepted email is logged with its Resend id, and the id is returned', async () => {
    send.mockResolvedValueOnce(ACCEPTED)
    expect(await sendEmail(client(), MESSAGE, log, 'test email', { userId: 'u1' })).toBe('re-id-123')
    expect(log.info).toHaveBeenCalledWith({ userId: 'u1', resendId: 're-id-123' }, 'Resend accepted the test email')
    expect(log.error).not.toHaveBeenCalled()
  })

  it('an answer with no id is an error, not a success', async () => {
    send.mockResolvedValueOnce({ data: {}, error: null, headers: null })
    expect(await sendEmail(client(), MESSAGE, log, 'test email')).toBeNull()
    expect(log.error).toHaveBeenCalledWith({}, 'Resend returned no id for the test email')
    expect(log.info).not.toHaveBeenCalled()
  })

  it('a call that throws is logged and does not throw', async () => {
    send.mockRejectedValueOnce(new Error('socket hang up'))
    expect(await sendEmail(client(), MESSAGE, log, 'test email')).toBeNull()
    expect(log.error).toHaveBeenCalledWith({ err: expect.any(Error) }, 'Failed to send the test email')
  })

  it('never logs the recipient', async () => {
    for (const answer of [REFUSED, ACCEPTED]) send.mockResolvedValueOnce(answer)
    await sendEmail(client(), MESSAGE, log, 'test email')
    await sendEmail(client(), MESSAGE, log, 'test email')
    expect(allLogged()).not.toContain(ADDRESS)
  })
})

describe('auth emails', () => {
  it('a refused password reset email logs an error and no success', async () => {
    send.mockResolvedValueOnce(REFUSED)
    await sendPasswordResetEmail(ADDRESS, 'tok')
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: ADDRESS, subject: 'Reset your password' }))
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ resendError: expect.objectContaining({ statusCode: 403 }) }),
      'Resend refused the password reset email',
    )
    expect(log.info).not.toHaveBeenCalled()
    expect(allLogged()).not.toContain(ADDRESS)
  })

  it('an accepted verification email logs its id', async () => {
    send.mockResolvedValueOnce(ACCEPTED)
    await sendVerificationEmail(ADDRESS, 'tok')
    expect(log.info).toHaveBeenCalledWith({ resendId: 're-id-123' }, 'Resend accepted the verification email')
    expect(allLogged()).not.toContain(ADDRESS)
  })

  it('without RESEND_API_KEY nothing is sent', async () => {
    delete process.env.RESEND_API_KEY
    await sendPasswordResetEmail(ADDRESS, 'tok')
    expect(send).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith('RESEND_API_KEY not set — skipping password reset email')
  })
})

describe('dispatchEmail', () => {
  it('a refused notification email logs an error with the user id and no success', async () => {
    findUnique.mockResolvedValueOnce({ email: ADDRESS, emailNotifications: true })
    send.mockResolvedValueOnce(REFUSED)
    await dispatchEmail({ userId: 'u1', title: 'New comment', message: 'Hello' })
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', resendError: expect.objectContaining({ name: 'validation_error' }) }),
      'Resend refused the notification email',
    )
    expect(log.info).not.toHaveBeenCalled()
    expect(allLogged()).not.toContain(ADDRESS)
  })

  it('skips users who turned email notifications off', async () => {
    findUnique.mockResolvedValueOnce({ email: ADDRESS, emailNotifications: false })
    await dispatchEmail({ userId: 'u1', title: 'New comment', message: 'Hello' })
    expect(send).not.toHaveBeenCalled()
  })
})
