import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('../index', () => ({ llmService: { generateContent: vi.fn() } }))

import { checkGroundedDateRelease, keepsDate, needsReleaseCheck, RELEASE_CHECK_WITHIN_DAYS } from '../groundedDateRelease'
import { llmService } from '../index'
import { groundedDateReleaseSchema } from '../schemas'
import type { LLMRequest } from '../types'

const INPUT = 'Rust will be back in the TIOBE top 10'
const CLAIM = 'Rust will be back in the TIOBE top 10 by December 31, 2027.'
const EVENT = 'TIOBE Index December 2026 release'

const answer = (body: unknown) => vi.mocked(llmService.generateContent).mockResolvedValueOnce({ text: JSON.stringify(body) })

describe('needsReleaseCheck (daatan#2297)', () => {
  const NOW = new Date('2026-11-23T12:00:00Z')

  it('checks the next monthly and quarterly edition: both land inside the gate', () => {
    expect(needsReleaseCheck('2026-12-01', NOW)).toBe(true)
    expect(needsReleaseCheck('2027-01-28', NOW)).toBe(true)
    expect(needsReleaseCheck('2027-03-01', NOW)).toBe(true)
  })

  it(`skips a date more than ${RELEASE_CHECK_WITHIN_DAYS} days out`, () => {
    expect(needsReleaseCheck('2027-03-03', NOW)).toBe(false)
    expect(needsReleaseCheck('2027-12-31', NOW)).toBe(false)
  })

  it('counts from the `now` it is given, not the wall clock', () => {
    expect(needsReleaseCheck('2027-12-31', new Date('2027-12-01T00:00:00Z'))).toBe(true)
  })
})

describe('keepsDate', () => {
  it.each([['none', true], ['named', true], ['open', false], ['unknown', false]] as const)('%s → %s', (verdict, kept) => {
    expect(keepsDate(verdict)).toBe(kept)
  })
})

describe('checkGroundedDateRelease (daatan#2297)', () => {
  beforeEach(() => vi.clearAllMocks())
  afterEach(() => vi.useRealTimers())

  it.each(['none', 'named', 'open'] as const)('returns the verdict %s', async release => {
    answer({ publication: 'TIOBE index', release })
    expect(await checkGroundedDateRelease(INPUT, CLAIM, EVENT, '2026-12-01')).toBe(release)
  })

  it('returns unknown for an answer outside the enum, which drops the date', async () => {
    answer({ publication: 'TIOBE index', release: 'maybe' })
    expect(await checkGroundedDateRelease(INPUT, CLAIM, EVENT, '2026-12-01')).toBe('unknown')
  })

  it('returns unknown instead of throwing when the call fails', async () => {
    vi.mocked(llmService.generateContent).mockRejectedValueOnce(new Error('Vertex 503'))
    expect(await checkGroundedDateRelease(INPUT, CLAIM, EVENT, '2026-12-01')).toBe('unknown')
  })

  it('asks the primary leg only, with the schema, a deadline signal and every value in the prompt', async () => {
    answer({ publication: '', release: 'none' })
    await checkGroundedDateRelease(INPUT, CLAIM, EVENT, '2026-12-01')

    const req = vi.mocked(llmService.generateContent).mock.calls[0][0] as LLMRequest
    expect(req).toMatchObject({ stage: 'grounded_date_release', primaryOnly: true, schema: groundedDateReleaseSchema, thinkingBudget: 0 })
    expect(req.signal).toBeInstanceOf(AbortSignal)
    for (const value of [INPUT, CLAIM, EVENT, '2026-12-01']) expect(req.prompt).toContain(value)
  })

  it('gives up at the stage timeout, every leg included, and returns unknown', async () => {
    vi.useFakeTimers()
    vi.mocked(llmService.generateContent).mockImplementationOnce(((req: LLMRequest) => new Promise((_, reject) => {
      req.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })) as never)

    const pending = checkGroundedDateRelease(INPUT, CLAIM, EVENT, '2026-12-01')
    await vi.advanceTimersByTimeAsync(10_000)

    expect(await pending).toBe('unknown')
  })
})
