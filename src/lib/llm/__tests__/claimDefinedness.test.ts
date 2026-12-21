import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../index', () => ({ llmService: { generateContent: vi.fn() } }))

import { authorLanguageName, checkClaimDefinedness, compoundShown, definednessBlocks, DEFINEDNESS_BLOCKS_PUBLISH, MIN_PART_CHANCE } from '../claimDefinedness'
import { llmService } from '../index'

const CLAIM = 'Likud will win the next Knesset election.'
const RULES = 'Resolves YES if Likud wins the most seats in the official final results.'
const OPTIONS = ['Likud will win the most seats in the next Knesset election.', 'Likud will lead the next government.']

const reply = (o: Record<string, unknown>) => ({
  text: JSON.stringify({ splitOutcome: '', splitChance: 0, readerShare: 0, fault: 'none', term: '', question: '', options: [], ...o }),
}) as never
const compoundReply = (o: Record<string, unknown>) => ({
  text: JSON.stringify({ partOutcome: '', partChance: 0, compound: false, question: '', options: [], ...o }),
}) as never
const PARTS = ['Likud will win the most seats in the next Knesset election.', 'Netanyahu will be appointed Prime Minister after the next Knesset election.']
const BOTH = 'Netanyahu will win the next election and be appointed Prime Minister.'
const compound = {
  compound: true, partOutcome: 'Likud wins; Netanyahu is not appointed.', partChance: 30, parts: ['Netanyahu will win the next election', 'be appointed  prime minister'],
  question: 'Which one do you want to forecast?', options: PARTS,
}

/** Answers each of the two calls by its stage: the blocking judge and the compound question (#2472). */
function answer(definedness: Record<string, unknown> | Error = {}, parts: Record<string, unknown> | Error = {}) {
  vi.mocked(llmService.generateContent).mockImplementation(async (req: { stage?: string }) => {
    const o = req.stage === 'claim_compound' ? parts : definedness
    if (o instanceof Error) throw o
    return req.stage === 'claim_compound' ? compoundReply(o) : reply(o)
  })
}
const callFor = (stage: string) => vi.mocked(llmService.generateContent).mock.calls.map((c) => c[0]).find((r) => r.stage === stage)

const twoReadings = { fault: 'two_readings', splitOutcome: 'Likud gets the most seats; Bennett forms the government.', splitChance: 60, readerShare: 55, term: 'win', question: 'Most seats, or forming the government?', options: OPTIONS }

