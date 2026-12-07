import { describe, it, expect, vi, beforeEach } from 'vitest'

const tx = {
  prediction: { update: vi.fn() },
  predictionTranslation: { update: vi.fn(), deleteMany: vi.fn() },
}

vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findUnique: vi.fn() },
    predictionTranslation: { findMany: vi.fn() },
    $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  },
}))
vi.mock('@/lib/services/embedding', () => ({ embedAndStoreForecast: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/llm/headline', () => ({ generateAndStoreHeadline: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))
vi.mock('@/lib/services/translation', () => ({
  checkTranslation: vi.fn(),
  sourceHash: (s: string) => `h:${s}`,
  hasNonLatinScript: (s: string) => /[֐-׿]/.test(s),
  TRANSLATABLE_FIELDS: ['claimText', 'detailsText', 'resolutionRules'],
}))

import { prisma } from '@/lib/prisma'
import { embedAndStoreForecast } from '@/lib/services/embedding'
import { checkTranslation } from '@/lib/services/translation'
import { correctEnglishTranslation } from '../english-correction'

const HE_RULES = 'ייפתר כן אם מפלגת ישר תפרוש'
const BAD = 'Resolves YES if the Yesh Atid party withdraws'
const GOOD = 'Resolves YES if the Yashar party withdraws'
const FORECAST = { originalLanguage: 'he', claimText: 'Will a party withdraw?', detailsText: null, resolutionRules: BAD }

const mockFind = vi.mocked(prisma.prediction.findUnique)
const mockRows = vi.mocked(prisma.predictionTranslation.findMany)
const mockCheck = vi.mocked(checkTranslation)

beforeEach(() => {
  vi.clearAllMocks()
  mockFind.mockResolvedValue(FORECAST as never)
  mockRows.mockResolvedValue([{ fieldName: 'resolutionRules', translatedText: HE_RULES, sourceHash: `h:${BAD}` }] as never)
})

describe('correctEnglishTranslation (daatan#2473)', () => {
  it('replaces the English, keeps the original row re-hashed, drops the other languages', async () => {
    mockCheck.mockResolvedValue([])
    const res = await correctEnglishTranslation('p1', { resolutionRules: GOOD }, 'admin1')

    expect(res).toEqual({ ok: true, changed: ['resolutionRules'], check: 'ok' })
    expect(mockCheck).toHaveBeenCalledWith(
      expect.objectContaining({ resolutionRules: HE_RULES }),
      expect.objectContaining({ resolutionRules: GOOD }),
    )
    expect(tx.predictionTranslation.update).toHaveBeenCalledWith({
      where: { predictionId_fieldName_language: { predictionId: 'p1', fieldName: 'resolutionRules', language: 'he' } },
      data: { sourceHash: `h:${GOOD}` },
    })
    expect(tx.predictionTranslation.deleteMany).toHaveBeenCalledWith({
      where: { predictionId: 'p1', fieldName: 'resolutionRules', language: { not: 'he' } },
    })
    expect(tx.prediction.update.mock.calls[0][0].data).toEqual({
      claimText: undefined, headline: undefined, detailsText: undefined, resolutionRules: GOOD,
    })
    expect(embedAndStoreForecast).not.toHaveBeenCalled()
  })

  it('returns what the meaning check found and saves nothing until acknowledged', async () => {
    const problems = [{ original: 'מפלגת ישר', english: 'Yesh Atid', why: 'another party' }]
    mockCheck.mockResolvedValue(problems)

    const refused = await correctEnglishTranslation('p1', { resolutionRules: BAD + '!' }, 'admin1')
    expect(refused).toMatchObject({ ok: false, status: 409, mismatches: problems })
    expect(tx.prediction.update).not.toHaveBeenCalled()

    const saved = await correctEnglishTranslation('p1', { resolutionRules: BAD + '!', acknowledgeMismatch: true }, 'admin1')
    expect(saved).toEqual({ ok: true, changed: ['resolutionRules'], check: 'acknowledged' })
    expect(tx.prediction.update).toHaveBeenCalled()
  })

  it('saves as unchecked when the check cannot run', async () => {
    mockCheck.mockResolvedValue(null)
    expect(await correctEnglishTranslation('p1', { resolutionRules: GOOD }, 'admin1')).toMatchObject({ check: 'unchecked' })
    expect(tx.prediction.update).toHaveBeenCalled()
  })

  it('skips the check when the field has no original row', async () => {
    mockRows.mockResolvedValue([])
    expect(await correctEnglishTranslation('p1', { resolutionRules: GOOD }, 'admin1')).toMatchObject({ check: 'no-original' })
    expect(mockCheck).not.toHaveBeenCalled()
    expect(tx.predictionTranslation.update).not.toHaveBeenCalled()
  })

  it('leaves a stale original row alone: not checked against, not re-hashed', async () => {
    mockRows.mockResolvedValue([{ fieldName: 'resolutionRules', translatedText: HE_RULES, sourceHash: 'h:older English' }] as never)
    expect(await correctEnglishTranslation('p1', { resolutionRules: GOOD }, 'admin1')).toMatchObject({ check: 'no-original' })
    expect(mockCheck).not.toHaveBeenCalled()
    expect(tx.predictionTranslation.update).not.toHaveBeenCalled()
    expect(tx.prediction.update).toHaveBeenCalled()
  })

  it('a claim correction clears the headline and re-embeds', async () => {
    mockRows.mockResolvedValue([])
    await correctEnglishTranslation('p1', { claimText: 'Will the Yashar party withdraw?' }, 'admin1')
    expect(tx.prediction.update.mock.calls[0][0].data).toMatchObject({ claimText: 'Will the Yashar party withdraw?', headline: null })
    expect(tx.predictionTranslation.deleteMany).toHaveBeenCalledWith({
      where: { predictionId: 'p1', fieldName: { in: ['headline', 'displayHeadline'] } },
    })
    expect(embedAndStoreForecast).toHaveBeenCalledWith('p1', 'Will the Yashar party withdraw?')
  })

  it('does nothing when the text is unchanged', async () => {
    expect(await correctEnglishTranslation('p1', { resolutionRules: ` ${BAD} ` }, 'admin1')).toEqual({ ok: true, changed: [], check: null })
    expect(mockCheck).not.toHaveBeenCalled()
    expect(tx.prediction.update).not.toHaveBeenCalled()
  })

  it('refuses non-English text, an English-authored forecast, and a missing one', async () => {
    expect(await correctEnglishTranslation('p1', { resolutionRules: HE_RULES + '?' }, 'admin1')).toMatchObject({ status: 400 })
    mockFind.mockResolvedValueOnce({ ...FORECAST, originalLanguage: null } as never)
    expect(await correctEnglishTranslation('p1', { resolutionRules: GOOD }, 'admin1')).toMatchObject({ status: 400 })
    mockFind.mockResolvedValueOnce(null)
    expect(await correctEnglishTranslation('p1', { resolutionRules: GOOD }, 'admin1')).toMatchObject({ status: 404 })
    expect(tx.prediction.update).not.toHaveBeenCalled()
  })
})
