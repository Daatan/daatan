import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findUnique: vi.fn() },
    predictionTranslation: { findMany: vi.fn(), upsert: vi.fn() },
    predictionHeadlineRevision: { findMany: vi.fn() },
  },
}))
vi.mock('@/lib/llm', () => ({ llmService: { generateContent: vi.fn() } }))
vi.mock('@/lib/services/telegram', () => ({ notifyTranslationFailed: vi.fn(), notifyTranslationMismatch: vi.fn() }))
vi.mock('@/lib/llm/providers/vertex', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/llm/providers/vertex')>()),
  vertexEnv: vi.fn(() => null),
  vertexAccessToken: vi.fn(async () => 'test-token'),
}))

import {
  translatePrediction,
  getCachedPredictionTranslation,
  getDivergedOriginal,
  sourceHash,
  callGeminiTranslate,
  headlineTranslationProblem,
  languageName,
  hasNonLatinScript,
  normalizeForecastToEnglish,
  normalizeTitleForDedup,
  detectScriptLanguage,
  localizeForecastForAuthor,
  reportTranslationVerification,
} from '../translation'
import { prisma } from '@/lib/prisma'
import { llmService } from '@/lib/llm'
import { vertexEnv } from '@/lib/llm/providers/vertex'
import { notifyTranslationMismatch } from '@/lib/services/telegram'

const HEBREW_CLAIM = 'לפחות שתי מפלגות ערביות יתמודדו בבחירות 2026.'

const PREDICTION = {
  claimText: 'Ebola will spread to the USA by 2026',
  detailsText: 'Original details, version 1.',
  resolutionRules: 'YES if confirmed by the CDC.',
}

describe('languageName', () => {
  it('maps known locale codes to full English language names', () => {
    expect(languageName('he')).toBe('Hebrew')
    expect(languageName('ru')).toBe('Russian')
    expect(languageName('eo')).toBe('Esperanto')
    expect(languageName('en')).toBe('English')
  })

  it('falls back to the raw code for unknown locales', () => {
    expect(languageName('xx')).toBe('xx')
  })
})

describe('sourceHash', () => {
  it('is deterministic and differs for different text', () => {
    expect(sourceHash('abc')).toBe(sourceHash('abc'))
    expect(sourceHash('abc')).not.toBe(sourceHash('abd'))
    expect(sourceHash('abc')).toHaveLength(64)
  })
})

describe('callGeminiTranslate prompt', () => {
  it('targets the named language, includes context, and trims output', async () => {
    vi.mocked(llmService.generateContent).mockResolvedValue({ text: ' שלום ' } as never)
    const out = await callGeminiTranslate('Hello', 'he', 'the forecast claim')
    expect(out).toBe('שלום') // trimmed
    const prompt = vi.mocked(llmService.generateContent).mock.calls[0][0].prompt
    expect(prompt).toContain('Hebrew') // full language name, not "he"
    expect(prompt).not.toContain(' he ')
    expect(prompt).toContain('the forecast claim')
    expect(prompt).toContain('Hello')
    expect(prompt).not.toContain('two lines of a phone screen')
    // daatan#2473: the faithfulness rule, for every target language.
    expect(prompt).toContain('change the language, not the content')
    expect(prompt).toContain("standard Hebrew form, transliterate it")
  })

  it('adds the card-headline length and qualifier rule only for headlines', async () => {
    vi.mocked(llmService.generateContent).mockResolvedValue({ text: 'x' } as never)
    await callGeminiTranslate('Benny Gantz will withdraw from the race before the elections', 'he', 'claim', undefined, true)
    const prompt = vi.mocked(llmService.generateContent).mock.calls.at(-1)![0].prompt
    expect(prompt).toContain('two lines of a phone screen')
    expect(prompt).toContain('every qualifier')
  })
})

