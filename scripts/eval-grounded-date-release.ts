/**
 * daatan#2297: re-measure the grounded-date release check (`grounded_date_release` stage,
 * src/lib/llm/groundedDateRelease.ts) after a model or prompt change. Replays recorded lookup
 * answers (scripts/fixtures/grounded-date-release-cases.json), ungated, and reports how many
 * dates it keeps or drops against the label, and how long it takes.
 *
 *   GOOGLE_VERTEX_PROJECT_ID=<project to bill> [RUNS=1] [OUT=rows.jsonl] npx tsx scripts/eval-grounded-date-release.ts
 *
 * `--model=` / `--temperature=` override the stage.
 * Uses the caller's `gcloud auth print-access-token` (or VERTEX_ACCESS_TOKEN) for Vertex.
 * 2026-12-01, gemini-2.5-flash: 96/98, p50 0.8 s, p90 1.3 s, max 1.9 s. Both misses keep a date
 * that should go (an annual report past the production gate, a Henley index); no date that should
 * stay was dropped. The 31 held-out (h_*) cases alone, two runs each with the input and with a
 * draft-style claim as `claim`: 121/122.
 */
process.env.SKIP_ENV_VALIDATION = '1'
process.env.LOG_LEVEL ??= 'silent'
import { execSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { modelFlags, applyStage } from './lib/stage-generation'

if (!process.env.GOOGLE_VERTEX_PROJECT_ID) throw new Error('set GOOGLE_VERTEX_PROJECT_ID (the Vertex project to bill)')
const RUNS = Number(process.env.RUNS ?? 1)
const OUT = process.env.OUT

// The chain must be the Vertex leg alone; drop every other provider before the app loads.
for (const k of ['GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'OLLAMA_BASE_URL', 'ORACLE_URL', 'ORACLE_API_KEY', 'TELEGRAM_BOT_TOKEN']) {
  delete process.env[k]
}
process.env.GOOGLE_VERTEX_CLIENT_EMAIL = 'eval-grounded-date-release@local.invalid'
process.env.GOOGLE_VERTEX_PRIVATE_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey
process.env.GOOGLE_VERTEX_LOCATION = 'global'

const TOKEN = process.env.VERTEX_ACCESS_TOKEN
  || execSync('gcloud auth print-access-token', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (url === 'https://oauth2.googleapis.com/token') {
    return new Response(JSON.stringify({ access_token: TOKEN, expires_in: 3000 }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return realFetch(input, init)
}) as typeof fetch

interface Case { id: string; input: string; claim: string; event: string; date: string; expect: 'keep' | 'drop' }

async function main() {
  const { cases } = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/grounded-date-release-cases.json'), 'utf8')) as { cases: Case[] }
  // Uncapped, so the latency tail is measured rather than cut at the stage's timeout.
  const { overrides } = modelFlags({ stage: { prefix: '' } })
  await applyStage('grounded_date_release', overrides.stage)
  const { STAGES } = await import('../src/lib/llm/registry')
  ;(STAGES.grounded_date_release as { timeoutMs?: number }).timeoutMs = 30_000
  const { checkGroundedDateRelease, keepsDate } = await import('../src/lib/llm/groundedDateRelease')

  const ms: number[] = []
  const misses: string[] = []
  let right = 0
  for (let run = 0; run < RUNS; run++) {
    for (const c of cases) {
      const t0 = Date.now()
      const verdict = await checkGroundedDateRelease(c.input, c.claim, c.event, c.date)
      ms.push(Date.now() - t0)
      const ok = (c.expect === 'keep') === keepsDate(verdict)
      if (ok) right++
      else misses.push(`${c.expect} ${verdict.padEnd(7)} ${c.id} ${c.date} | ${c.claim} | ${c.event}`)
      if (OUT) appendFileSync(OUT, JSON.stringify({ ...c, run, verdict, ms: ms[ms.length - 1], ok }) + '\n')
    }
  }
  ms.sort((a, b) => a - b)
  const pct = (p: number) => ms[Math.min(ms.length - 1, Math.round(p * (ms.length - 1)))]
  console.log(`${right}/${ms.length} right · p50 ${pct(0.5)} ms · p90 ${pct(0.9)} ms · max ${ms[ms.length - 1]} ms`)
  for (const m of misses) console.log(`  miss: ${m}`)
}
main().catch(e => { console.error(e); process.exit(1) })
