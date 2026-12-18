import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../../services/moderation', () => ({ checkContent: vi.fn(async () => ({ isOffensive: false, reason: '' })) }))
vi.mock('../index', () => ({ llmService: { generateContent: vi.fn() } }))
vi.mock('../bedrock-prompts', async (importOriginal) => ({
  promptTemplate: (await importOriginal<typeof import('../bedrock-prompts')>()).promptTemplate,
  getPromptTemplate: vi.fn(async () => 'TEMPLATE'), fillPrompt: vi.fn(() => 'PROMPT') }))
vi.mock('../../services/translation', () => ({ localizeForecastForAuthor: vi.fn(async () => null), callGeminiTranslate: vi.fn() }))
vi.mock('../groundedDateLookup', () => ({ lookupGroundedEventDate: vi.fn(async () => ({ status: 'unavailable' })) }))
vi.mock('../rulesStrength', () => ({ checkRulesStrength: vi.fn() }))
vi.mock('../claimDefinedness', () => ({ checkClaimDefinedness: vi.fn(async () => null) }))

import { generateExpressPrediction } from '../expressPrediction'
import { llmService } from '../index'
import { callGeminiTranslate, localizeForecastForAuthor } from '../../services/translation'
import { checkRulesStrength } from '../rulesStrength'

// #1885: a `weaker` verdict is shown to the author, so a localized preview gets it in the
// author's language. The recorded verdict stays English.
const DRAFT = {
  claimText: 'Israel will impose a curfew on Gaza by March 1, 2027.',
  resolveByDatetime: '2027-03-01T23:59:59Z',
  detailsText: 'Context.',
  tags: ['World'],
  resolutionRules: "Resolved as 'Yes' if Israel announces a curfew on Gaza.",
  outcomeType: 'BINARY',
  options: [],
  probabilitySuggestion: null,
  probabilityReasoning: '',
  relevantArticleIndices: [],
  dateBasis: 'explicit_in_claim',
}
const WEAKER = {
  verdict: 'weaker' as const,
  kind: 'announcement' as const,
  yesTrigger: 'Israel announces a curfew',
  fixedRules: "Resolved as 'Yes' if a curfew on Gaza takes effect by March 1, 2027.",
}
const HE = { language: 'he', claimText: 'טענה', detailsText: 'הקשר', resolutionRules: 'כללים', options: [] }

describe('generateExpressPrediction — rules strength (#1885)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(llmService.generateContent).mockResolvedValue({ text: JSON.stringify(DRAFT) } as never)
  })

  it('translates a weaker verdict for a localized preview and records the English one', async () => {
    vi.mocked(checkRulesStrength).mockResolvedValue(WEAKER)
    vi.mocked(localizeForecastForAuthor).mockResolvedValueOnce(HE)
    vi.mocked(callGeminiTranslate).mockImplementation(async text => (text === WEAKER.yesTrigger ? ' הכרזה ' : ' כללים מחמירים '))

    const result = await generateExpressPrediction('ישראל תטיל עוצר על עזה', undefined, true)

    expect(callGeminiTranslate).toHaveBeenCalledWith(WEAKER.yesTrigger, 'he')
    expect(callGeminiTranslate).toHaveBeenCalledWith(WEAKER.fixedRules, 'he')
    expect(result.localized).toEqual({ ...HE, rulesStrength: { yesTrigger: 'הכרזה', fixedRules: 'כללים מחמירים' } })
    expect(result.rulesStrength).toEqual(WEAKER)
    expect(result.stageTimings).toHaveProperty('rulesStrengthTranslateMs')
  })

  it('does not translate an empty rewrite', async () => {
    vi.mocked(checkRulesStrength).mockResolvedValue({ ...WEAKER, fixedRules: '' })
    vi.mocked(localizeForecastForAuthor).mockResolvedValueOnce(HE)
    vi.mocked(callGeminiTranslate).mockResolvedValue('הכרזה')

    const result = await generateExpressPrediction('ישראל תטיל עוצר על עזה', undefined, true)

    expect(callGeminiTranslate).toHaveBeenCalledTimes(1)
    expect(result.localized?.rulesStrength).toEqual({ yesTrigger: 'הכרזה', fixedRules: '' })
  })

  it('keeps the preview and drops only the hint translation when it fails', async () => {
    vi.mocked(checkRulesStrength).mockResolvedValue(WEAKER)
    vi.mocked(localizeForecastForAuthor).mockResolvedValueOnce(HE)
    vi.mocked(callGeminiTranslate).mockRejectedValue(new Error('vertex down'))

    const result = await generateExpressPrediction('ישראל תטיל עוצר על עזה', undefined, true)

    expect(result.localized).toEqual({ ...HE, rulesStrength: null })
    expect(result.rulesStrength).toEqual(WEAKER)
  })

  it('translates nothing for an ok verdict or an English draft', async () => {
    vi.mocked(checkRulesStrength).mockResolvedValue({ verdict: 'ok', kind: 'none', yesTrigger: 'Israel imposes a curfew', fixedRules: '' })
    vi.mocked(localizeForecastForAuthor).mockResolvedValueOnce(HE)
    const localizedOk = await generateExpressPrediction('ישראל תטיל עוצר על עזה', undefined, true)
    expect(localizedOk.localized).toEqual(HE)

    vi.mocked(checkRulesStrength).mockResolvedValue(WEAKER)
    const english = await generateExpressPrediction('Israel will impose a curfew on Gaza', undefined, true)
    expect(english.localized).toBeNull()
    expect(english.rulesStrength).toEqual(WEAKER)

    expect(callGeminiTranslate).not.toHaveBeenCalled()
  })
})