describe('headlineTranslationProblem', () => {
  it('accepts a short translation that keeps the negation (he, ru)', () => {
    expect(headlineTranslationProblem('Russia will not unblock Telegram', 'רוסיה לא תבטל את חסימת טלגרם', 'he')).toBeNull()
    expect(headlineTranslationProblem('Russia will not unblock Telegram', 'Россия не разблокирует Telegram', 'ru')).toBeNull()
  })
  it('accepts a Hebrew prefixed negation (ולא, שלא)', () => {
    expect(headlineTranslationProblem('Gantz will not run, and Eisenkot will', 'גנץ ולא אייזנקוט', 'he')).toBeNull()
  })
  it('rejects a translation over the character or word limit', () => {
    expect(headlineTranslationProblem('x will win', 'א'.repeat(61), 'he')).toMatch(/too long/)
    expect(headlineTranslationProblem('x will win', Array(13).fill('א').join(' '), 'he')).toMatch(/too long/)
  })
  it('rejects an empty translation', () => {
    expect(headlineTranslationProblem('x will win', '', 'he')).toBe('it is empty')
  })
  it('rejects a dropped negation, but only when the source has an explicit one', () => {
    expect(headlineTranslationProblem('Russia will not unblock Telegram', 'רוסיה תבטל את חסימת טלגרם', 'he')).toMatch(/negation/)
    expect(headlineTranslationProblem('Russia will unblock Telegram', 'רוסיה תבטל את חסימת טלגרם', 'he')).toBeNull()
  })
  it('skips the negation check for languages without a marker table', () => {
    expect(headlineTranslationProblem('Russia will not unblock Telegram', 'Rusio malŝlosos Telegram', 'eo')).toBeNull()
  })
})

describe('display-only headline revision (headline-revisions.ts)', () => {
  const PUBLISHED = 'Gantz will withdraw'
  const REVISED = 'Benny Gantz will withdraw from the race before the elections'
  const HE = 'בני גנץ יפרוש מהמרוץ לפני הבחירות'
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ ...PREDICTION, headline: PUBLISHED } as never)
    vi.mocked(prisma.predictionHeadlineRevision.findMany).mockResolvedValue([
      { predictionId: 'p1', headline: REVISED, claimHash: sourceHash(PREDICTION.claimText) },
    ] as never)
    vi.mocked(prisma.predictionTranslation.upsert).mockResolvedValue({} as never)
  })

  it('translates the revised headline and caches it under displayHeadline, leaving the headline row alone', async () => {
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([] as never)
    vi.mocked(llmService.generateContent).mockImplementation((async (req: { prompt: string }) =>
      ({ text: req.prompt.includes('card headline') ? HE : 'TRANSLATED' })) as never)

    const result = await translatePrediction('p1', 'he')

    expect(result.headline).toBe(HE)
    const prompts = vi.mocked(llmService.generateContent).mock.calls.map((c) => c[0].prompt)
    expect(prompts.some((p) => p.includes(REVISED))).toBe(true)
    // the published headline is only ever the translation source if no revision is active
    expect(prompts.filter((p) => p.includes('card headline')).every((p) => p.includes(REVISED))).toBe(true)
    const rows = vi.mocked(prisma.predictionTranslation.upsert).mock.calls.map((c) => c[0].create.fieldName)
    expect(rows).toContain('displayHeadline')
    expect(rows).not.toContain('headline')
  })

  it('serves the cached displayHeadline row as the headline, and ignores the published headline row', async () => {
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([
      { fieldName: 'headline', translatedText: 'גנץ יפרוש', sourceHash: sourceHash(PUBLISHED) },
      { fieldName: 'displayHeadline', translatedText: HE, sourceHash: sourceHash(REVISED) },
    ] as never)
    expect(await getCachedPredictionTranslation('p1', 'he')).toEqual({ headline: HE })
  })

  it('falls back to the published headline row once the claim was edited (revision retired)', async () => {
    vi.mocked(prisma.predictionHeadlineRevision.findMany).mockResolvedValue([
      { predictionId: 'p1', headline: REVISED, claimHash: sourceHash('an older claim') },
    ] as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([
      { fieldName: 'headline', translatedText: 'גנץ יפרוש', sourceHash: sourceHash(PUBLISHED) },
      { fieldName: 'displayHeadline', translatedText: HE, sourceHash: sourceHash(REVISED) },
    ] as never)
    expect(await getCachedPredictionTranslation('p1', 'he')).toEqual({ headline: 'גנץ יפרוש' })
  })
})

