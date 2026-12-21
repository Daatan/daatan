import { getPromptTemplate, fillPrompt } from './bedrock-prompts'
import { llmService } from './index'
import { claimCompoundSchema, claimDefinednessSchema } from './schemas'
import { forStage } from './stageModels'
import { createLogger } from '@/lib/logger'
import { detectScriptLanguage } from '@/lib/services/translation'

const log = createLogger('claim-definedness')

export const DEFINEDNESS_FAULTS = ['two_readings', 'rules_conflict'] as const
/** `compound` comes from its own question (claim-compound, #2472) and never blocks. */
export type DefinednessFault = (typeof DEFINEDNESS_FAULTS)[number] | 'compound'

export type ClaimDefinednessOutcome = {
  /** `error` = the check itself failed (fail-open); `unclear` = the author is asked to resolve it. */
  verdict: 'ok' | 'unclear' | 'error'
  /** Whether `unclear` blocks publishing (DEFINEDNESS_BLOCKS_PUBLISH at the time of the check; never for `compound`). */
  enforced: boolean
  fault: DefinednessFault | 'none'
  /** The deciding word or phrase, as the judge quoted it. */
  term: string
  /** Shown to the author, in their language. */
  question: string
  /** Corrected claims to pick from, in the author's language. Picking one re-drafts from it. */
  options: string[]
  /** An ordinary outcome the readings settle differently, the conflict, or (compound) an outcome where one part happens and another does not. Recorded, not shown. */
  splitOutcome: string
  splitChance: number
  readerShare: number
}

const AUTHOR_LANGUAGE_NAMES: Record<string, string> = { he: 'Hebrew', ru: 'Russian', ar: 'Arabic', fa: 'Persian', el: 'Greek' }

/** The language the author typed in, by name, for the question and options (English for Latin script). */
export function authorLanguageName(userInput: string): string {
  const code = detectScriptLanguage(userInput)
  return (code && AUTHOR_LANGUAGE_NAMES[code]) || 'English'
}

const FAILED: ClaimDefinednessOutcome = {
  verdict: 'error', enforced: false, fault: 'none', term: '', question: '', options: [], splitOutcome: '', splitChance: 0, readerShare: 0,
}

/**
 * Asked for any ambiguity, the judge flags about half of real forecasts, so its two
 * self-reported numbers gate the verdict. A two-readings fault needs a split outcome with a
 * real chance and a common second reading; a rules conflict must be literal (the rules name a
 * different number, party or event than the claim) and change the result on an outcome with
 * some chance: without that, two spellings of one venue ("Cinematheque"/"Sinematec", at 20)
 * and timing quibbles came out unclear. Measured on prod forecasts in daatan#2166
 * (scripts/check-claim-definedness.ts): 4/72 (5.6%) of a holdout of real forecasts come out
 * unclear, about 3 of them genuinely (the conflict-chance gate was set after that holdout was read).
 */
export const MIN_SPLIT_CHANCE = 50
export const MIN_READER_SHARE = 50
export const MIN_CONFLICT_SHARE = 100
export const MIN_CONFLICT_CHANCE = 30
/**
 * daatan#2472: a compound claim is shown its one-condition versions only when the outcome in which
 * one part happens and another does not has a real chance. Near 0 means the parts are one event
 * said twice ("defeats Gukesh and becomes champion"), which needs no rewrite.
 */
export const MIN_PART_CHANCE = 20

/**
 * Whether an unclear verdict blocks publishing (true) or only shows the author the question
 * and the corrected claims (false). On since 2026-11-16 (Mark accepted the gate, #2166): the
 * author must pick a reading or use their one re-check before publishing.
 */
export const DEFINEDNESS_BLOCKS_PUBLISH = true

export function definednessBlocks(v: { fault: string; splitChance: number; readerShare: number; options: string[] }): boolean {
  if (v.options.length < 2) return false
  if (v.fault === 'two_readings') return v.splitChance >= MIN_SPLIT_CHANCE && v.readerShare >= MIN_READER_SHARE
  if (v.fault === 'rules_conflict') return v.readerShare >= MIN_CONFLICT_SHARE && v.splitChance >= MIN_CONFLICT_CHANCE
  return false
}

/** daatan#2472: share of a part's words that must appear in the claim for it to count as quoted. */
export const MIN_PART_COVERAGE = 0.9

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

/**
 * Whether a compound verdict is shown to the author (#2472). It never blocks publishing.
 * At least two parts must be taken from the claim (MIN_PART_COVERAGE of their words; the model
 * adds the subject or the date back). A split of "at least two developers" into named companies
 * fails it, and those options would change the forecast.
 */
