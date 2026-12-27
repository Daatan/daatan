import type { ThinkingLevel } from '../../src/lib/llm/registry'
import type { LlmStage } from '../../src/lib/llm/stageModels'

/**
 * Where the `check-*` and `eval-*` scripts get their models and sampling parameters
 * (daatan#2543): the stage's registry entry, unless the caller names another on the command
 * line. A check on another model, or without the stage's thinking cap, says nothing about
 * production.
 */

/**
 * The polarity judge of the express checks. Not a stage, so the registry doesn't name it: it
 * stays fixed while the stage under test changes, or runs could not be compared.
 */
export const JUDGE_MODEL = 'gemini-2.5-flash'

/** What a caller changed for one model. Unset = the registry's. */
export interface Override {
  model?: string
  temperature?: number
  thinkingLevel?: ThinkingLevel
}

/** A model a script calls, and how a caller may override it. */
export interface Role {
  /** `''` gives `--model` / `--temperature`; `'judge-'` gives `--judge-model` / … */
  prefix: string
  /** An older env variable for the model. The flag wins over it. */
  env?: string
  /** false = this model takes no temperature of its own, so no flag for one. */
  temperature?: false
}

/**
 * `--[prefix]model=<id>` and `--[prefix]temperature=<n>` for each role, and the other
 * arguments. An unknown flag is an error: a typo must not quietly run the registry's model.
 */
export function modelFlags<R extends string>(
  roles: Record<R, Role>,
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): { overrides: Record<R, Override>; args: string[] } {
  const known: string[] = (Object.values(roles) as Role[]).flatMap((r) => [
    `${r.prefix}model`,
    `${r.prefix}thinking-level`,
    ...(r.temperature === false ? [] : [`${r.prefix}temperature`]),
  ])
  const flags = new Map<string, string>()
  const args: string[] = []
  for (const arg of argv) {
    if (!arg.startsWith('--')) {
      args.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    const name = arg.slice(2, eq)
    const value = arg.slice(eq + 1)
    if (eq < 0 || !value || !known.includes(name)) {
      throw new Error(`unknown or empty flag ${arg}; this script takes ${known.map((k) => `--${k}=…`).join(' ')}`)
    }
    flags.set(name, value)
  }
  const overrides = Object.fromEntries(
    (Object.entries(roles) as [R, Role][]).map(([role, r]) => {
      const model = flags.get(`${r.prefix}model`) ?? (r.env ? env[r.env] : undefined)
      const raw = flags.get(`${r.prefix}temperature`)
      const temperature = raw === undefined ? undefined : Number(raw)
      if (temperature !== undefined && !(temperature >= 0 && temperature <= 2)) {
        throw new Error(`--${r.prefix}temperature must be a number from 0 to 2, got ${raw}`)
      }
      const level = flags.get(`${r.prefix}thinking-level`)
      if (level !== undefined && !['LOW', 'MEDIUM', 'HIGH'].includes(level)) {
        throw new Error(`--${r.prefix}thinking-level must be LOW, MEDIUM or HIGH, got ${level}`)
      }
      return [role, { ...(level ? { thinkingLevel: level as ThinkingLevel } : {}), ...(model ? { model } : {}), ...(temperature !== undefined ? { temperature } : {}) }]
    }),
  ) as Record<R, Override>
  return { overrides, args }
}

/** The stage's registry entry, which these scripts can only run when it is a Google model. */
async function googleEntry(stage: LlmStage) {
  const { STAGES } = await import('../../src/lib/llm/registry')
  const entry = STAGES[stage]
  if (entry.primary && entry.primary.provider !== 'google') {
    throw new Error(`stage ${stage} runs on ${entry.primary.provider}; this script only calls Google models`)
  }
  return entry
}

/** For scripts that call Vertex themselves: the model and `generationConfig` to send. */
export async function stageGeneration(stage: LlmStage, override: Override = {}) {
  const { stageModel } = await import('../../src/lib/llm/stageModels')
  const { params } = await googleEntry(stage)
  const temperature = override.temperature ?? params.temperature
  const level = override.thinkingLevel ?? params.reasoningLevel
  return {
    model: override.model || stageModel(stage),
    config: {
      ...(temperature !== undefined ? { temperature } : {}),
      ...(params.maxTokens !== undefined ? { maxOutputTokens: params.maxTokens } : {}),
      ...(params.reasoningBudget !== undefined ? { thinkingConfig: { thinkingBudget: params.reasoningBudget } } : {}),
      ...(level !== undefined ? { thinkingConfig: { thinkingLevel: level } } : {}),
    },
  }
}
export type StageGeneration = Awaited<ReturnType<typeof stageGeneration>>

/**
 * For scripts that run the app's own code: puts the override into the loaded registry, so
 * every later call of the stage uses it, and prints what the stage will run with.
 */
export async function applyStage(stage: LlmStage, override: Override = {}): Promise<void> {
  const { stageModel } = await import('../../src/lib/llm/stageModels')
  const entry = await googleEntry(stage)
  // In memory only, for this process.
  const writable: { primary?: typeof entry.primary; params: typeof entry.params } = entry
  if (override.model) writable.primary = { provider: 'google', model: override.model }
  if (override.thinkingLevel) writable.params = { ...writable.params, reasoningLevel: override.thinkingLevel }
  if (override.temperature !== undefined) writable.params = { ...writable.params, temperature: override.temperature }
  console.log(`${stage}: ${stageModel(stage)} ${JSON.stringify(writable.params)}`)
}