describe('getCachedPredictionTranslation — only current-source rows (#1827)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('drops a row made from an older source (regenerated headline, edited details)', async () => {
    vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ ...PREDICTION, headline: 'Russia will unblock Telegram' } as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([
      { fieldName: 'claimText', translatedText: 'he-claim', sourceHash: sourceHash(PREDICTION.claimText) },
      { fieldName: 'detailsText', translatedText: 'he-old-details', sourceHash: sourceHash('older details') },
      { fieldName: 'headline', translatedText: 'רוסיה מתירה את טלגרם', sourceHash: sourceHash('Russia unblocks Telegram') },
      { fieldName: 'resolutionRules', translatedText: 'he-rules', sourceHash: null },
    ] as never)

    expect(await getCachedPredictionTranslation('p1', 'he')).toEqual({ claimText: 'he-claim' })
  })

  it('returns {} for a missing forecast', async () => {
    vi.mocked(prisma.prediction.findUnique).mockResolvedValue(null as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([] as never)
    expect(await getCachedPredictionTranslation('nope', 'he')).toEqual({})
  })
})

describe('translatePrediction — content-aware cache', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(prisma.prediction.findUnique).mockResolvedValue(PREDICTION as never)
    vi.mocked(prisma.predictionTranslation.upsert).mockResolvedValue({} as never)
    vi.mocked(llmService.generateContent).mockResolvedValue({ text: 'TRANSLATED' } as never)
  })

  it('serves the cache only when the source hash matches (no LLM call)', async () => {
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([
      { fieldName: 'claimText', translatedText: 'he-claim', sourceHash: sourceHash(PREDICTION.claimText) },
      { fieldName: 'detailsText', translatedText: 'he-details', sourceHash: sourceHash(PREDICTION.detailsText) },
      { fieldName: 'resolutionRules', translatedText: 'he-rules', sourceHash: sourceHash(PREDICTION.resolutionRules) },
    ] as never)

    const result = await translatePrediction('p1', 'he')

    expect(result.detailsText).toBe('he-details')
    expect(llmService.generateContent).not.toHaveBeenCalled()
    expect(prisma.predictionTranslation.upsert).not.toHaveBeenCalled()
  })

  it('re-translates a field whose source changed (stale hash)', async () => {
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([
      { fieldName: 'claimText', translatedText: 'he-claim', sourceHash: sourceHash(PREDICTION.claimText) },
      // detailsText was rewritten — cached hash is for the OLD text
      { fieldName: 'detailsText', translatedText: 'STALE he-details', sourceHash: sourceHash('Old details that no longer match') },
      { fieldName: 'resolutionRules', translatedText: 'he-rules', sourceHash: sourceHash(PREDICTION.resolutionRules) },
    ] as never)

    const result = await translatePrediction('p1', 'he')

    // only detailsText re-translated
    expect(llmService.generateContent).toHaveBeenCalledOnce()
    expect(result.detailsText).toBe('TRANSLATED')
    // re-translated with the new source hash + the claim as context
    expect(prisma.predictionTranslation.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { translatedText: 'TRANSLATED', sourceHash: sourceHash(PREDICTION.detailsText) },
      }),
    )
    const prompt = vi.mocked(llmService.generateContent).mock.calls[0][0].prompt
    expect(prompt).toContain(PREDICTION.claimText) // claim passed as context for detailsText
    expect(prompt).toContain('already translated as: "he-claim"') // #1825: same names as the claim
  })

  it("strips a trailing period from a translated headline (#1825)", async () => {
    vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ ...PREDICTION, headline: 'Ben-Gvir will not reserve Silman' } as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([] as never)
    vi.mocked(llmService.generateContent).mockResolvedValue({ text: 'בן-גביר לא ישריין את סילמן.' } as never)

    const result = await translatePrediction('p1', 'he')

    expect(result.headline).toBe('בן-גביר לא ישריין את סילמן')
    expect(result.claimText).toBe('בן-גביר לא ישריין את סילמן.') // other fields untouched
  })

  describe('headline translation guards', () => {
    const HEADLINE = 'Benny Gantz will not withdraw from the race before the elections'
    const LONG_HE = 'בני גנץ לא ייסוג מהמרוץ לבחירות לפני מועד הבחירות הקרובות לכנסת העשרים וחמש ולא יפרוש'
    const OK_HE = 'בני גנץ לא יפרוש מהמרוץ לפני הבחירות'

    // The headline prompt is the only one carrying the card-headline rule.
    const headlineReplies = (...replies: string[]) => {
      const queue = [...replies]
      vi.mocked(llmService.generateContent).mockImplementation((async (req: { prompt: string }) =>
        ({ text: req.prompt.includes('card headline') ? queue.shift() : 'TRANSLATED' })) as never)
      return queue
    }
    const headlinePrompts = () =>
      vi.mocked(llmService.generateContent).mock.calls.map((c) => c[0].prompt).filter((p) => p.includes('card headline'))
    const setup = () => {
      vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ ...PREDICTION, headline: HEADLINE } as never)
      vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([] as never)
    }

    it('retries once with a hint when the translation is too long, and keeps the short result', async () => {
      setup()
      headlineReplies(LONG_HE, OK_HE)
      const result = await translatePrediction('p1', 'he')
      expect(result.headline).toBe(OK_HE)
      const prompts = headlinePrompts()
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toContain(`was rejected: it is too long (${LONG_HE.length} characters`)
      expect(prisma.predictionTranslation.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: expect.objectContaining({ fieldName: 'headline', translatedText: OK_HE }) }),
      )
    })

    it('retries when the translation drops an explicit negation', async () => {
      setup()
      headlineReplies('בני גנץ יפרוש מהמרוץ לפני הבחירות', OK_HE)
      const result = await translatePrediction('p1', 'he')
      expect(result.headline).toBe(OK_HE)
      expect(headlinePrompts()[1]).toContain('it drops the negation of the source')
    })

    it('keeps the English headline and caches nothing when the retry is still too long', async () => {
      setup()
      headlineReplies(LONG_HE, LONG_HE)
      const result = await translatePrediction('p1', 'he')
      expect(result.headline).toBe(HEADLINE)
      expect(headlinePrompts()).toHaveLength(2)
      const stored = vi.mocked(prisma.predictionTranslation.upsert).mock.calls.map((c) => c[0].create.fieldName)
      expect(stored).not.toContain('headline')
      expect(stored).toContain('claimText')
    })

    it('does not retry a translation that fits and keeps its negation', async () => {
      setup()
      headlineReplies(OK_HE)
      expect((await translatePrediction('p1', 'he')).headline).toBe(OK_HE)
      expect(headlinePrompts()).toHaveLength(1)
    })
  })

  it('does not pass a failed claim translation as the translated claim', async () => {
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([] as never)
    vi.mocked(llmService.generateContent)
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue({ text: 'TRANSLATED' } as never)

    await translatePrediction('p1', 'he')

    const detailsPrompt = vi.mocked(llmService.generateContent).mock.calls[1][0].prompt
    expect(detailsPrompt).not.toContain('already translated as')
  })

  describe("the author's original (daatan#2486)", () => {
    const stale = (fieldName: string) => ({ fieldName, translatedText: `author ${fieldName}`, sourceHash: sourceHash('older English') })
    const ROWS = [stale('claimText'), stale('detailsText'), stale('resolutionRules')]
    const writtenFields = () =>
      vi.mocked(prisma.predictionTranslation.upsert).mock.calls.map((c) => c[0].create.fieldName)

    beforeEach(() => {
      vi.mocked(prisma.prediction.findUnique).mockResolvedValue({ ...PREDICTION, originalLanguage: 'he' } as never)
      vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue(ROWS as never)
    })

    it('is never translated over: a stale claim and rules come back in English', async () => {
      const result = await translatePrediction('p1', 'he')

      expect(result.claimText).toBe(PREDICTION.claimText)
      expect(result.resolutionRules).toBe(PREDICTION.resolutionRules)
      // Details may be machine-made after a context update, so they still re-translate.
      expect(result.detailsText).toBe('TRANSLATED')
      expect(writtenFields()).toEqual(['detailsText'])
    })

    it('does not stop another language from re-translating', async () => {
      await translatePrediction('p1', 'ru')
      expect(writtenFields()).toEqual(['claimText', 'detailsText', 'resolutionRules'])
    })

    it('does not stop a field that has no original row from being translated', async () => {
      vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([] as never)
      await translatePrediction('p1', 'he')
      expect(writtenFields()).toEqual(['claimText', 'detailsText', 'resolutionRules'])
    })

    it('getDivergedOriginal returns only the stale claim and rules', async () => {
      vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([
        { ...stale('claimText'), sourceHash: sourceHash(PREDICTION.claimText) },
        stale('resolutionRules'),
      ] as never)
      expect(await getDivergedOriginal('p1', 'he')).toEqual({ resolutionRules: 'author resolutionRules' })
    })
  })

  it('re-translates legacy rows with a null source hash', async () => {
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([
      { fieldName: 'claimText', translatedText: 'legacy', sourceHash: null },
    ] as never)

    await translatePrediction('p1', 'he')

    // claimText (null hash) re-translated; detailsText + rules have no row → also translated
    expect(llmService.generateContent).toHaveBeenCalledTimes(3)
  })
})

