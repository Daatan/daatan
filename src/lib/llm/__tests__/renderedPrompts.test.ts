import { describe, it, expect, beforeEach, vi } from 'vitest'

// daatan#2602: nine prompts were inline literals until they moved into the PROMPTS registry.
// This file renders each one through its real call site on fixed inputs, every branch, and
// pins the exact text the model receives in __snapshots__/rendered-prompts/. The snapshots
// were written from `main` BEFORE the move; the move had to leave them byte-identical.
// The runtime reads PROMPTS, not prompts/*.txt, so only a render through the code proves it.
//
// Every user-controlled value carries literals a template engine could act on ({{…}},
// {claim}, $&, $1, a backtick): a value must land as written and never be re-scanned.
// A changed snapshot means the model is asked something else: bump that prompt's version
// in prompts/prompt_versions.lock.json and add a docs/PROMPTS.md row. Never update with -u
// to make a red run green.

vi.mock('@/lib/prisma', () => ({
  prisma: {
    prediction: { findUnique: vi.fn() },
    predictionTranslation: { findMany: vi.fn(), upsert: vi.fn() },
    predictionHeadlineRevision: { findMany: vi.fn() },
    commitment: { update: vi.fn() },
  },
}))
vi.mock('@/lib/llm', () => ({ llmService: { generateContent: vi.fn() } }))
vi.mock('@/lib/services/telegram', () => ({ notifyTranslationFailed: vi.fn(), notifyTranslationMismatch: vi.fn() }))
vi.mock('@/lib/llm/providers/vertex', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/llm/providers/vertex')>()),
  vertexEnv: vi.fn(() => null),
  vertexAccessToken: vi.fn(async () => 'test-token'),
}))

import { prisma } from '@/lib/prisma'
import { llmService } from '@/lib/llm'
import { vertexEnv } from '@/lib/llm/providers/vertex'
import { translationCheckSchema } from '@/lib/llm/schemas'
import type { LLMRequest } from '@/lib/llm/types'
import { generateHeadline } from '../headline'
import { buildSearchQuery } from '../searchQuery'
import { lookupGroundedEventDate } from '../groundedDateLookup'
import { makeExpressDraft } from '../expressPrediction'
import {
  callGeminiTranslate,
  translatePrediction,
  normalizeForecastToEnglish,
  checkTranslation,
  groundedTranslateToEnglish,
} from '@/lib/services/translation'
import { triggerAiProbabilityEstimate } from '@/lib/services/ai-estimate'

const HOSTILE = '{{target}} {{claim}} {{text}} {claim} $& $1 `tick`'
const NOW = new Date('2026-12-18T10:00:00Z')
const VERTEX = { projectId: 'p', location: 'global', clientEmail: 'e', privateKey: 'k' }

const generate = vi.mocked(llmService.generateContent)
const sent = (): LLMRequest[] => generate.mock.calls.map((c) => c[0] as LLMRequest)
const prompts = (): string[] => sent().map((r) => r.prompt)

/** Replies in order; the last one repeats. */
function replies(...texts: string[]) {
  const queue = [...texts]
  generate.mockImplementation((async () => ({ text: queue.length > 1 ? queue.shift() : queue[0] })) as never)
}

async function pin(name: string, text: string | undefined) {
  expect(typeof text, `${name}: nothing was sent`).toBe('string')
  await expect(text).toMatchFileSnapshot(`./__snapshots__/rendered-prompts/${name}.txt`)
}

/** Stubs fetch for the Vertex calls that bypass llmService; returns the prompts sent. */
function stubVertex(answer: string): string[] {
  const seen: string[] = []
  vi.mocked(vertexEnv).mockReturnValue(VERTEX as never)
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    seen.push(JSON.parse(init.body).contents[0].parts[0].text)
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: answer }] } }] }), { status: 200 })
  }))
  return seen
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.mocked(vertexEnv).mockReturnValue(null)
})

describe('headline (generateHeadline)', () => {
  it('first attempt', async () => {
    replies('Israel will hold early elections')
    await generateHeadline(`🤖 Israel will hold early elections ${HOSTILE} before October 2026`)
    expect(prompts()).toHaveLength(1)
    await pin('headline', prompts()[0])
  })

  it('polarity retry', async () => {
    replies(`Ben-Gvir will reserve Silman a spot ${HOSTILE}`, 'Ben-Gvir will not reserve Silman a spot')
    await generateHeadline(`Ben-Gvir will not reserve Silman a spot on his list ${HOSTILE}`)
    expect(prompts()).toHaveLength(2)
    await pin('headline-polarity-retry', prompts()[1])
  })

  it('shorten retry', async () => {
    replies(
      `The Bank of Israel will cut its main interest rate at its next scheduled meeting in January ${HOSTILE}`,
      'Bank of Israel will cut rates in January',
    )
    await generateHeadline(`The Bank of Israel will cut its interest rate at the January 2027 meeting ${HOSTILE}`)
    expect(prompts()).toHaveLength(2)
    await pin('headline-shorten-retry', prompts()[1])
  })

  it('year retry', async () => {
    replies(`Alice Huang will be convicted by 2027 ${HOSTILE}`, 'Alice Huang will be convicted this year')
    await generateHeadline(`Alice Huang will be convicted by December 31, 2026 ${HOSTILE}`)
    expect(prompts()).toHaveLength(2)
    await pin('headline-year-retry', prompts()[1])
  })
})

