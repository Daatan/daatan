import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/env', () => ({ env: { BOT_RUNNER_SECRET: 'test-secret' } }))
vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/services/topic-suggestions/answered', () => ({ removeAnsweredTopicDrafts: vi.fn() }))

import { removeAnsweredTopicDrafts } from '@/lib/services/topic-suggestions/answered'
import { POST } from '../route'

const empty = { checked: 0, answered: [], unsupported: [], failed: [], next: null }
const req = (body: unknown, headers: Record<string, string> = { 'x-cron-secret': 'test-secret' }) =>
  new NextRequest('http://localhost/api/admin/topic-suggestions/check', {
    method: 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })

describe('POST /api/admin/topic-suggestions/check', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(removeAnsweredTopicDrafts).mockResolvedValue(empty)
  })

  it('is a dry run on an empty body, and echoes the mode', async () => {
    const res = await POST(req(undefined))
    expect(removeAnsweredTopicDrafts).toHaveBeenCalledWith({ apply: false, after: undefined })
    expect(await res.json()).toEqual({ ...empty, mode: 'dry-run' })
  })

  it('applies and continues from the cursor', async () => {
    await POST(req({ mode: 'apply', after: 'p6' }))
    expect(removeAnsweredTopicDrafts).toHaveBeenCalledWith({ apply: true, after: 'p6' })
  })

  it('rejects an unknown mode', async () => {
    expect((await POST(req({ mode: 'yes' }))).status).toBe(400)
    expect(removeAnsweredTopicDrafts).not.toHaveBeenCalled()
  })

  it.each([[{}], [{ 'x-cron-secret': 'nope' }]])('refuses a caller without the secret or an admin session (%o)', async (headers) => {
    expect((await POST(req({ mode: 'apply' }, headers as Record<string, string>))).status).toBe(401)
    expect(removeAnsweredTopicDrafts).not.toHaveBeenCalled()
  })
})
