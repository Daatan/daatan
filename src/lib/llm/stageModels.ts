import { chainModel, STAGES, type ModelParam, type ThinkingLevel } from './registry'
import type { PrimaryLeg } from './types'

/**
 * Every call site of the shared `llmService` chain, by stage (#1800). Before this, all of
 * them ran on the chain's one `GEMINI_MODEL` constant, so no stage could move alone.
 */
export const LLM_STAGES = [
  'express_draft',
  'express_topic',
  'guess_chances',
  'moderation',
  'tags',
  'prediction_extract',
  'translation',
  'translation_detect',
  'translation_check',
  'translation_grounded',
  'search_query',
  'context_summary',
  'ai_estimate',
  'temporal_classifier',
  'relation_typer',
  'backfill_rules',
  'research_queries',
  'research_verdict',
  'outcome_time',
  'grounded_date',
  'grounded_date_release',
  'headline',
  'rules_direction',
  'rules_strength',
  'claim_definedness',
  'claim_compound',
  'retro_event_judge',
  'retro_event_check',
  'retro_event_truth',
  'topic_suggest',
] as const

export type LlmStage = (typeof LLM_STAGES)[number]

/** The stage's primary model: its registry `primary`, else the chain's Google model. */
export function stageModel(stage: LlmStage): string {
  return STAGES[stage].primary?.model ?? chainModel('google')
}

export interface StageRequest {
  stage: LlmStage
  model?: string
  primary?: PrimaryLeg
  temperature?: number
  thinkingBudget?: number
  thinkingLevel?: ThinkingLevel
  maxTokens?: number
  googleSearch?: boolean
  googleTimeoutMs?: number
  forceParams?: ModelParam[]
}

/**
 * Spread into an `llmService.generateContent` request: tags the stage and applies its
 * registry entry (model, params, timeout). Call sites pass only the prompt, schema and
 * runtime arguments — the params live in `registry.ts` (daatan#2287).
 */
export function forStage(stage: LlmStage): StageRequest {
  const entry = STAGES[stage]
  // A Google primary is a model override on the chain's Google legs. Another provider's is
  // a leg of its own, and must not set `model`: the Google legs behind it would be asked
  // for that provider's model id.
  const own = entry.primary
  const model = own?.provider === 'google' ? own.model : undefined
  const primary: PrimaryLeg | undefined =
    own && own.provider !== 'google'
      ? { provider: own.provider, model: own.model, ...(entry.timeoutMs !== undefined ? { timeoutMs: entry.timeoutMs } : {}) }
      : undefined
  const { temperature, reasoningBudget, reasoningLevel, maxTokens, googleSearch } = entry.params
  return {
    stage,
    ...(model ? { model } : {}),
    ...(primary ? { primary } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(reasoningBudget !== undefined ? { thinkingBudget: reasoningBudget } : {}),
    ...(reasoningLevel !== undefined ? { thinkingLevel: reasoningLevel } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(googleSearch ? { googleSearch } : {}),
    ...(entry.timeoutMs !== undefined ? { googleTimeoutMs: entry.timeoutMs } : {}),
    ...(entry.force?.length ? { forceParams: entry.force } : {}),
  }
}
