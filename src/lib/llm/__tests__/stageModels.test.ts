import { afterEach, describe, expect, it } from 'vitest'
import { chainModel, STAGES } from '../registry'
import { forStage, parseStageModels, stageModel, stageModelSource } from '../stageModels'

describe('forStage / stageModel read the model registry (daatan#2287)', () => {
  it('fills model, params and timeout from the stage entry', () => {
    expect(forStage('moderation')).toEqual({ stage: 'moderation', model: 'gemini-3.8-flash', temperature: 0 })
    expect(forStage('express_draft')).toEqual({ stage: 'express_draft', model: 'gemini-3.8-flash', temperature: 0.2, thinkingBudget: 512 })
    expect(forStage('search_query')).toEqual({ stage: 'search_query', model: 'gemini-3.5-flash-lite', temperature: 0, thinkingBudget: 0 })
    expect(forStage('research_verdict')).toEqual({
      stage: 'research_verdict',
      model: 'gemini-3.8-flash',
      temperature: 0,
      googleTimeoutMs: 75_000,
    })
  })

  it('neither a stage nor the chain default runs on Gemini 2.5, which Vertex stops serving on 2027-03-31 (daatan#1763)', () => {
    const stages = Object.keys(STAGES) as (keyof typeof STAGES)[]
    expect(stages.filter((s) => stageModel(s).startsWith('gemini-2.5'))).toEqual([])
    expect(chainModel('google')).not.toMatch(/^gemini-2\.5/)
    expect(stageModelSource('claim_compound')).toBe('registry')
  })
})

describe('LLM_STAGE_MODELS (#1800) still wins until the registry is verified', () => {
  afterEach(() => {
    delete process.env.LLM_STAGE_MODELS
  })

  it('moves one stage without touching the others', () => {
    process.env.LLM_STAGE_MODELS = 'moderation=gemini-2.5-flash-lite, research_verdict = gemini-x'
    expect(forStage('moderation')).toEqual({ stage: 'moderation', model: 'gemini-2.5-flash-lite', temperature: 0 })
    expect(forStage('claim_compound')).toEqual({
      stage: 'claim_compound',
      model: 'gemini-3.8-flash',
      temperature: 0,
      thinkingBudget: 1024,
      googleTimeoutMs: 10_000,
    })
    expect(stageModel('research_verdict')).toBe('gemini-x')
    expect(stageModelSource('moderation')).toBe('env')
  })

  it('ignores unknown stages and malformed pairs', () => {
    expect(parseStageModels('nope=x,moderation,=y,tags=gemini-x')).toEqual({ tags: 'gemini-x' })
  })
})
