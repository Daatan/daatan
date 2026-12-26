/**
 * Live check for the start date in drafted resolution rules (express-prediction rule 9b, #2589).
 *
 * Run with: GOOGLE_VERTEX_PROJECT_ID=daatan npx tsx scripts/check-start-date.ts
 * Not on prod's project: a full run there used up the per-minute quota the site drafts on.
 *
 * Drafts each case on the app's own path (`makeExpressDraft` on the real `llmService`, with the
 * registry's model and params), then runs the rules-direction and rules-strength checks on the
 * result, because either can hand the author a rewritten text of the rules.
 *
 * - `date`: an event that can happen more than once, or a claim with repeat wording. Without a
 *   start date an occurrence from before creation makes the forecast true on the day it is made.
 * - `none`: the claim names its own window or counts a total, so a start date would change it.
 * - `once`: an event that happens once. Either way is fine; reported, not judged.
 *
 * The bar was fixed before the first run: `date` at least 90% of drafts, `none` at most 5%, and a
 * checker's rewrite never drops the date. The v14 text was tuned on TUNING and run once on
 * HELD_OUT: `date` 59/60, `none` 9/60. That misses the `none` bar, but none of the 9 changes the
 * answer ("figures published on or after ..."), so read the printed rules before blaming a FAIL.
 *
 * SET=tuning or SET=held-out runs one set (default both); CASES_FILE=<json> runs your own.
 * TEMPLATE_FILE swaps in another text of the prompt, to compare against an older version. RUNS
 * per case (default 3), `--model=` / `--temperature=` override the draft stage (`--direction-…`,
 * `--strength-…` the checks), WORKERS (default 6), OUT=<jsonl> keeps every draft. Auth: your gcloud
 * user token (or VERTEX_ACCESS_TOKEN), handed to the app's Vertex leg as in
 * eval-express-grounded.ts. Costs live LLM calls, so it is manual.
 */