describe('hasNonLatinScript', () => {
  it('flags non-Latin scripts and passes pure-Latin text', () => {
    expect(hasNonLatinScript(HEBREW_CLAIM)).toBe(true)
    expect(hasNonLatinScript('Большинство')).toBe(true) // Cyrillic
    expect(hasNonLatinScript('Will Bitcoin hit $100k by 2026?')).toBe(false)
    expect(hasNonLatinScript('Café résumé naïve — 2026')).toBe(false) // Latin-1 accents
  })
})

describe('normalizeForecastToEnglish', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns English input unchanged without calling the LLM', async () => {
    const out = await normalizeForecastToEnglish({ claimText: 'Bitcoin hits $100k by 2026' })
    expect(llmService.generateContent).not.toHaveBeenCalled()
    expect(out).toMatchObject({ language: 'en', isEnglish: true })
    expect(out.english.claimText).toBe('Bitcoin hits $100k by 2026')
    expect(out.original.claimText).toBe('Bitcoin hits $100k by 2026')
  })

  it('detects + translates non-Latin input, keeping the original', async () => {
    vi.mocked(llmService.generateContent)
      .mockResolvedValueOnce({
        text: '{"language":"he","claimText":"At least two Arab parties will run in the 2026 elections."}',
      } as never)
      .mockResolvedValueOnce({ text: '{"mismatches":[]}' } as never)

    const out = await normalizeForecastToEnglish({ claimText: HEBREW_CLAIM })

    expect(out.isEnglish).toBe(false)
    expect(out.language).toBe('he')
    expect(out.english.claimText).toBe('At least two Arab parties will run in the 2026 elections.')
    expect(out.original.claimText).toBe(HEBREW_CLAIM) // author's wording preserved
    expect(out.verification).toEqual({ status: 'ok', problems: [] })
    const [detect, check] = vi.mocked(llmService.generateContent).mock.calls.map((c) => c[0])
    expect(detect.stage).toBe('translation_detect')
    expect(detect.prompt).toContain('change the language, not the content')
    expect(check.stage).toBe('translation_check')
    expect(check.prompt).toContain(HEBREW_CLAIM)
    expect(check.prompt).toContain('At least two Arab parties will run in the 2026 elections.')
  })

  it('treats a detected "en" as already-English (no canonicalization)', async () => {
    // Latin-1 accents don't trip the script gate, but a stray CJK char would —
    // if the model still reports English, we keep the source as canonical.
    vi.mocked(llmService.generateContent).mockResolvedValue({
      text: '{"language":"en","claimText":"whatever"}',
    } as never)
    const out = await normalizeForecastToEnglish({ claimText: 'Tokyo 都 2026 climate pledge holds' })
    expect(out).toMatchObject({ language: 'en', isEnglish: true })
    expect(out.english.claimText).toBe('Tokyo 都 2026 climate pledge holds') // unchanged
  })

  it('falls back to the original (never throws) when the LLM/parse fails', async () => {
    vi.mocked(llmService.generateContent).mockResolvedValue({ text: 'not json' } as never)
    const out = await normalizeForecastToEnglish({ claimText: HEBREW_CLAIM })
    expect(out).toMatchObject({ language: null, isEnglish: true })
    expect(out.english.claimText).toBe(HEBREW_CLAIM)
  })
})

