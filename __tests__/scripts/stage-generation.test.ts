/**
 * daatan#2543 — the `check-*` / `eval-*` scripts read the model they check from the registry.
 * No network: a fake Vertex answers through `fetch`.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyStage, modelFlags, stageGeneration } from '../../scripts/lib/stage-generation'
import { STAGES, type StageEntry } from '../../src/lib/llm/registry'

const stages: Record<keyof typeof STAGES, StageEntry> = STAGES
const original = { ...STAGES.temporal_classifier }

afterEach(() => {
  stages.temporal_classifier = { ...original }
  vi.restoreAllMocks()
})

describe('modelFlags', () => {
  const roles = { stage: { prefix: '', env: 'MODEL' }, judge: { prefix: 'judge-', temperature: false as const } }

  it('takes each role’s flags and leaves the other arguments', () => {
    const { overrides, args } = modelFlags(roles, ['cases.json', '--model=m1', '--temperature=0.4', '--judge-model=m2'], {})
    expect(overrides).toEqual({ stage: { model: 'm1', temperature: 0.4 }, judge: { model: 'm2' } })
    expect(args).toEqual(['cases.json'])
  })

  it('reads the env variable, which the flag beats', () => {
    expect(modelFlags(roles, [], { MODEL: 'from-env' }).overrides.stage).toEqual({ model: 'from-env' })
    expect(modelFlags(roles, ['--model=from-flag'], { MODEL: 'from-env' }).overrides.stage).toEqual({ model: 'from-flag' })
  })

  it.each(['--modle=x', '--model', '--model=', '--judge-temperature=0', '--temperature=hot'])('refuses %s', (arg) => {
    expect(() => modelFlags(roles, [arg], {})).toThrow()
  })
})

describe('stageGeneration', () => {
  it('is the registry entry', async () => {
    expect(await stageGeneration('temporal_classifier')).toEqual({
      model: original.primary?.model,
      config: { temperature: original.params.temperature, thinkingConfig: { thinkingBudget: original.params.reasoningBudget } },
    })
  })

  it('takes an override of the model and the temperature, and keeps the other params', async () => {
    const got = await stageGeneration('temporal_classifier', { model: 'other', temperature: 0.9 })
    expect(got).toEqual({ model: 'other', config: { temperature: 0.9, thinkingConfig: { thinkingBudget: original.params.reasoningBudget } } })
  })

  it('refuses a stage that no longer runs on Google', async () => {
    stages.temporal_classifier = { ...original, primary: { provider: 'openrouter', model: 'vendor/model' } }
    await expect(stageGeneration('temporal_classifier')).rejects.toThrow(/only calls Google models/)
    await expect(applyStage('temporal_classifier')).rejects.toThrow(/only calls Google models/)
  })
})

describe('applyStage', () => {
  it('changes what the app’s own request carries, and prints it', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { forStage } = await import('../../src/lib/llm/stageModels')
    await applyStage('temporal_classifier', { model: 'other', temperature: 0.7 })
    expect(forStage('temporal_classifier')).toMatchObject({ model: 'other', temperature: 0.7 })
    expect(log).toHaveBeenCalledWith(expect.stringContaining('temporal_classifier: other'))
  })
})

describe('check and eval scripts', () => {
  it('name no model and no temperature of their own', () => {
    const dir = path.resolve(process.cwd(), 'scripts')
    const offenders = readdirSync(dir)
      .filter((f) => /^(check|eval)-.*\.ts$/.test(f))
      .flatMap((f) =>
        readFileSync(path.join(dir, f), 'utf8')
          .split('\n')
          .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
          // The one candidate model that is nobody's stage (daatan#2290).
          .filter((line) => !line.startsWith('const SEARCH_MODEL'))
          .filter((line) => /['"`/]gemini-\d|temperature:\s*\d/.test(line))
          .map((line) => `${f}: ${line.trim()}`),
      )
    expect(offenders).toEqual([])
  })
})