describe('translation (callGeminiTranslate)', () => {
  beforeEach(() => replies('TRANSLATED'))

  it('plain field, Hebrew', async () => {
    await callGeminiTranslate(`Ebola will spread to the USA by 2026 ${HOSTILE}`, 'he')
    await pin('translation-he-plain', prompts()[0])
  })

  it('context only, Russian', async () => {
    await callGeminiTranslate(`YES if confirmed by the CDC ${HOSTILE}`, 'ru', `Ebola will spread ${HOSTILE}`)
    await pin('translation-ru-context', prompts()[0])
  })

  it('translated claim only, Esperanto', async () => {
    await callGeminiTranslate(`Details ${HOSTILE}`, 'eo', undefined, `La Ebolo ${HOSTILE}`)
    await pin('translation-eo-claim-terms', prompts()[0])
  })

  it('every branch on: headline, context, translated claim, retry hint', async () => {
    await callGeminiTranslate(
      `Gantz will not withdraw ${HOSTILE}`,
      'he',
      `Benny Gantz will not withdraw from the race ${HOSTILE}`,
      `בני גנץ לא יפרוש ${HOSTILE}`,
      true,
      `Try again ${HOSTILE}`,
    )
    await pin('translation-he-all-branches', prompts()[0])
  })

  it('a language name that is not a locale (multilingualSearch passes "English")', async () => {
    await callGeminiTranslate(`נתניהו ${HOSTILE}`, 'English')
    await pin('translation-english-name', prompts()[0])
  })
})

describe('translation (translatePrediction, the headline retry hint)', () => {
  const PREDICTION = {
    claimText: `Benny Gantz will not withdraw from the race before the elections ${HOSTILE}`,
    detailsText: `Details ${HOSTILE}`,
    resolutionRules: `YES if he withdraws ${HOSTILE}`,
    headline: 'Benny Gantz will not withdraw from the race before the elections',
  }
  const LONG_HE = 'בני גנץ לא ייסוג מהמרוץ לבחירות לפני מועד הבחירות הקרובות לכנסת העשרים וחמש ולא יפרוש'
  const NO_NEGATION_HE = 'בני גנץ יפרוש מהמרוץ לפני הבחירות'
  const OK_HE = 'בני גנץ לא יפרוש מהמרוץ לפני הבחירות'

  function setup(...headlineReplies: string[]) {
    vi.mocked(prisma.prediction.findUnique).mockResolvedValue(PREDICTION as never)
    vi.mocked(prisma.predictionTranslation.findMany).mockResolvedValue([] as never)
    vi.mocked(prisma.predictionHeadlineRevision.findMany).mockResolvedValue([] as never)
    vi.mocked(prisma.predictionTranslation.upsert).mockResolvedValue({} as never)
    const queue = [...headlineReplies]
    generate.mockImplementation((async (req: LLMRequest) =>
      ({ text: req.prompt.includes('card headline') ? queue.shift() : `תורגם ${HOSTILE}` })) as never)
  }

  it('renders every field of a forecast, and the retry for a too-long headline', async () => {
    setup(LONG_HE, OK_HE)
    await translatePrediction('p1', 'he')
    const all = prompts()
    expect(all).toHaveLength(5)
    await pin('translate-prediction-1-claim', all[0])
    await pin('translate-prediction-2-details', all[1])
    await pin('translate-prediction-3-rules', all[2])
    await pin('translate-prediction-4-headline', all[3])
    await pin('translate-prediction-5-headline-retry-too-long', all[4])
  })

  it('the retry for a headline that drops the negation', async () => {
    setup(NO_NEGATION_HE, OK_HE)
    await translatePrediction('p1', 'ru')
    const retry = prompts().filter((p) => p.includes('card headline'))
    expect(retry).toHaveLength(2)
    await pin('translate-prediction-headline-retry-negation', retry[1])
  })
})

