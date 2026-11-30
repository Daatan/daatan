import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/env', () => ({ env: { BOT_RUNNER_SECRET: 'test-secret' } }))
vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/services/topic-suggestions/suggest', () => ({
  SUGGEST_DEFAULTS: { days: 7, threshold: 0.88, minSources: 2, maxClusters: 40 },
  findTopicSuggestions: vi.fn(),
}))
vi.mock('@/lib/services/topic-suggestions/drafts', () => ({ createTopicDrafts: vi.fn(), expireStaleTopicDrafts: vi.fn() }))

import { findTopicSuggestions } from '@/lib/services/topic-suggestions/suggest'
import { createTopicDrafts, expireStaleTopicDrafts } from '@/lib/services/topic-suggestions/drafts'
import { POST } from '../route'

function req(body: unknown, headers: Record<string, string> = { 'x-cron-secret': 'test-secret' }) {
  return new NextRequest('http://localhost/api/admin/topic-suggestions', {
    method: 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

describe('POST /api/admin/topic-suggestions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(findTopicSuggestions).mockResolvedValue({ suggestions: [] } as never)
    vi.mocked(expireStaleTopicDrafts).mockResolvedValue([])
  })

  it('runs the weekly defaults on an empty body, as a dry run that drafts nothing', async () => {
    const res = await POST(req(undefined))
    expect(res.status).toBe(200)
    expect(findTopicSuggestions).toHaveBeenCalledWith({ days: 7, threshold: 0.88, minSources: 2, maxClusters: 40 })
    expect(await res.json()).toEqual({ suggestions: [], mode: 'dry-run' })
    expect(createTopicDrafts).not.toHaveBeenCalled()
    expect(expireStaleTopicDrafts).not.toHaveBeenCalled()
  })

  it('drafts nothing on an explicit dry run', async () => {
    await POST(req({ mode: 'dry-run' }))
    expect(createTopicDrafts).not.toHaveBeenCalled()
    expect(expireStaleTopicDrafts).not.toHaveBeenCalled()
  })

  it('saves the suggestions as drafts in apply mode and echoes the mode (daatan#2308)', async () => {
    const suggestions = [{ claimText: 'Q by December 6, 2026.' }]
    vi.mocked(findTopicSuggestions).mockResolvedValueOnce({ suggestions } as never)
    vi.mocked(createTopicDrafts).mockResolvedValueOnce({
      drafts: [{ id: 'p1', slug: 'q', story: 'S', claimText: 'Q by December 6, 2026.', resolveByDatetime: '2026-12-06T23:59:59.000Z' }],
      errors: [],
    })
    vi.mocked(expireStaleTopicDrafts).mockResolvedValueOnce([{ id: 'old', claimText: 'Old Q', resolveByDatetime: new Date('2026-12-02T23:59:59.000Z') }])
    const res = await POST(req({ mode: 'apply', days: 7 }))
    expect(findTopicSuggestions).toHaveBeenCalledWith({ days: 7, threshold: 0.88, minSources: 2, maxClusters: 40 })
    expect(createTopicDrafts).toHaveBeenCalledWith(suggestions)
    expect(vi.mocked(expireStaleTopicDrafts).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(createTopicDrafts).mock.invocationCallOrder[0])
    expect(await res.json()).toMatchObject({ mode: 'apply', drafts: [{ id: 'p1' }], draftErrors: [], expired: [{ id: 'old' }] })
  })

  it('rejects an unknown mode', async () => {
    const res = await POST(req({ mode: 'yes' }))
    expect(res.status).toBe(400)
    expect(findTopicSuggestions).not.toHaveBeenCalled()
  })

  it('passes overrides through', async () => {
    await POST(req({ days: 3, maxClusters: 20 }))
    expect(findTopicSuggestions).toHaveBeenCalledWith({ days: 3, threshold: 0.88, minSources: 2, maxClusters: 20 })
  })

  it('refuses a caller with neither the cron secret nor an admin session', async () => {
    const res = await POST(req({}, {}))
    expect(res.status).toBe(401)
    expect(findTopicSuggestions).not.toHaveBeenCalled()
  })

  it('refuses a wrong cron secret', async () => {
    const res = await POST(req({}, { 'x-cron-secret': 'nope' }))
    expect(res.status).toBe(401)
    expect(findTopicSuggestions).not.toHaveBeenCalled()
  })

  it('rejects an out-of-range threshold', async () => {
    const res = await POST(req({ threshold: 0.5 }))
    expect(res.status).toBe(400)
  })
})