describe('checkClaimDefinedness (#2166)', () => {
  beforeEach(() => vi.resetAllMocks())

  it('passes a well-defined claim', async () => {
    answer()
    const out = await checkClaimDefinedness(CLAIM, RULES)
    expect(out.verdict).toBe('ok')
    expect(callFor('claim_definedness')).toMatchObject({ temperature: 0 })
    expect(callFor('claim_compound')).toMatchObject({ temperature: 0 })
  })

  it('tells the judge what day it is, so rules that count from today are not read as a conflict (#2589)', async () => {
    answer()
    await checkClaimDefinedness(CLAIM, RULES)
    expect(callFor('claim_definedness')?.prompt).toContain(`about today (${new Date().toISOString().slice(0, 10)})`)
  })

  it('calls a common second reading with a real split unclear, with the question and options', async () => {
    answer(twoReadings)
    const out = await checkClaimDefinedness(CLAIM, RULES, 'הליכוד ינצח בבחירות')
    expect(out).toMatchObject({ verdict: 'unclear', fault: 'two_readings', term: 'win', options: OPTIONS, enforced: DEFINEDNESS_BLOCKS_PUBLISH })
    expect(callFor('claim_definedness')?.prompt).toContain('Write question and options in Hebrew.')
    expect(callFor('claim_compound')?.prompt).toContain('Write question and options in Hebrew,')
  })

  it('lets a split that is unlikely or a reading that is rare through', async () => {
    answer({ ...twoReadings, splitChance: 10 })
    expect((await checkClaimDefinedness(CLAIM, RULES)).verdict).toBe('ok')
    answer({ ...twoReadings, readerShare: 20 })
    expect((await checkClaimDefinedness(CLAIM, RULES)).verdict).toBe('ok')
  })

  it('calls a literal rules conflict that can change the result unclear, and an interpretive one ok', () => {
    const conflict = { fault: 'rules_conflict', splitChance: 30, readerShare: 100, options: OPTIONS }
    expect(definednessBlocks(conflict)).toBe(true)
    expect(definednessBlocks({ ...conflict, readerShare: 80 })).toBe(false)
  })

  it('lets a literal conflict on an unlikely outcome through (two spellings of one venue)', () => {
    expect(definednessBlocks({ fault: 'rules_conflict', splitChance: 20, readerShare: 100, options: OPTIONS })).toBe(false)
  })

  it('never blocks without two options to pick from', () => {
    expect(definednessBlocks({ ...twoReadings, options: [OPTIONS[0]] })).toBe(false)
  })

  it('fails open when the call fails', async () => {
    answer(new Error('timeout'), new Error('timeout'))
    expect(await checkClaimDefinedness(CLAIM, RULES)).toMatchObject({ verdict: 'error', enforced: false })
  })

  describe('a claim that can come true only in part (#2472)', () => {
    it('offers one-condition versions and never blocks', async () => {
      answer({}, compound)
      expect(await checkClaimDefinedness(BOTH, RULES)).toMatchObject({
        verdict: 'unclear', enforced: false, fault: 'compound', question: compound.question, options: PARTS, splitChance: 30,
      })
    })

    it('stays quiet when the parts are one event said twice', async () => {
      answer({}, { ...compound, partChance: MIN_PART_CHANCE - 1 })
      expect((await checkClaimDefinedness(BOTH, RULES)).verdict).toBe('ok')
    })

    it('stays quiet when the parts are not in the claim, so the options would change the forecast', async () => {
      answer({}, { ...compound, parts: ['Google will publish its rates', 'OpenAI will publish its rates'] })
      expect((await checkClaimDefinedness('At least two AI developers will publish their rates.', RULES)).verdict).toBe('ok')
    })

    it('lets a blocking fault win over it', async () => {
      answer(twoReadings, compound)
      expect(await checkClaimDefinedness(BOTH, RULES)).toMatchObject({ fault: 'two_readings', enforced: DEFINEDNESS_BLOCKS_PUBLISH })
    })

    it('still offers it when the blocking judge fails, and the judge still runs when it fails', async () => {
      answer(new Error('timeout'), compound)
      expect(await checkClaimDefinedness(BOTH, RULES)).toMatchObject({ fault: 'compound', enforced: false })
      answer(twoReadings, new Error('timeout'))
      expect(await checkClaimDefinedness(BOTH, RULES)).toMatchObject({ fault: 'two_readings' })
    })

    it('needs the compound flag, two options and two parts quoted from the claim', () => {
      const v = { compound: true, partChance: MIN_PART_CHANCE, options: PARTS, parts: compound.parts }
      expect(compoundShown(v, BOTH)).toBe(true)
      expect(compoundShown({ ...v, options: [PARTS[0]] }, BOTH)).toBe(false)
      expect(compoundShown({ ...v, compound: false }, BOTH)).toBe(false)
      expect(compoundShown({ ...v, parts: [compound.parts[0], ''] }, BOTH)).toBe(false)
      expect(compoundShown({ ...v, parts: [compound.parts[0]] }, BOTH)).toBe(false)
    })
  })

  it('skips the call when there are no rules', async () => {
    expect((await checkClaimDefinedness(CLAIM, '  ')).verdict).toBe('error')
    expect(llmService.generateContent).not.toHaveBeenCalled()
  })
})

describe('authorLanguageName', () => {
  it('names the script the author typed in, English for Latin', () => {
    expect(authorLanguageName('הליכוד ינצח בבחירות')).toBe('Hebrew')
    expect(authorLanguageName('Партия победит')).toBe('Russian')
    expect(authorLanguageName('Likud will win')).toBe('English')
  })
})