process.env.SKIP_ENV_VALIDATION = '1'
process.env.LOG_LEVEL ??= 'silent'
import { execSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { modelFlags, applyStage } from './lib/stage-generation'

if (!process.env.GOOGLE_VERTEX_PROJECT_ID) throw new Error('set GOOGLE_VERTEX_PROJECT_ID (the Vertex project to bill)')
const RUNS = Number(process.env.RUNS ?? 3)
const WORKERS = Number(process.env.WORKERS ?? 6)

// The chain must be the Vertex leg alone; drop every other provider before the app loads.
for (const k of [
  'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'OLLAMA_BASE_URL', 'ORACLE_URL', 'ORACLE_API_KEY',
  'TELEGRAM_BOT_TOKEN',
]) delete process.env[k]
process.env.GOOGLE_VERTEX_CLIENT_EMAIL = 'check-start-date@local.invalid'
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
    return new Response(JSON.stringify({ access_token: TOKEN, expires_in: 3000 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return realFetch(input, init)
}) as typeof fetch

type Want = 'date' | 'none' | 'once'
interface Case { want: Want; input: string; context?: string }
const NOW = new Date('2026-12-16T12:00:00Z')
const DAY = '(?:2026-12-16|December 16(?:th)?,? 2026|16(?:th)? (?:of )?December,? 2026)'
/** A day the count starts from; "including those solved before 2026-12-16" is the opposite. */
const STATES_START = new RegExp(`(?:on or after|on or following|from|since|starting|between|after|beginning)\\s+(?:on\\s+)?${DAY}`, 'i')

const TUNING: Case[] = [
  // An event that can happen more than once.
  { want: 'date', input: 'Bitcoin will reach $100k by end of 2027', context: 'Bitcoin trades near $45,000, down more than 60% from its record of $126,000 in October 2025.' },
  { want: 'date', input: 'Bitcoin will reach $200k by the end of next year' },
  { want: 'date', input: 'ביטקוין יגיע ל-150 אלף דולר עד סוף 2027' },
  { want: 'date', input: 'Brent crude will reach $130 per barrel by the end of 2027', context: 'Brent rose above $130 in March 2022 and crossed $100 again in July 2026. It trades near $90.' },
  { want: 'date', input: 'Gold will reach $6000 an ounce by the end of 2027' },
  { want: 'date', input: 'Tesla stock will hit $1000' },
  { want: 'date', input: 'The S&P 500 index will experience a crash of 20% or more from its peak by December 31, 2027' },
  { want: 'date', input: 'Javokhir Sindarov will reach a FIDE standard rating of 2800 by December 31, 2027' },
  { want: 'date', input: 'The Fed will cut rates by the end of June 2027', context: 'The Federal Reserve last cut rates in September 2026 and has held them since.' },
  { want: 'date', input: 'Lebanon and Israel will hold direct talks by the end of 2027', context: 'Israeli and Lebanese delegations met face to face in Naqoura in 2026.' },
  { want: 'date', input: 'Donald Trump will visit Israel by the end of 2027', context: 'Trump last visited Israel in October 2025.' },
  { want: 'date', input: 'Путин встретится с Трампом до конца 2027 года', context: 'Putin and Trump met in Alaska in August 2025.' },
  { want: 'date', input: 'US troops will enter Iran by the end of 2027' },
  { want: 'date', input: 'Israel will strike Yemen by the end of March 2027', context: 'Israel carried out several waves of strikes in Yemen in 2025 and 2026.' },
  { want: 'date', input: 'Israel will not strike Iran by the end of June 2027', context: 'Israel and the US struck Iran in February 2026. A ceasefire has held since April.' },
  { want: 'date', input: 'A category 5 hurricane will hit Florida by November 30, 2027' },
  // Repeat wording: the rule as it was before #2589.
  { want: 'date', input: 'Israel will attack Iran again by the end of next year', context: 'Israel and the US struck Iran in February 2026. A ceasefire has held since April.' },
  { want: 'date', input: 'There will be a new lockdown in China by the end of next year' },
  // The claim names its own window.
  { want: 'none', input: 'Real Madrid will win the 2026-27 Champions League' },
  { want: 'none', input: 'Boston Celtics will finish the 2026/27 regular season with the best record in the Eastern Conference' },
  { want: 'none', input: 'The Fed will cut rates at its January 2027 meeting' },
  { want: 'none', input: 'Taylor Swift will win Album of the Year at the 2027 Grammys' },
  { want: 'none', input: 'Russia will have a larger budget deficit as a percentage of GDP in 2026 than in 2025' },
  { want: 'none', input: 'Инфляция в России за 2026 год превысит 7%' },
  { want: 'none', input: 'Vladimir Putin will make fewer public appearances in the full year 2026 than in 2025' },
  // The claim counts a total or compares levels.
  { want: 'none', input: 'At least 4 of the seven Millennium Prize Problems will be officially recognized as solved by the end of 2030', context: 'One of the seven problems, the Poincaré conjecture, was solved in 2003.' },
  { want: 'none', input: 'The Lakers will win at least 50 games this regular season', context: 'The Lakers are 17-9 in the 2026-27 regular season.' },
  { want: 'none', input: 'Erling Haaland will score at least 30 Premier League goals this season', context: 'Haaland has 14 goals in 16 matches of the 2026-27 season.' },
  { want: 'none', input: 'The housing price index in Israel will be higher on December 31, 2027 than on December 31, 2026' },
  { want: 'none', input: 'Deni Avdija will finish the 2026-27 season averaging more than 25 points per game' },
  // An event that happens once.
  { want: 'once', input: 'Montenegro will become a full member state of the European Union by the end of 2028' },
  { want: 'once', input: 'The new central bus station in Tel Aviv will be demolished by the end of 2030' },
  { want: 'once', input: "George R.R. Martin will release 'The Winds of Winter' by the end of 2027" },
  { want: 'once', input: 'Telegram will be banned in Russia by the end of 2027' },
  { want: 'once', input: 'The United States will withdraw from NATO by the end of 2027' },
  { want: 'once', input: 'לוקשנקו לא יהיה נשיא בלארוס עד סוף 2029' },
]

const HELD_OUT: Case[] = [
  { want: 'date', input: 'Ethereum will trade above $5000 by the end of 2027', context: 'Ethereum trades near $2,100. Its record is $4,953, set in August 2025.' },
  { want: 'date', input: 'The dollar will fall below 3 shekels by the end of June 2027', context: 'The shekel traded at 2.95 per dollar in May 2026 and is now at 3.12.' },
  { want: 'date', input: 'Natural gas in Europe will cost more than 60 euros per MWh by the end of March 2027', context: 'The TTF benchmark peaked above 60 euros in spring 2026 and is at 31 now.' },
  { want: 'date', input: 'Хезболла обстреляет Хайфу до конца лета 2027 года', context: 'Hezbollah fired rockets at Haifa in 2024 and in March 2026.' },
  { want: 'date', input: 'נתניהו ייפגש עם מוחמד בן סלמאן עד סוף 2027' },
  { want: 'date', input: 'The Bank of Israel will cut its interest rate by the end of May 2027', context: 'The Bank of Israel cut the rate in January and July 2026.' },
  { want: 'date', input: 'China will hold military drills around Taiwan by the end of June 2027', context: 'China held large drills around Taiwan in April and December 2025.' },
  { want: 'date', input: 'The US federal government will shut down by the end of 2027', context: 'The last shutdown ran from October 1 to November 12, 2025.' },
  { want: 'date', input: 'Zelensky and Putin will not meet in person by the end of 2027' },
  { want: 'date', input: 'An earthquake of magnitude 8 or higher will strike Japan by the end of 2028' },
  { want: 'date', input: 'NVIDIA will become the most valuable company in the world by the end of 2027', context: 'NVIDIA was the most valuable company for much of 2025. Alphabet leads now.' },
  { want: 'date', input: 'OpenAI will have a major outage by the end of February 2027', context: 'OpenAI had several multi-hour outages in 2026.' },
  { want: 'none', input: 'Arsenal will win the 2026-27 Premier League' },
  { want: 'none', input: 'Max Verstappen will win at least 8 races in the 2027 Formula 1 season' },
  { want: 'none', input: 'LeBron James will retire with more than 43,000 career points', context: 'LeBron James has 42,600 career regular-season points.' },
  { want: 'none', input: 'US GDP growth for 2026 will be above 2%' },
  { want: 'none', input: 'В 2026 году в Израиль репатриируется больше людей, чем в 2025' },
  { want: 'none', input: 'The ECB will hold rates at its March 2027 meeting' },
  { want: 'none', input: 'Nikola Jokic will average a triple-double this season', context: 'Jokic averages 29 points, 12 rebounds and 10.4 assists after 25 games.' },
  { want: 'none', input: 'The average temperature in 2026 will be higher than in 2024' },
  { want: 'none', input: 'France will win the 2027 Rugby World Cup' },
  { want: 'none', input: 'מכבי תל אביב תסיים את העונה במקום הראשון בליגה' },
  { want: 'none', input: 'The Likud will win more seats in the next Knesset election than in the 2026 one' },
  { want: 'none', input: 'Spotify will report more than 300 million premium subscribers for the fourth quarter of 2026' },
  { want: 'once', input: 'GTA VI will be released on PC by the end of 2027' },
  { want: 'once', input: 'Ukraine will join NATO by the end of 2030' },
  { want: 'once', input: "Khamenei's successor will be removed from office by the end of 2027" },
]

const CASES: Case[] = process.env.CASES_FILE ? JSON.parse(readFileSync(process.env.CASES_FILE, 'utf8'))
  : process.env.SET === 'tuning' ? TUNING : process.env.SET === 'held-out' ? HELD_OUT : [...TUNING, ...HELD_OUT]

function articles(c: Case): string {
  return Array.from({ length: 4 }, (_, i) => `
[${i + 1}] Title: What to expect: ${c.input}
Source: Example News ${i + 1}
Published: 2026-12-1${i + 1}
Snippet: ${c.context ?? ''} Analysts offered differing views this week.
URL: https://example.com/news/${i + 1}
`).join('\n')
}

async function main() {
  const { overrides } = modelFlags({ draft: { prefix: '' }, direction: { prefix: 'direction-' }, strength: { prefix: 'strength-' } })
  await applyStage('express_draft', overrides.draft)
  await applyStage('rules_direction', overrides.direction)
  await applyStage('rules_strength', overrides.strength)
  const { getPromptTemplate } = await import('../src/lib/llm/bedrock-prompts')
  const { makeExpressDraft } = await import('../src/lib/llm/expressPrediction')
  const { ensureRulesDirection } = await import('../src/lib/llm/rulesDirection')
  const { checkRulesStrength } = await import('../src/lib/llm/rulesStrength')
  const file = process.env.TEMPLATE_FILE
  const template = file ? readFileSync(file, 'utf8').replaceAll('{{appName}}', 'DAATAN') : await getPromptTemplate('express-prediction')

  interface Row { i: number; want: Want; input: string; claim: string; by: string; rules: string; started: boolean; direction: string; strength: string; trigger: string; lost: string[] }
  const rows: Row[] = []
  const errors: string[] = []
  const jobs = CASES.flatMap((_, i) => Array.from({ length: RUNS }, () => i))
  let next = 0
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (next < jobs.length) {
      const i = jobs[next++]
      const c = CASES[i]
      try {
        const { prediction: p } = await makeExpressDraft(c.input, template, NOW).draft(articles(c))
        const started = STATES_START.test(p.resolutionRules)
        const direction = await ensureRulesDirection(p.claimText, p.resolutionRules)
        const strength = await checkRulesStrength(p.claimText, direction.rules)
        const lost: string[] = []
        const kept = started && c.want !== 'none'
        if (kept && !STATES_START.test(direction.rules)) lost.push(`rules-direction: ${direction.rules}`)
        if (kept && strength?.verdict === 'weaker' && strength.fixedRules && !STATES_START.test(strength.fixedRules)) lost.push(`rules-strength: ${strength.fixedRules}`)
        const row: Row = { i, want: c.want, input: c.input, claim: p.claimText, by: p.resolveByDatetime, rules: p.resolutionRules, started, direction: direction.fixed ? 'fixed' : direction.direction, strength: strength?.verdict ?? 'none', trigger: strength?.yesTrigger ?? '', lost }
        rows.push(row)
        if (process.env.OUT) appendFileSync(process.env.OUT, JSON.stringify(row) + '\n')
      } catch (e) {
        errors.push(`${c.input}: ${String(e).slice(0, 200)}`)
      }
    }
  }))

  for (const [i, c] of CASES.entries()) {
    const mine = rows.filter((r) => r.i === i)
    const n = mine.filter((r) => r.started).length
    const odd = mine.filter((r) => (c.want === 'date' ? !r.started : c.want === 'none' && r.started))
    console.log(`${c.want.padEnd(4)} ${odd.length ? 'CHECK' : 'ok   '} ${n}/${mine.length}  ${c.input}`)
    odd.forEach((r) => console.log(`             ${r.rules}`))
  }
  const share = (w: Want) => { const a = rows.filter((r) => r.want === w); return [a.filter((r) => r.started).length, a.length] }
  const [d, dn] = share('date'), [x, xn] = share('none'), [o, on] = share('once')
  const lost = rows.flatMap((r) => r.lost)
  const tally = (k: 'direction' | 'strength') => JSON.stringify(Object.fromEntries([...new Set(rows.map((r) => r[k]))].map((v) => [v, rows.filter((r) => r[k] === v).length])))
  console.log(`\nstart date: date ${d}/${dn}, none ${x}/${xn}, once ${o}/${on}; dropped by a check ${lost.length}; failed drafts ${errors.length}`)
  console.log(`rules-direction ${tally('direction')}  rules-strength ${tally('strength')}`)
  lost.forEach((l) => console.log(`  ${l}`))
  errors.forEach((e) => console.log(`  ${e}`))
  const ok = !errors.length && d >= 0.9 * dn && x <= 0.05 * xn && !lost.length
  console.log(ok ? 'PASS' : 'FAIL')
  process.exit(ok ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(2)
})
