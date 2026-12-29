import { describe, it, expect, vi, beforeEach } from 'vitest'

const tx = {
  prediction: { update: vi.fn().mockResolvedValue({ id: 'p1' }) },
  predictionTranslation: { deleteMany: vi.fn(), createMany: vi.fn() },
  predictionOption: { deleteMany: vi.fn(), createMany: vi.fn() },
}

vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findUnique: vi.fn() },
    predictionTranslation: { deleteMany: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  },
}))
vi.mock('@/lib/services/embedding', () => ({ embedText: vi.fn(), embedAndStoreForecast: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/services/indexnow', () => ({ notifyIndexNow: vi.fn() }))
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))
vi.mock('@/lib/services/translation', () => ({
  normalizeForecastToEnglish: vi.fn(),
  reportTranslationVerification: vi.fn(),
  translatePredictionToAllLocales: vi.fn().mockResolvedValue(undefined),
  sourceHash: (s: string) => `h:${s}`,
  hasNonLatinScript: (s: string) => /[\u0400-\u04FF\u0590-\u05FF]/.test(s),
  TRANSLATABLE_FIELDS: ['claimText', 'detailsText', 'resolutionRules'],
}))

import { prisma } from '@/lib/prisma'
import { embedAndStoreForecast } from '@/lib/services/embedding'
import { normalizeForecastToEnglish, reportTranslationVerification } from '@/lib/services/translation'
import { updateForecast, ForecastTranslationUnavailableError } from '../forecast'
import { ForecastDateConflictError } from '@/lib/utils/text-date-conflict'

const HEBREW = 'לפחות מפלגה אחת תפרוש מהמרוץ'
const ENGLISH = 'At least one party will withdraw from the race'

const mockFindUnique = vi.mocked(prisma.prediction.findUnique)
const mockNormalize = vi.mocked(normalizeForecastToEnglish)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([])
})

describe('updateForecast — original-language edit', () => {
  it('re-derives English, keeps the slug, and seeds the original-language translation', async () => {
    mockFindUnique.mockResolvedValue({ originalLanguage: 'he' } as never)
    mockNormalize.mockResolvedValue({
      language: 'he',
      isEnglish: false,
      english: { claimText: ENGLISH, detailsText: null, resolutionRules: null },
      original: { claimText: HEBREW, detailsText: null, resolutionRules: null },
    } as never)

    await updateForecast('p1', { claimText: HEBREW })

    // normalize ran on the submitted Hebrew
    expect(mockNormalize).toHaveBeenCalledWith({ claimText: HEBREW, detailsText: null, resolutionRules: null })
    // prediction updated to the English canonical, WITHOUT touching slug/originalLanguage
    const data = tx.prediction.update.mock.calls[0][0].data
    expect(data.claimText).toBe(ENGLISH)
    expect(data).not.toHaveProperty('slug')
    expect(data).not.toHaveProperty('originalLanguage')
    // original-language translation re-seeded with the author's exact Hebrew
    expect(tx.predictionTranslation.deleteMany).toHaveBeenCalled()
    const seeded = tx.predictionTranslation.createMany.mock.calls[0][0].data
    expect(seeded).toContainEqual(expect.objectContaining({ fieldName: 'claimText', language: 'he', translatedText: HEBREW }))
    // English re-embedded
    expect(embedAndStoreForecast).toHaveBeenCalledWith('p1', ENGLISH)
    // daatan#2473: the meaning check's outcome is reported for the saved English
    expect(reportTranslationVerification).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1', claimText: ENGLISH }),
      expect.objectContaining({ language: 'he' }),
    )
  })

  it('throws ForecastTranslationUnavailableError when translation is down (never stores untranslated as canonical)', async () => {
    mockFindUnique.mockResolvedValue({ originalLanguage: 'he' } as never)
    mockNormalize.mockResolvedValue({
      language: null, isEnglish: true,
      english: { claimText: HEBREW, detailsText: null, resolutionRules: null },
      original: { claimText: HEBREW, detailsText: null, resolutionRules: null },
    } as never)

    await expect(updateForecast('p1', { claimText: HEBREW })).rejects.toBeInstanceOf(ForecastTranslationUnavailableError)
    expect(tx.prediction.update).not.toHaveBeenCalled()
  })

  it('does a direct update (no translate) for an English-authored forecast', async () => {
    mockFindUnique.mockResolvedValue({ originalLanguage: null } as never)
    await updateForecast('p1', { claimText: ENGLISH })
    expect(mockNormalize).not.toHaveBeenCalled()
    expect(tx.prediction.update.mock.calls[0][0].data.claimText).toBe(ENGLISH)
  })

  // Regression: #1368. Both embedding backfills select on `embedding IS NULL`, so a vector
  // left describing the old wording is never revisited — the direct path has to rebuild it.
  it('re-embeds after an English claim edit', async () => {
    mockFindUnique.mockResolvedValue({ originalLanguage: null } as never)
    await updateForecast('p1', { claimText: ENGLISH })
    expect(embedAndStoreForecast).toHaveBeenCalledWith('p1', ENGLISH)
  })

  it('does not re-embed when the edit leaves claimText alone', async () => {
    mockFindUnique.mockResolvedValue({ originalLanguage: null } as never)
    await updateForecast('p1', { isPublic: false })
    expect(embedAndStoreForecast).not.toHaveBeenCalled()
  })

  it('still returns the updated forecast when re-embedding fails', async () => {
    mockFindUnique.mockResolvedValue({ originalLanguage: null } as never)
    vi.mocked(embedAndStoreForecast).mockRejectedValueOnce(new Error('gemini down'))
    await expect(updateForecast('p1', { claimText: ENGLISH })).resolves.toEqual({ id: 'p1' })
  })

  it('stores a Latin rewrite of an original-language forecast as the English, untranslated', async () => {
    mockFindUnique.mockResolvedValue({ originalLanguage: 'he' } as never)
    await updateForecast('p1', { claimText: ENGLISH })
    expect(mockNormalize).not.toHaveBeenCalled()
    // no original left for the field: its rows go, none is seeded
    expect(tx.predictionTranslation.deleteMany).toHaveBeenCalledWith({
      where: { predictionId: 'p1', fieldName: { in: ['claimText', 'headline', 'displayHeadline'] } },
    })
    expect(tx.predictionTranslation.createMany).not.toHaveBeenCalled()
    expect(tx.prediction.update.mock.calls[0][0].data.claimText).toBe(ENGLISH)
  })
})