export function compoundShown(
  v: { compound: boolean; partChance: number; options: string[]; parts: string[] },
  claimText: string,
): boolean {
  const claim = new Set(words(claimText))
  const taken = v.parts.filter((p) => {
    const w = words(p)
    return w.length > 0 && w.filter((x) => claim.has(x)).length / w.length >= MIN_PART_COVERAGE
  })
  return v.compound && v.options.length >= 2 && taken.length >= 2 && v.partChance >= MIN_PART_CHANCE
}

type JudgeInput = { claimText: string; resolutionRules: string; language: string; currentDate: string }

async function judgeDefinedness(input: JudgeInput): Promise<ClaimDefinednessOutcome> {
  try {
    const template = await getPromptTemplate('claim-definedness')
    const result = await llmService.generateContent({
      ...forStage('claim_definedness'),
      prompt: fillPrompt(template, input),
      schema: claimDefinednessSchema,
    })
    const parsed = JSON.parse(result.text) as Partial<Omit<ClaimDefinednessOutcome, 'verdict'>>
    const fault: ClaimDefinednessOutcome['fault'] = DEFINEDNESS_FAULTS.find((f) => f === parsed.fault) ?? 'none'
    const v = {
      fault,
      term: (parsed.term ?? '').trim(),
      question: (parsed.question ?? '').trim(),
      options: cleanOptions(parsed.options),
      splitOutcome: (parsed.splitOutcome ?? '').trim(),
      splitChance: Number(parsed.splitChance) || 0,
      readerShare: Number(parsed.readerShare) || 0,
    }
    const blocks = definednessBlocks(v)
    if (blocks) log.info({ claimText: input.claimText, fault, term: v.term, enforced: DEFINEDNESS_BLOCKS_PUBLISH }, 'claim is not well-defined')
    return { verdict: blocks ? 'unclear' : 'ok', enforced: blocks && DEFINEDNESS_BLOCKS_PUBLISH, ...v }
  } catch (err) {
    log.warn({ err }, 'claim-definedness check failed')
    return FAILED
  }
}

/** daatan#2472: can the claim come true only in part? Its own call, so it cannot change the blocking judge. Null = not shown (or failed). */
async function judgeCompound(input: JudgeInput): Promise<ClaimDefinednessOutcome | null> {
  try {
    const template = await getPromptTemplate('claim-compound')
    const result = await llmService.generateContent({
      ...forStage('claim_compound'),
      prompt: fillPrompt(template, input),
      schema: claimCompoundSchema,
    })
    const parsed = JSON.parse(result.text) as { partOutcome?: string; partChance?: number; compound?: boolean; parts?: string[]; question?: string; options?: string[] }
    const v = { compound: parsed.compound === true, partChance: Number(parsed.partChance) || 0, options: cleanOptions(parsed.options), parts: parsed.parts ?? [] }
    if (!compoundShown(v, input.claimText)) return null
    log.info({ claimText: input.claimText, partChance: v.partChance }, 'claim can come true only in part')
    return {
      verdict: 'unclear', enforced: false, fault: 'compound', term: '', question: (parsed.question ?? '').trim(), options: v.options,
      splitOutcome: (parsed.partOutcome ?? '').trim(), splitChance: v.partChance, readerShare: 0,
    }
  } catch (err) {
    log.warn({ err }, 'claim-compound check failed')
    return null
  }
}

function cleanOptions(options: string[] | undefined): string[] {
  return (options ?? []).map((o) => o.trim()).filter(Boolean).slice(0, 3)
}

/**
 * daatan#2166: is the drafted forecast well-defined? A deciding term in the claim with two
 * common readings ("win" an election where the largest party may not form the government),
 * or rules that contradict the claim, put a question to the author with corrected claims to
 * pick from (and block publishing when DEFINEDNESS_BLOCKS_PUBLISH). A claim that can come true only
 * in part (#2472, Mark 2026-12-21) gets one-condition versions to pick from and never blocks; a
 * blocking fault wins over it. Fails open: a failed call returns `verdict: 'error'` and never blocks.
 */
export async function checkClaimDefinedness(
  claimText: string,
  resolutionRules: string,
  /** What the author typed; only its script is read, to answer in the author's language. */
  authorText = '',
): Promise<ClaimDefinednessOutcome> {
  if (!claimText.trim() || !resolutionRules.trim()) return FAILED
  let input: JudgeInput
  try {
    input = { claimText, resolutionRules, language: authorLanguageName(authorText), currentDate: new Date().toISOString().slice(0, 10) }
  } catch (err) {
    log.warn({ err }, 'claim-definedness check failed')
    return FAILED
  }
  const [definedness, compound] = await Promise.all([judgeDefinedness(input), judgeCompound(input)])
  if (definedness.verdict === 'unclear') return definedness
  return compound ?? definedness
}
