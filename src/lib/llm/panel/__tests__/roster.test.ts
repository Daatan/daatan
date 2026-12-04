import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { GROUNDED_PANEL_MEMBERS, PANEL_MEMBERS, isControlModel, isRosterMember, panelMemberLabel, panelSeriesLabel } from '../roster'

/** `{ region = ..., model = "..." }` entries of `local.panel_bedrock_models`. */
function grantedBedrockModels(): Set<string> {
  const tf = readFileSync(path.resolve(__dirname, '../../../../../terraform/bedrock_invoke.tf'), 'utf-8')
  const granted = new Set<string>()
  for (const [, region, model] of tf.matchAll(/\{\s*region\s*=\s*("[^"]+"|var\.aws_region)\s*,\s*model\s*=\s*"([^"]+)"\s*\}/g)) {
    granted.add(`${region === 'var.aws_region' ? 'default' : region.slice(1, -1)}|${model}`)
  }
  return granted
}

describe('roster', () => {
  // An ungranted member fails AccessDenied on every call and abstains forever, quietly.
  // No member runs on Bedrock since daatan#2458; this guards a member moving back.
  it('every Bedrock member is granted in terraform, in the region it is called in', () => {
    const granted = grantedBedrockModels()
    const bedrock = [...PANEL_MEMBERS, ...GROUNDED_PANEL_MEMBERS].filter((m) => m.route === 'bedrock')

    for (const m of bedrock) expect(granted).toContain(`${m.region ?? 'default'}|${m.model}`)
  })

  // Vertex MaaS ids are `publisher/model-maas`; a Gemini id on this route, or a MaaS id
  // on `vertex`, would 404 on every call.
  it('every vertex-maas member has a MaaS id, and no vertex member does', () => {
    const all = [...PANEL_MEMBERS, ...GROUNDED_PANEL_MEMBERS]
    for (const m of all.filter((x) => x.route === 'vertex-maas')) expect(m.model).toMatch(/^[a-z0-9-]+\/[a-z0-9.-]+-maas$/)
    for (const m of all.filter((x) => x.route === 'vertex')) expect(m.model).not.toMatch(/-maas$/)
  })

  // A twin's colour is the deeper shade at its own index; that reads as "same member"
  // only while the twin and its sibling sit at the same index.
  it('every grounded twin sits at its sibling\'s index, so it keeps its hue family', () => {
    GROUNDED_PANEL_MEMBERS.forEach((g, i) => {
      expect(PANEL_MEMBERS[i]?.model).toBe(g.model)
      expect(PANEL_MEMBERS[i]?.route).toBe(g.route)
    })
  })

  it('has exactly one control, and it is ungrounded', () => {
    const controls = PANEL_MEMBERS.filter((m) => m.control)
    expect(controls).toHaveLength(1)
    expect(controls[0].mode).toBe('ungrounded')
    expect(GROUNDED_PANEL_MEMBERS.some((m) => m.control)).toBe(false)
  })

  // The leaderboard keeps a current member's plain label and suffixes only retired rows
  // (daatan#2285), which tells rows apart only while no two current members share one.
  it('gives every current member a label of its own within its mode', () => {
    for (const roster of [PANEL_MEMBERS, GROUNDED_PANEL_MEMBERS]) {
      const labels = roster.map((m) => panelSeriesLabel(m.model, m.mode))
      expect(new Set(labels).size).toBe(labels.length)
    }
  })

  it('isRosterMember matches (model, mode), not the model alone', () => {
    expect(isRosterMember('google/gemini-3.5-flash-lite', 'ungrounded')).toBe(true)
    expect(isRosterMember('google/gemini-3.5-flash-lite', 'grounded-indexer')).toBe(true)
    expect(isRosterMember('deepseek-ai/deepseek-v4.1-flash-maas', 'grounded-indexer')).toBe(true)
    expect(isRosterMember('zai-org/glm-5.2-maas', 'grounded-indexer')).toBe(false)
    expect(isRosterMember('mistral.mistral-large-3-675b-instruct', 'ungrounded')).toBe(false)
    expect(isRosterMember('google/gemini-2.5-flash', 'ungrounded')).toBe(false)
  })

  it('the current control and its retired predecessors are all controls; Gemini is not', () => {
    expect(isControlModel('google/gemma-4-26b-a4b-it-maas')).toBe(true)
    expect(isControlModel('google.gemma-3-4b-it')).toBe(true)
    expect(isControlModel('google/gemma-3-4b-it')).toBe(true)
    expect(isControlModel('google/gemini-3.5-flash-lite')).toBe(false)
    expect(isControlModel('deepseek.v3.2')).toBe(false)
    expect(isControlModel('zai-org/glm-5.2-maas')).toBe(false)
  })
})

describe('panelMemberLabel', () => {
  it.each([
    ['qwen.qwen3-235b-a22b-2507-v1:0', 'Qwen'],
    ['deepseek.v3.2', 'DeepSeek'],
    ['deepseek/deepseek-chat', 'DeepSeek'],
    ['deepseek-ai/deepseek-v4.1-flash-maas', 'DeepSeek'],
    ['zai-org/glm-5.2-maas', 'GLM'],
    ['google/gemma-4-26b-a4b-it-maas', 'Gemma'],
    ['google.gemma-3-4b-it', 'Gemma'],
    ['google/gemma-3-4b-it', 'Gemma'],
    ['google/gemini-3.5-flash-lite', 'Gemini'],
    ['x-ai/grok-4.3', 'Grok'],
    ['global.xai.grok-4.7', 'Grok'],
    ['mistral.mistral-large-3-675b-instruct', 'Mistral'],
    ['openai/gpt-5-mini', 'GPT'],
  ])('%s → %s', (model, label) => {
    expect(panelMemberLabel(model)).toBe(label)
  })

  it('falls back to the raw id, so a new member is never unlabelled', () => {
    expect(panelMemberLabel('nvidia.nemotron-super-3-120b')).toBe('nvidia.nemotron-super-3-120b')
  })
})
