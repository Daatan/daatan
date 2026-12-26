/**
 * daatan#2473: re-measure the translation meaning check after a model or prompt change, with
 * the shipped prompts (src/lib/services/translation.ts).
 *
 *   GOOGLE_VERTEX_PROJECT_ID=<project to bill> [MODE=check|e2e] [CASES=file.json] [RUNS=1] [OUT=rows.jsonl] \
 *     npx tsx scripts/eval-translation-check.ts
 *
 * - MODE=check (default): runs `translation_check` on each stored original/English pair and
 *   reports what it flags against the case's `expect` (`flag` | `pass`, optional).
 * - MODE=e2e: runs `normalizeForecastToEnglish` on each original (translate, check, and the
 *   searching retry when flagged) and reports the outcome and the English.
 * - MODE=retry: for each stored pair the check flags, runs the searching retry
 *   (`translation_grounded`) and the check again, as the create path would after a bad
 *   first translation.
 *
 * `--model=` / `--temperature=` override `translation_check`, `--retry-…` the searching retry.
 * UNCAPPED=1 lifts the check's 15 s cap so the latency tail is measured rather than cut.
 * THINKING=<tokens> sets the check's thinking budget (unset = the registry's).
 * CONCURRENCY=<n> runs n cases at a time (default 1; latency then includes contention).
 *
 * CASES defaults to scripts/fixtures/translation-check-cases.json. A wider set is the prod
 * export of every translated forecast, same shape; keep it out of the repo.
 * Uses the caller's `gcloud auth print-access-token` (or VERTEX_ACCESS_TOKEN) for Vertex.
 */
process.env.SKIP_ENV_VALIDATION = '1'
process.env.LOG_LEVEL ??= 'silent'
import { execSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { modelFlags, applyStage } from './lib/stage-generation'

if (!process.env.GOOGLE_VERTEX_PROJECT_ID) throw new Error('set GOOGLE_VERTEX_PROJECT_ID (the Vertex project to bill)')
const MODE = process.env.MODE ?? 'check'
const RUNS = Number(process.env.RUNS ?? 1)
const OUT = process.env.OUT
const CASES = process.env.CASES ?? path.join(__dirname, 'fixtures/translation-check-cases.json')
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 1)

// The chain must be the Vertex leg alone; drop every other provider before the app loads.
for (const k of ['GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'OLLAMA_BASE_URL', 'ORACLE_URL', 'ORACLE_API_KEY', 'TELEGRAM_BOT_TOKEN']) {
  delete process.env[k]
}
process.env.GOOGLE_VERTEX_CLIENT_EMAIL = 'eval-translation-check@local.invalid'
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

interface Fields { claimText: string; detailsText?: string | null; resolutionRules?: string | null }
interface Case { id: string; expect?: 'flag' | 'pass'; original: Fields; english?: Fields }

async function main() {
  const { cases } = JSON.parse(readFileSync(CASES, 'utf8')) as { cases: Case[] }
  const { overrides } = modelFlags({ check: { prefix: '' }, retry: { prefix: 'retry-' } })
  await applyStage('translation_check', overrides.check)
  if (MODE !== 'check') await applyStage('translation_grounded', overrides.retry)
  if (MODE === 'e2e') {
    await applyStage('translation_detect')
    await applyStage('translation')
  }
  // Before translation.ts loads: it reads the check's cap at import.
  const { STAGES } = await import('../src/lib/llm/registry')
  const check = STAGES.translation_check as { timeoutMs?: number; params: { reasoningBudget?: number } }
  if (process.env.UNCAPPED) check.timeoutMs = 60_000
  if (process.env.THINKING !== undefined) check.params.reasoningBudget = Number(process.env.THINKING)
  const { checkTranslation, groundedTranslateToEnglish, normalizeForecastToEnglish } = await import('../src/lib/services/translation')
  const full = (f: Fields) => ({ claimText: f.claimText, detailsText: f.detailsText ?? null, resolutionRules: f.resolutionRules ?? null })

  const ms: number[] = []
  const counts: Record<string, number> = {}
  const wrong: string[] = []
  const jobs = Array.from({ length: RUNS }, (_, run) => cases.map((c) => ({ c, run }))).flat()
  const one = async ({ c, run }: { c: Case; run: number }) => {
    {
      const t0 = Date.now()
      let row: Record<string, unknown>
      if (MODE === 'e2e') {
        const out = await normalizeForecastToEnglish(c.original)
        const status = out.verification?.status ?? (out.isEnglish ? 'not-translated' : 'none')
        row = { status, claim: [out.english.claimText, out.english.resolutionRules].filter(Boolean).join('\n          '), problems: out.verification?.problems ?? [] }
      } else if (MODE === 'retry') {
        if (!c.english) return
        const first = await checkTranslation(full(c.original), full(c.english))
        if (!first?.length) {
          row = { status: first === null ? 'failed' : 'pass', problems: [] }
        } else {
          const retry = await groundedTranslateToEnglish(full(c.original), first, full(c.english))
          const left = retry ? await checkTranslation(full(c.original), retry.english) : null
          const status = !retry ? 'retry-failed' : left === null ? 'recheck-failed' : left.length ? 'mismatch' : 'fixed'
          row = { status, claim: retry ? [retry.english.claimText, retry.english.resolutionRules].filter(Boolean).join('\n          ') : '', problems: left?.length ? left : first }
        }
      } else {
        if (!c.english) return
        const problems = await checkTranslation(full(c.original), full(c.english))
        const status = problems === null ? 'failed' : problems.length ? 'flag' : 'pass'
        if (c.expect && status !== 'failed' && status !== c.expect) wrong.push(`${c.expect} → ${status} ${c.id}`)
        row = { status, problems: problems ?? [] }
      }
      const dt = Date.now() - t0
      ms.push(dt)
      const status = String(row.status)
      counts[status] = (counts[status] ?? 0) + 1
      console.log(`${status.padEnd(9)} ${String(dt).padStart(6)} ms  ${c.id}${row.claim ? `\n          ${row.claim}` : ''}`)
      for (const p of row.problems as { original: string; english: string; why: string }[]) console.log(`          • ${p.original} → ${p.english}: ${p.why}`)
      if (OUT) appendFileSync(OUT, JSON.stringify({ id: c.id, run, ms: dt, ...row }) + '\n')
    }
  }
  for (let i = 0; i < jobs.length; i += CONCURRENCY) await Promise.all(jobs.slice(i, i + CONCURRENCY).map(one))
  ms.sort((a, b) => a - b)
  const pct = (p: number) => ms[Math.min(ms.length - 1, Math.round(p * (ms.length - 1)))]
  console.log(`\n${MODE}: ${JSON.stringify(counts)} · p50 ${pct(0.5)} ms · p90 ${pct(0.9)} ms · max ${ms[ms.length - 1]} ms`)
  for (const w of wrong) console.log(`  unexpected: ${w}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
