/**
 * Replay the "current situation" text (`context_summary` stage, prompt `update-context`) after a
 * model or prompt change (daatan#1763, daatan#2543).
 *
 *   GOOGLE_VERTEX_PROJECT_ID=<project to bill> npx tsx scripts/eval-context-summary.ts <cases.json> [out.json]
 *
 * The cases are `[{ claim, prev, arts: [{ title, source, publishedDate, snippet }] }]`: `prev` is
 * the text on the page (or null), `arts` the articles of the run. Export them read-only from
 * production and keep them out of this public repo: they hold third-party article text. The
 * stored snapshots have no snippets, so take those from `evidence_pool_articles`. Without them
 * the replay is misleading: titles alone made gemini-3.8-flash look three times worse.
 *
 * It counts what can be counted: runs that found nothing to say, texts that talk about their own
 * inputs, sentences that say something has not happened (each must be backed by an article), and
 * the time. Whether the text is right needs a person: read `out.json` next to the articles.
 *
 * `--model=` / `--temperature=` (or MODEL) override the stage, PROMPT_FILE the prompt. Costs live LLM calls, so it is manual.
 * 2026-12-24, 72 cases: gemini-2.5-flash on prompt v2 said nothing on 8 and wrote 8 "not
 * happened" sentences; gemini-3.8-flash on v3, two runs, 9 and 11, and 10 and 13.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { runOnVertexOnly } from './lib/vertex-only'
import { modelFlags, applyStage } from './lib/stage-generation'

const NOT_HAPPENED = /\b(no (?!longer|immediate)|not yet|have not|has not|remains? (well|far))\b/

interface Case {
  claim: string
  prev: string | null
  arts: Array<{ title: string; source?: string | null; publishedDate?: string | null; snippet: string }>
}

async function main() {
  const { overrides, args } = modelFlags({ stage: { prefix: '', env: 'MODEL' } })
  const [casesPath, outPath] = args
  if (!casesPath) throw new Error('usage: eval-context-summary.ts <cases.json> [out.json] [--model=…] [--temperature=…]')
  runOnVertexOnly()
  const { STAGES } = await import('../src/lib/llm/registry')
  const { stageModel, forStage } = await import('../src/lib/llm/stageModels')
  const { llmService } = await import('../src/lib/llm')
  const { buildContextPrompt, usableSummary } = await import('../src/lib/llm/contextSummary')
  const prompts = await import('../src/lib/llm/bedrock-prompts')
  await applyStage('context_summary', overrides.stage)
  const stage: { timeoutMs?: number } = STAGES.context_summary
  stage.timeoutMs = 60_000 // measure the slow tail instead of cutting it
  if (process.env.PROMPT_FILE) prompts.PROMPTS['update-context'] = readFileSync(process.env.PROMPT_FILE, 'utf8').trimEnd()

  const cases = JSON.parse(readFileSync(casesPath, 'utf8')) as Case[]
  const rows: Array<{ claim: string; text: string; ms: number }> = []
  let next = 0
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < cases.length) {
      const i = next++
      const c = cases[i]
      const prompt = await buildContextPrompt(c.claim, c.prev, c.arts)
      const t0 = Date.now()
      const { text } = await llmService.generateContent({ ...forStage('context_summary'), prompt, primaryOnly: true })
      rows[i] = { claim: c.claim, text: text.trim(), ms: Date.now() - t0 }
    }
  }))
  if (outPath) writeFileSync(outPath, JSON.stringify(rows, null, 1))

  const nothing = rows.filter((r) => r.text.includes('NO_RELEVANT_FACTS'))
  const aboutInputs = rows.filter((r) => !nothing.includes(r) && !usableSummary(r.text))
  const notHappened = rows.flatMap((r) => r.text.split(/(?<=[.!?])\s+/).filter((s) => NOT_HAPPENED.test(s)))
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b)
  const pct = (p: number) => ms[Math.min(ms.length - 1, Math.round(p * (ms.length - 1)))]
  console.log(`${stageModel('context_summary')}, ${rows.length} cases: nothing to say ${nothing.length}, about its inputs ${aboutInputs.length}, "not happened" sentences ${notHappened.length} · p50 ${pct(0.5)} ms · p90 ${pct(0.9)} ms · max ${pct(1)} ms`)
  for (const s of notHappened) console.log(`  not happened: ${s}`)
  for (const r of aboutInputs) console.log(`  about its inputs: ${r.text}`)
}
main().catch((e) => { console.error(e); process.exit(1) })