// daatan#2473: the edit form sends every text field on every save, in the author's language.
describe('updateForecast — edits of a non-English forecast keep what they do not change', () => {
  const STORED = {
    originalLanguage: 'he',
    claimText: ENGLISH,
    detailsText: 'Party list registration closes in March',
    resolutionRules: 'Resolves YES if a party leaves the race',
  }
  const HE_DETAILS = 'רישום הרשימות נסגר במרץ'
  const HE_RULES = 'ייפתר כן אם מפלגה פורשת'
  const originalRows = (over: Partial<Record<string, string>> = {}) =>
    [
      { fieldName: 'claimText', translatedText: HEBREW, sourceHash: over.claimText ?? `h:${STORED.claimText}` },
      { fieldName: 'detailsText', translatedText: HE_DETAILS, sourceHash: over.detailsText ?? `h:${STORED.detailsText}` },
      { fieldName: 'resolutionRules', translatedText: HE_RULES, sourceHash: over.resolutionRules ?? `h:${STORED.resolutionRules}` },
    ]

  it('a re-save of the unchanged original translates nothing and keeps every translation', async () => {
    mockFindUnique.mockResolvedValue(STORED as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue(originalRows() as never)

    await updateForecast('p1', { claimText: HEBREW, detailsText: HE_DETAILS, resolutionRules: HE_RULES, isPublic: false })

    expect(mockNormalize).not.toHaveBeenCalled()
    expect(tx.predictionTranslation.deleteMany).not.toHaveBeenCalled()
    const data = tx.prediction.update.mock.calls[0][0].data
    expect(data).toMatchObject({ claimText: undefined, detailsText: undefined, resolutionRules: undefined, isPublic: false })
    expect(embedAndStoreForecast).not.toHaveBeenCalled()
  })

  it('a claim-only PATCH leaves details and rules alone (they used to be nulled)', async () => {
    mockFindUnique.mockResolvedValue(STORED as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue(originalRows() as never)
    const HE2 = 'לפחות שתי מפלגות יפרשו מהמרוץ'
    mockNormalize.mockResolvedValue({
      language: 'he', isEnglish: false,
      english: { claimText: 'At least two parties will withdraw from the race', detailsText: null, resolutionRules: null },
      original: { claimText: HE2, detailsText: null, resolutionRules: null },
    } as never)

    await updateForecast('p1', { claimText: HE2 })

    const data = tx.prediction.update.mock.calls[0][0].data
    expect(data.claimText).toBe('At least two parties will withdraw from the race')
    expect(data.detailsText).toBeUndefined()
    expect(data.resolutionRules).toBeUndefined()
    expect(tx.predictionTranslation.deleteMany).toHaveBeenCalledWith({
      where: { predictionId: 'p1', fieldName: { in: ['claimText', 'headline', 'displayHeadline'] } },
    })
  })

  it('a rules-only Hebrew PATCH is translated, not stored as English', async () => {
    mockFindUnique.mockResolvedValue(STORED as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue(originalRows() as never)
    const HE_RULES2 = 'ייפתר כן אם שתי מפלגות פורשות'
    mockNormalize.mockResolvedValue({
      language: 'he', isEnglish: false,
      english: { claimText: ENGLISH, detailsText: null, resolutionRules: 'Resolves YES if two parties leave the race' },
      original: { claimText: HEBREW, detailsText: null, resolutionRules: HE_RULES2 },
    } as never)

    await updateForecast('p1', { resolutionRules: HE_RULES2 })

    // the author's claim goes along as context
    expect(mockNormalize).toHaveBeenCalledWith({ claimText: HEBREW, detailsText: null, resolutionRules: HE_RULES2 })
    const data = tx.prediction.update.mock.calls[0][0].data
    expect(data.resolutionRules).toBe('Resolves YES if two parties leave the race')
    expect(data.claimText).toBeUndefined()
    expect(data.headline).toBeUndefined()
    expect(tx.predictionTranslation.deleteMany).toHaveBeenCalledWith({
      where: { predictionId: 'p1', fieldName: { in: ['resolutionRules'] } },
    })
    expect(tx.predictionTranslation.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({
        fieldName: 'resolutionRules', language: 'he', translatedText: HE_RULES2,
        sourceHash: 'h:Resolves YES if two parties leave the race',
      }),
    ])
    expect(embedAndStoreForecast).not.toHaveBeenCalled()
  })

  it('without the author\'s claim, a changed field takes the translator\'s claim slot (never an English claim as context)', async () => {
    mockFindUnique.mockResolvedValue(STORED as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue(originalRows({ claimText: 'h:old' }) as never)
    const HE_RULES2 = 'ייפתר כן אם שתי מפלגות פורשות'
    mockNormalize.mockResolvedValue({
      language: 'he', isEnglish: false,
      english: { claimText: 'Resolves YES if two parties leave the race', detailsText: null, resolutionRules: null },
      original: { claimText: HE_RULES2, detailsText: null, resolutionRules: null },
    } as never)

    await updateForecast('p1', { resolutionRules: HE_RULES2 })

    expect(mockNormalize).toHaveBeenCalledWith({ claimText: HE_RULES2, detailsText: null, resolutionRules: null })
    const data = tx.prediction.update.mock.calls[0][0].data
    expect(data.resolutionRules).toBe('Resolves YES if two parties leave the race')
    expect(data.claimText).toBeUndefined()
    expect(tx.predictionTranslation.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ fieldName: 'resolutionRules', translatedText: HE_RULES2 }),
    ])
  })

  it('refuses to store a field the translator handed back untranslated', async () => {
    mockFindUnique.mockResolvedValue(STORED as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue(originalRows() as never)
    const HE_RULES2 = 'ייפתר כן אם שתי מפלגות פורשות'
    mockNormalize.mockResolvedValue({
      language: 'he', isEnglish: false,
      english: { claimText: ENGLISH, detailsText: null, resolutionRules: HE_RULES2 },
      original: { claimText: HEBREW, detailsText: null, resolutionRules: HE_RULES2 },
    } as never)

    await expect(updateForecast('p1', { resolutionRules: HE_RULES2 })).rejects.toBeInstanceOf(ForecastTranslationUnavailableError)
    expect(tx.prediction.update).not.toHaveBeenCalled()
  })

  it('a stale original row is not the original: the English the form fell back to is unchanged', async () => {
    mockFindUnique.mockResolvedValue(STORED as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue(originalRows({ detailsText: 'h:old' }) as never)

    await updateForecast('p1', { claimText: HEBREW, detailsText: STORED.detailsText, resolutionRules: HE_RULES })

    expect(mockNormalize).not.toHaveBeenCalled()
    expect(tx.predictionTranslation.deleteMany).not.toHaveBeenCalled()
  })

  it('a non-text edit never reaches the translator', async () => {
    mockFindUnique.mockResolvedValue(STORED as never)
    await updateForecast('p1', { isPublic: false })
    expect(mockNormalize).not.toHaveBeenCalled()
    expect(prisma.predictionTranslation.findMany).not.toHaveBeenCalled()
    expect(tx.predictionTranslation.deleteMany).not.toHaveBeenCalled()
  })

  it('does not alert on a check finding about the claim it only sent as context', async () => {
    mockFindUnique.mockResolvedValue(STORED as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue(originalRows() as never)
    const HE_DETAILS2 = 'רישום הרשימות נסגר באפריל'
    mockNormalize.mockResolvedValue({
      language: 'he', isEnglish: false,
      english: { claimText: 'At least one faction will quit', detailsText: 'Party list registration closes in April', resolutionRules: null },
      original: { claimText: HEBREW, detailsText: HE_DETAILS2, resolutionRules: null },
      verification: { status: 'mismatch', problems: [{ original: 'מפלגה', english: 'faction', why: 'party became faction' }] },
    } as never)

    await updateForecast('p1', { detailsText: HE_DETAILS2 })

    expect(reportTranslationVerification).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ verification: expect.objectContaining({ status: 'ok', problems: [] }) }),
    )
  })

  it('an English-authored forecast drops only the changed fields\' translations', async () => {
    mockFindUnique.mockResolvedValue({ ...STORED, originalLanguage: null } as never)
    await updateForecast('p1', { claimText: ENGLISH, detailsText: 'New details', resolutionRules: STORED.resolutionRules })
    expect(tx.predictionTranslation.deleteMany).toHaveBeenCalledWith({
      where: { predictionId: 'p1', fieldName: { in: ['detailsText'] } },
    })
    const data = tx.prediction.update.mock.calls[0][0].data
    expect(data.claimText).toBeUndefined()
    expect(data.detailsText).toBe('New details')
    expect(embedAndStoreForecast).not.toHaveBeenCalled()
  })
})