describe('normalizeForecastToEnglish — meaning check (daatan#2473)', () => {
  const ORIGINAL = 'אייזנקוט יציע לנתניהו ממשלת אחדות עם מפלגת ישר'
  const WRONG = '{"language":"he","claimText":"Eisenkot will offer Netanyahu a unity government with National Unity."}'
  const RIGHT = '{"language":"he","claimText":"Eisenkot will offer Netanyahu a unity government with the Yashar party."}'
  const FLAG = '{"mismatches":[{"original":"ישר","english":"National Unity","why":"a different party"}]}'
  const CLEAN = '{"mismatches":[]}'
  const VERTEX = { projectId: 'p', location: 'global', clientEmail: 'e', privateKey: 'k' }

  function groundedReply(text: string) {
    // A grounded answer can arrive split across parts.
    const mid = Math.floor(text.length / 2)
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: text.slice(0, mid) }, { text: text.slice(mid) }] } }] }),
      { status: 200 },
    )
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(vertexEnv).mockReturnValue(null)
    vi.unstubAllGlobals()
  })

  it('retries with Google Search when the check flags a change, and keeps the retry once it passes', async () => {
    vi.mocked(vertexEnv).mockReturnValue(VERTEX)
    const fetchMock = vi.fn(async () => groundedReply(RIGHT))
    vi.stubGlobal('fetch', fetchMock)
    vi.mocked(llmService.generateContent)
      .mockResolvedValueOnce({ text: WRONG } as never)
      .mockResolvedValueOnce({ text: FLAG } as never)
      .mockResolvedValueOnce({ text: CLEAN } as never)

    const out = await normalizeForecastToEnglish({ claimText: ORIGINAL })

    expect(out.english.claimText).toBe('Eisenkot will offer Netanyahu a unity government with the Yashar party.')
    expect(out.verification).toEqual({
      status: 'fixed',
      problems: [{ original: 'ישר', english: 'National Unity', why: 'a different party' }],
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toContain('/models/gemini-3.8-flash:generateContent')
    const body = JSON.parse(String(init.body))
    expect(body.tools).toEqual([{ googleSearch: {} }])
    expect(body.generationConfig).toEqual({ temperature: 0, thinkingConfig: { thinkingBudget: 512 } })
    const prompt: string = body.contents[0].parts[0].text
    expect(prompt).toContain('"ישר" became "National Unity": a different party')
    expect(prompt).toContain('search for it')
    expect(prompt).toContain(ORIGINAL)
  })

  it('keeps the retry and reports a mismatch when the second check still flags it', async () => {
    vi.mocked(vertexEnv).mockReturnValue(VERTEX)
    vi.stubGlobal('fetch', vi.fn(async () => groundedReply(RIGHT)))
    const left = '{"mismatches":[{"original":"ישר","english":"Yashar","why":"still unsure"}]}'
    vi.mocked(llmService.generateContent)
      .mockResolvedValueOnce({ text: WRONG } as never)
      .mockResolvedValueOnce({ text: FLAG } as never)
      .mockResolvedValueOnce({ text: left } as never)

    const out = await normalizeForecastToEnglish({ claimText: ORIGINAL })

    expect(out.english.claimText).toContain('Yashar')
    expect(out.verification).toEqual({ status: 'mismatch', problems: [{ original: 'ישר', english: 'Yashar', why: 'still unsure' }] })
  })

  it('fills a field the searching retry leaves out from the first translation, never the original', async () => {
    vi.mocked(vertexEnv).mockReturnValue(VERTEX)
    vi.stubGlobal('fetch', vi.fn(async () => groundedReply(RIGHT)))
    vi.mocked(llmService.generateContent)
      .mockResolvedValueOnce({
        text: '{"language":"he","claimText":"Eisenkot will offer Netanyahu a unity government with National Unity.","resolutionRules":"YES if the offer is reported."}',
      } as never)
      .mockResolvedValueOnce({ text: FLAG } as never)
      .mockResolvedValueOnce({ text: CLEAN } as never)

    const out = await normalizeForecastToEnglish({ claimText: ORIGINAL, resolutionRules: 'כן אם ההצעה מדווחת' })

    expect(out.english.claimText).toContain('Yashar')
    expect(out.english.resolutionRules).toBe('YES if the offer is reported.')
  })

  it('keeps the first translation and reports a mismatch when Vertex is not configured', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.mocked(llmService.generateContent)
      .mockResolvedValueOnce({ text: WRONG } as never)
      .mockResolvedValueOnce({ text: FLAG } as never)

    const out = await normalizeForecastToEnglish({ claimText: ORIGINAL })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(out.english.claimText).toContain('National Unity')
    expect(out.verification?.status).toBe('mismatch')
    expect(out.verification?.problems).toHaveLength(1)
  })

  it('saves the retry but says so when its own check fails', async () => {
    vi.mocked(vertexEnv).mockReturnValue(VERTEX)
    vi.stubGlobal('fetch', vi.fn(async () => groundedReply(RIGHT)))
    vi.mocked(llmService.generateContent)
      .mockResolvedValueOnce({ text: WRONG } as never)
      .mockResolvedValueOnce({ text: FLAG } as never)
      .mockRejectedValueOnce(new Error('LLM down'))

    const out = await normalizeForecastToEnglish({ claimText: ORIGINAL })

    expect(out.english.claimText).toContain('Yashar')
    expect(out.verification).toEqual({
      status: 'mismatch',
      problems: [{ original: 'ישר', english: 'National Unity', why: 'a different party' }],
      caveat: 'recheck-failed',
    })
  })

  it('does not start the check when the first translation used up the time budget', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(llmService.generateContent).mockImplementationOnce((() =>
        new Promise((resolve) => setTimeout(() => resolve({ text: WRONG }), 61_000))) as never)

      const pending = normalizeForecastToEnglish({ claimText: ORIGINAL })
      await vi.advanceTimersByTimeAsync(61_000)
      const out = await pending

      expect(out.verification).toEqual({ status: 'unchecked', problems: [] })
      expect(llmService.generateContent).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips the searching retry when too little of the budget is left, and says so', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(vertexEnv).mockReturnValue(VERTEX)
      const fetchMock = vi.fn(async () => groundedReply(RIGHT))
      vi.stubGlobal('fetch', fetchMock)
      const after = (ms: number, text: string) => (() =>
        new Promise((resolve) => setTimeout(() => resolve({ text }), ms))) as never
      vi.mocked(llmService.generateContent)
        .mockImplementationOnce(after(30_000, WRONG))
        .mockImplementationOnce(after(11_000, FLAG))

      const pending = normalizeForecastToEnglish({ claimText: ORIGINAL })
      await vi.advanceTimersByTimeAsync(41_000)
      const out = await pending

      expect(fetchMock).not.toHaveBeenCalled()
      expect(out.english.claimText).toContain('National Unity')
      expect(out.verification).toEqual({
        status: 'mismatch',
        problems: [{ original: 'ישר', english: 'National Unity', why: 'a different party' }],
        caveat: 'retry-skipped',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('caps the check and keeps it on the primary leg (the author waits for it)', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(llmService.generateContent)
        .mockResolvedValueOnce({ text: WRONG } as never)
        .mockImplementationOnce(((req: { signal?: AbortSignal }) =>
          new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as never)

      const pending = normalizeForecastToEnglish({ claimText: ORIGINAL })
      await vi.advanceTimersByTimeAsync(15_000)
      const out = await pending

      expect(out.english.claimText).toContain('National Unity')
      expect(out.verification).toEqual({ status: 'unchecked', problems: [] })
      const check = vi.mocked(llmService.generateContent).mock.calls[1][0]
      expect(check.primaryOnly).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the first translation when the searching call fails', async () => {
    vi.mocked(vertexEnv).mockReturnValue(VERTEX)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('quota', { status: 429 })))
    vi.mocked(llmService.generateContent)
      .mockResolvedValueOnce({ text: WRONG } as never)
      .mockResolvedValueOnce({ text: FLAG } as never)

    const out = await normalizeForecastToEnglish({ claimText: ORIGINAL })

    expect(out.english.claimText).toContain('National Unity')
    expect(out.verification?.status).toBe('mismatch')
  })

  it('saves the translation unchecked when the check itself fails', async () => {
    vi.mocked(llmService.generateContent)
      .mockResolvedValueOnce({ text: WRONG } as never)
      .mockRejectedValueOnce(new Error('LLM down'))

    const out = await normalizeForecastToEnglish({ claimText: ORIGINAL })

    expect(out.isEnglish).toBe(false)
    expect(out.english.claimText).toContain('National Unity')
    expect(out.verification).toEqual({ status: 'unchecked', problems: [] })
  })

  it('skips the check with verify: false (dedup only compares)', async () => {
    vi.mocked(llmService.generateContent).mockResolvedValueOnce({ text: WRONG } as never)
    const out = await normalizeForecastToEnglish({ claimText: ORIGINAL }, { verify: false })
    expect(llmService.generateContent).toHaveBeenCalledTimes(1)
    expect(out.verification).toBeUndefined()
  })

  it('alerts an admin only for a mismatch', () => {
    const forecast = { id: 'p1', slug: 's', claimText: 'c' }
    const base = { language: 'he', isEnglish: false, english: { claimText: 'c' }, original: { claimText: ORIGINAL } }
    const problems = [{ original: 'ישר', english: 'National Unity', why: 'x' }]
    for (const status of ['ok', 'fixed', 'unchecked'] as const) {
      reportTranslationVerification(forecast, { ...base, verification: { status, problems } })
    }
    reportTranslationVerification(forecast, base)
    expect(notifyTranslationMismatch).not.toHaveBeenCalled()
    reportTranslationVerification(forecast, { ...base, verification: { status: 'mismatch', problems } })
    expect(notifyTranslationMismatch).toHaveBeenCalledWith(forecast, 'he', problems, undefined)
  })
})

