import { getPromptTemplate, fillPrompt } from './bedrock-prompts'
import { llmService } from './index'
import { rulesStrengthSchema } from './schemas'
import { forStage } from './stageModels'
import { keepStartDate } from './startDate'
import { createLogger } from '@/lib/logger'

const log = createLogger('rules-strength')

export const RULES_WEAKENING_KINDS = ['announcement', 'intent', 'partial', 'scope', 'or_weak', 'other'] as const
export type RulesWeakeningKind = (typeof RULES_WEAKENING_KINDS)[number]

export type RulesStrengthOutcome = {
  /** `error` = the check itself failed (fail-open); `weaker` = rules resolve YES on an easier event than the claim. */
  verdict: 'ok' | 'weaker' | 'error'
  kind: RulesWeakeningKind | 'none'
  /** The weakest event the rules accept for YES, as the judge read it. */
  yesTrigger: string
  /** The judge's rewrite. Offered to the author as a one-click swap (#1885); never applied by itself. */
  fixedRules: string
}

const FAILED: RulesStrengthOutcome = { verdict: 'error', kind: 'none', yesTrigger: '', fixedRules: '' }

/**
 * #1803: do the resolution rules resolve YES on an event weaker than the claim
 * ("announces or implements" under a claim that says "requires")? Prompt rule 9a alone
 * moved this 29 -> 20 per 100 prod claims (not significant), so a separate judge reads
 * the finished claim/rules pair.
 *
 * Advisory and never throws: a failed call returns `verdict: 'error'`. The caller records
 * the outcome. Since #1885 (Mark, 2026-11-29) a `weaker` verdict is shown to the author,
 * who may swap in `fixedRules`. It never blocks and never rewrites on its own: in the
 * 10 prod flags read by hand, about half were real weakenings.
 */
export async function checkRulesStrength(claimText: string, resolutionRules: string): Promise<RulesStrengthOutcome> {
  if (!resolutionRules.trim()) return FAILED
  try {
    const template = await getPromptTemplate('rules-strength')
    const result = await llmService.generateContent({
      ...forStage('rules_strength'),
      prompt: fillPrompt(template, { claimText, resolutionRules }),
      schema: rulesStrengthSchema,
    })
    const parsed = JSON.parse(result.text) as { yesTrigger?: string; weaker?: boolean; kind?: string; fixedRules?: string }
    const weaker = parsed.weaker === true
    const kind = RULES_WEAKENING_KINDS.find((k) => k === parsed.kind) ?? (weaker ? 'other' : 'none')
    if (weaker) log.info({ claimText, kind, yesTrigger: parsed.yesTrigger }, 'resolution rules accept a weaker event than the claim')
    return {
      verdict: weaker ? 'weaker' : 'ok',
      kind: weaker ? kind : 'none',
      yesTrigger: (parsed.yesTrigger ?? '').trim(),
      fixedRules: weaker ? keepStartDate(resolutionRules, (parsed.fixedRules ?? '').trim()) : '',
    }
  } catch (err) {
    log.warn({ err }, 'rules-strength check failed')
    return FAILED
  }
}