describe('updateForecast — dates must agree (daatan#2734)', () => {
  const stored = {
    status: 'ACTIVE',
    originalLanguage: null as string | null,
    claimText: 'The thing will happen by December 31, 2099',
    detailsText: 'Details',
    resolutionRules: 'Resolves YES if it happens by December 31, 2098.',
    resolveByDatetime: new Date('2099-12-31T23:59:59Z'),
  }

  it('refuses an edit that leaves the rules on another deadline', async () => {
    mockFindUnique.mockResolvedValue(stored as never)
    await expect(updateForecast('p1', { resolutionRules: 'Resolves YES if it happens by June 1, 2098.' }))
      .rejects.toBeInstanceOf(ForecastDateConflictError)
    expect(tx.prediction.update).not.toHaveBeenCalled()
  })

  it('refuses a moved date that the rules do not name', async () => {
    mockFindUnique.mockResolvedValue({ ...stored, claimText: 'The thing will happen', resolutionRules: 'By December 31, 2099.' } as never)
    await expect(updateForecast('p1', { resolveByDatetime: '2100-06-30T23:59:59Z' })).rejects.toBeInstanceOf(ForecastDateConflictError)
  })

  it('saves the edit that fixes the rules', async () => {
    mockFindUnique.mockResolvedValue(stored as never)
    await updateForecast('p1', { resolutionRules: 'Resolves YES if it happens by December 31, 2099.' })
    expect(tx.prediction.update).toHaveBeenCalled()
  })

  it('saves an edit of the details of a forecast with an old conflict, sent with every field', async () => {
    mockFindUnique.mockResolvedValue(stored as never)
    await updateForecast('p1', {
      claimText: stored.claimText, resolutionRules: stored.resolutionRules, detailsText: 'New details',
      resolveByDatetime: '2099-12-31T23:59:00.000Z',
    })
    expect(tx.prediction.update).toHaveBeenCalled()
  })

  it('checks the English version of an edit in another language', async () => {
    mockFindUnique.mockResolvedValue({ ...stored, originalLanguage: 'he' } as never)
    const rules = 'ייקבע ככן אם יקרה עד 1 ביוני 2098.'
    mockNormalize.mockResolvedValue({
      language: 'he', isEnglish: false,
      english: { claimText: 'Resolves YES if it happens by June 1, 2098.', detailsText: null, resolutionRules: null },
      original: { claimText: rules, detailsText: null, resolutionRules: null },
    } as never)
    await expect(updateForecast('p1', { resolutionRules: rules })).rejects.toBeInstanceOf(ForecastDateConflictError)
    expect(tx.prediction.update).not.toHaveBeenCalled()
  })
})