describe('normalizeTitleForDedup', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns an English title unchanged without an LLM call', async () => {
    const out = await normalizeTitleForDedup('At least one political party will withdraw')
    expect(llmService.generateContent).not.toHaveBeenCalled()
    expect(out).toBe('At least one political party will withdraw')
  })

  it('translates a non-English title so it can match English-canonical existing titles', async () => {
    vi.mocked(llmService.generateContent).mockResolvedValue({
      text: '{"language":"he","claimText":"At least one party will withdraw from the Knesset race"}',
    } as never)
    const out = await normalizeTitleForDedup(HEBREW_CLAIM)
    expect(out).toBe('At least one party will withdraw from the Knesset race')
  })

  it('falls back to the original title when translation fails (fail-open)', async () => {
    vi.mocked(llmService.generateContent).mockResolvedValue({ text: 'not json' } as never)
    const out = await normalizeTitleForDedup(HEBREW_CLAIM)
    expect(out).toBe(HEBREW_CLAIM)
  })
})

describe('detectScriptLanguage', () => {
  it('detects the dominant non-Latin script', () => {
    expect(detectScriptLanguage(HEBREW_CLAIM)).toBe('he')
    expect(detectScriptLanguage('Большинство проголосует за')).toBe('ru')
    expect(detectScriptLanguage('سوف يفوز الحزب')).toBe('ar')
    expect(detectScriptLanguage('Η κυβέρνηση θα πέσει')).toBe('el')
  })
  it('returns null for Latin / undetectable text', () => {
    expect(detectScriptLanguage('Bitcoin hits $100k by 2026')).toBeNull()
    expect(detectScriptLanguage('Café résumé 2026')).toBeNull()
  })
})

