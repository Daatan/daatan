/**
 * Live eval of the `temporal_classifier` stage (#2543): does it move the right forecasts?
 *
 * Run with: npx tsx scripts/eval-temporal-classifier.ts
 *
 * The daily requote moves a published number only when this stage calls the claim `diffuse` with a
 * direction. Each claim in src/lib/llm/__tests__/temporalClassifier.cases.ts is classified with the
 * app's prompt, schema, model and parameters (registry.ts), and "moves" and the direction are
 * compared with the labels.
 *
 * PASS needs at least MIN_RIGHT claims right and every direction right, in every run. The bar is
 * one below what the stage scored when the set was made: 16/22 in all of 5 runs (prompt v4 on
 * gemini-3.8-flash). Rejected variants scored 9-10 (prompt v3 on 3.8) and 12-13 (another wording on
 * 2.5). Prompt v4 on 2.5 scores 16-17 here and is still wrong for production: it stops claims
 * outside this set (registry.ts). So a PASS is necessary, not sufficient: before a new prompt or
 * model ships, also compare it with the current one on all active forecasts.
 *
 * `--model=` / `--temperature=` (or MODEL) override the stage, TEMPLATE_FILE the prompt text, RUNS the number of runs (default 2).
 * A call that fails is not scored, and the run then has no verdict.
 *
 * Auth: VERTEX_ACCESS_TOKEN if set, else `gcloud auth print-access-token`. Project:
 * GOOGLE_VERTEX_PROJECT_ID, else `daatan`. Costs live LLM calls (22 per run), so it is manual.
 * Exits 0 on PASS, 1 on FAIL, 2 on no verdict.
 */
process.env.SKIP_ENV_VALIDATION = '1'
process.env.LOG_LEVEL ??= 'silent'
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { modelFlags, stageGeneration } from './lib/stage-generation'

const RUNS = Number(process.env.RUNS ?? 2)
const WORKERS = 6
const MIN_RIGHT = 15

async function main() {
  if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error('RUNS must be a whole number, 1 or more')
  const { getPromptTemplate, fillPrompt } = await import('../src/lib/llm/bedrock-prompts')
  const { temporalClassifierSchema } = await import('../src/lib/services/temporal-classifier')
  const { TEMPORAL_CASES } = await import('../src/lib/llm/__tests__/temporalClassifier.cases')

  const { overrides } = modelFlags({ stage: { prefix: '', env: 'MODEL' } })
  const { model, config } = await stageGeneration('temporal_classifier', overrides.stage)
  const file = process.env.TEMPLATE_FILE
  const template = file ? readFileSync(file, 'utf8') : await getPromptTemplate('temporal-classifier')
  const project = process.env.GOOGLE_VERTEX_PROJECT_ID || 'daatan'
  const token = process.env.VERTEX_ACCESS_TOKEN || execSync('gcloud auth print-access-token', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const url = `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/google/models/${model}:generateContent`
  console.log(`${model} ${JSON.stringify(config)} (Vertex, project ${project}), ${TEMPORAL_CASES.length} claims, ${RUNS} runs\n`)

  async function classify(c: (typeof TEMPORAL_CASES)[number], attempt = 0): Promise<{ direction: string; archetype: string }> {
    const prompt = fillPrompt(template, {
      resolveByDatetime: `${c.resolveBy}T23:59:59.000Z`,
      currentDate: `${c.created}T12:00:00.000Z`,
      claimText: c.claim,
    })
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { ...config, responseMimeType: 'application/json', responseSchema: temporalClassifierSchema },
      }),
      signal: AbortSignal.timeout(60_000),
    })
    if (res.status === 429 && attempt < 4) {
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt))
      return classify(c, attempt + 1)
    }
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`)
    const body = await res.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] }
    const out = JSON.parse((body.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join(''))
    if (typeof out.direction !== 'string' || typeof out.archetype !== 'string') throw new Error('answer has no direction or archetype')
    return out
  }

  const jobs = Array.from({ length: RUNS }, (_, run) => TEMPORAL_CASES.map((c) => ({ run, c }))).flat()
  const right = Array<number>(RUNS).fill(0)
  const wrong = new Map<string, number>()
  let badDirection = 0
  let dead = 0
  let next = 0
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (next < jobs.length) {
      const { run, c } = jobs[next++]
      try {
        const o = await classify(c)
        const moves = o.archetype === 'diffuse' && (o.direction === 'arrival' || o.direction === 'survival')
        if (moves === c.moves) right[run]++
        else {
          const line = `${c.moves ? 'should move, does not' : 'should not move, does'} (${o.archetype}, label by ${c.by}): ${c.claim}`
          wrong.set(line, (wrong.get(line) ?? 0) + 1)
        }
        if (o.direction !== c.direction) {
          badDirection++
          const line = `direction ${o.direction}, expected ${c.direction}: ${c.claim}`
          wrong.set(line, (wrong.get(line) ?? 0) + 1)
        }
      } catch (e) {
        dead++
        console.log(`DEAD  ${c.claim.slice(0, 80)}: ${String(e).slice(0, 200)}`)
      }
    }
  }))

  for (const [line, n] of [...wrong].sort()) console.log(`${n}/${RUNS}  ${line}`)
  console.log(`\nright per run: ${right.join(', ')} of ${TEMPORAL_CASES.length} (bar ${MIN_RIGHT}); wrong directions: ${badDirection}; failed calls: ${dead}`)
  if (dead) {
    console.log('NO VERDICT')
    process.exit(2)
  }
  const ok = badDirection === 0 && right.every((n) => n >= MIN_RIGHT)
  console.log(ok ? 'PASS' : 'FAIL')
  process.exit(ok ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(2)
})
