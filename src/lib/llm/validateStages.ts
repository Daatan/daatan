/**
 * Refuses a registry `primary` whose provider can't carry the stage's settings, so a
 * one-line swap either works as written or stops the app with the reason (daatan#2287).
 * Runs when the LLM service loads, at server startup and in the registry test.
 */
import { applyQuirks, RejectedParamError } from './quirks'
import { STAGES, type StageEntry } from './registry'
import type { LlmStage } from './stageModels'

/** Stages that call Vertex themselves with Google Search, outside the chain. */
const DIRECT_VERTEX_STAGES: readonly string[] = ['grounded_date', 'translation_grounded']

const NON_GOOGLE: readonly string[] = ['openrouter', 'ollama']

function problemsOf(stage: string, { primary, params, force }: StageEntry): string[] {
  if (!primary) return []
  const { provider, model } = primary
  const where = `stage ${stage} on ${provider}/${model}`
  const problems: string[] = []

  if (provider !== 'google') {
    if (!NON_GOOGLE.includes(provider)) problems.push(`${where}: no adapter for this provider`)
    if (DIRECT_VERTEX_STAGES.includes(stage)) {
      problems.push(`${where}: the stage calls Vertex directly with Google Search and can only run on google`)
    }
    if (params.googleSearch) problems.push(`${where}: only Google has the googleSearch tool; remove it from params`)
    if (provider === 'ollama' && params.reasoningBudget) {
      problems.push(`${where}: Ollama has no thinking budget; set reasoningBudget to 0 (off) or remove it (the model's default)`)
    }
  }

  if (params.reasoningLevel !== undefined) {
    if (provider !== 'google' || DIRECT_VERTEX_STAGES.includes(stage)) {
      problems.push(`${where}: only the chain's Google legs send reasoningLevel; use reasoningBudget`)
    }
    if (params.reasoningBudget !== undefined) problems.push(`${where}: set reasoningLevel or reasoningBudget, not both`)
  }

  // A quirk may drop a param on a fallback leg, never on the model the stage chose.
  try {
    if (applyQuirks(model, params, force) !== params) {
      problems.push(`${where}: a model quirk would drop or change one of its params; remove the param or list it in force`)
    }
  } catch (err) {
    if (!(err instanceof RejectedParamError)) throw err
    problems.push(`${where}: ${err.message}`)
  }
  return problems
}

export function stagePrimaryProblems(stages: Readonly<Partial<Record<LlmStage, StageEntry>>>): string[] {
  return Object.entries(stages).flatMap(([stage, entry]) => problemsOf(stage, entry))
}

export function assertStagePrimaries(stages: Readonly<Record<LlmStage, StageEntry>> = STAGES): void {
  const problems = stagePrimaryProblems(stages)
  if (problems.length) throw new Error(`model registry:\n${problems.join('\n')}`)
}