describe('localizeForecastForAuthor', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns null (no LLM) when the author typed in English', async () => {
    const out = await localizeForecastForAuthor({ claimText: 'X will happen' }, 'English input here')
    expect(out).toBeNull()
    expect(llmService.generateContent).not.toHaveBeenCalled()
  })

  it('translates the author-facing fields into the typed language', async () => {
    vi.mocked(llmService.generateContent).mockResolvedValue({ text: 'מתורגם' } as never)
    const out = await localizeForecastForAuthor(
      { claimText: 'At least one party withdraws', detailsText: 'context', resolutionRules: 'rules', options: [] },
      HEBREW_CLAIM,
    )
    expect(out).not.toBeNull()
    expect(out!.language).toBe('he')
    expect(out!.claimText).toBe('מתורגם')
  })

  it('keeps the original options if translation changes their count (MC integrity)', async () => {
    // One generateContent mock for all fields → options "a\nb" becomes a single line.
    vi.mocked(llmService.generateContent).mockResolvedValue({ text: 'אחד' } as never)
    const out = await localizeForecastForAuthor(
      { claimText: 'c', options: ['Yes', 'No', 'Maybe'] },
      HEBREW_CLAIM,
    )
    expect(out!.options).toEqual(['Yes', 'No', 'Maybe'])
  })

  it('fails open to null when translation throws', async () => {
    vi.mocked(llmService.generateContent).mockRejectedValue(new Error('LLM down') as never)
    const out = await localizeForecastForAuthor({ claimText: 'c' }, HEBREW_CLAIM)
    expect(out).toBeNull()
  })
})
