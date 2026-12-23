import type { LlmStage } from '../../src/lib/llm/stageModels'

/**
 * The model and sampling parameters a stage runs with in the app, for scripts that call Vertex
 * directly: a check on another model, or without the stage's thinking cap, says nothing about
 * production. `model` overrides the registry's model and keeps its parameters.
 */
export async function stageGeneration(stage: LlmStage, model?: string) {
  const { forStage, stageModel } = await import('../../src/lib/llm/stageModels')
  const { temperature, thinkingBudget } = forStage(stage)
  return {
    model: model || stageModel(stage),
    config: {
      ...(temperature !== undefined ? { temperature } : {}),
      ...(thinkingBudget !== undefined ? { thinkingConfig: { thinkingBudget } } : {}),
    },
  }
}
export type StageGeneration = Awaited<ReturnType<typeof stageGeneration>>