describe('translation to English (detect, check, grounded retry)', () => {
  const HE_CLAIM = `אייזנקוט יציע לנתניהו ממשלת אחדות עם מפלגת ישר ${HOSTILE}`
  const HE_DETAILS = `פרטים ${HOSTILE}`
  const HE_RULES = `כן אם יציע ${HOSTILE}`
  const EN = {
    claimText: `Eisenkot will offer Netanyahu a unity government with National Unity ${HOSTILE}`,
    detailsText: `Details ${HOSTILE}`,
    resolutionRules: `YES if he offers ${HOSTILE}`,
  }

  it('detect: claim only', async () => {
    replies('{"language":"he","claimText":"x"}')
    await normalizeForecastToEnglish({ claimText: HE_CLAIM }, { verify: false })
    await pin('translation-detect-claim-only', prompts()[0])
  })

  it('detect: all three fields', async () => {
    replies('{"language":"he","claimText":"x","detailsText":"y","resolutionRules":"z"}')
    await normalizeForecastToEnglish({ claimText: HE_CLAIM, detailsText: HE_DETAILS, resolutionRules: HE_RULES }, { verify: false })
    await pin('translation-detect-all-fields', prompts()[0])
  })

  it('check: one field', async () => {
    replies('{"mismatches":[]}')
    await checkTranslation({ claimText: HE_CLAIM }, { claimText: EN.claimText })
    expect(sent()[0].schema).toBe(translationCheckSchema)
    await pin('translation-check-one-field', prompts()[0])
  })

  it('check: three fields', async () => {
    replies('{"mismatches":[]}')
    await checkTranslation({ claimText: HE_CLAIM, detailsText: HE_DETAILS, resolutionRules: HE_RULES }, EN)
    expect(sent()[0].schema).toBe(translationCheckSchema)
    await pin('translation-check-three-fields', prompts()[0])
  })

  it('grounded retry: two problems, three fields', async () => {
    const seen = stubVertex('{"language":"he","claimText":"x"}')
    await groundedTranslateToEnglish(
      { claimText: HE_CLAIM, detailsText: HE_DETAILS, resolutionRules: HE_RULES },
      [
        { original: `ישר ${HOSTILE}`, english: `National Unity ${HOSTILE}`, why: `a different party ${HOSTILE}` },
        { original: 'עד 2026', english: 'by 2027', why: 'a changed year' },
      ],
      EN,
    )
    expect(seen).toHaveLength(1)
    await pin('translation-grounded-retry-two-problems', seen[0])
  })

  it('grounded retry: one problem, claim only', async () => {
    const seen = stubVertex('{"language":"he","claimText":"x"}')
    await groundedTranslateToEnglish(
      { claimText: HE_CLAIM },
      [{ original: 'ישר', english: 'National Unity', why: 'a different party' }],
      { claimText: EN.claimText },
    )
    await pin('translation-grounded-retry-one-problem', seen[0])
  })
})

describe('grounded date lookup (lookupGroundedEventDate)', () => {
  it('renders the lookup prompt', async () => {
    const seen = stubVertex('{"event":"x","date":null,"source_url":""}')
    await lookupGroundedEventDate(`Will Likud win the next Knesset election? ${HOSTILE}`, `Likud will win the most seats ${HOSTILE}`, NOW)
    expect(seen).toHaveLength(1)
    await pin('grounded-date-lookup', seen[0])
  })
})

describe('search query (buildSearchQuery)', () => {
  it('renders the extraction prompt', async () => {
    replies('fed rate cut')
    await buildSearchQuery(`🤖 The Fed will cut rates in March ${HOSTILE} | analysis`)
    await pin('search-query', prompts()[0])
  })
})

describe('AI estimate (triggerAiProbabilityEstimate)', () => {
  it('renders the estimate prompt', async () => {
    replies('42')
    vi.mocked(prisma.commitment.update).mockResolvedValue({} as never)
    await triggerAiProbabilityEstimate('c1', `Bitcoin will top $200k in 2027 ${HOSTILE}`)
    await pin('ai-estimate', prompts()[0])
  })
})

describe('express search block (makeExpressDraft)', () => {
  it('goes in front of the articles on the searching leg only', async () => {
    const requests: LLMRequest[] = []
    const service = {
      generateContent: vi.fn(async (req: LLMRequest) => {
        requests.push(req)
        return { text: '{"claimText":"x","tags":[]}' }
      }),
    }
    const { draft } = makeExpressDraft(`input ${HOSTILE}`, 'BEGIN\n{{articlesText}}\nEND', NOW, service as never)
    await draft(`ARTICLES ${HOSTILE}`).catch(() => undefined)
    expect(requests).toHaveLength(1)
    await pin('express-draft-plain-leg', requests[0].prompt)
    await pin('express-draft-search-leg', requests[0].searchPrompt)
  })
})
