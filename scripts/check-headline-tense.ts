/**
 * Live check for the headline prompt (#1823): every headline must be future tense, and
 * stay so after translation — present-tense headlinese read as news, esp. in Hebrew.
 *
 * Reads [{claim, old?}] from CLAIMS_FILE (e.g. recent prod claims), generates the headline
 * with the real prompt on the `headline` stage's model and parameters (registry.ts)
 * via Vertex REST, applies the production guards, translates it to he/ru with the production
 * translate prompt's rules, and prints a table for review. Exits 1 if any English headline
 * lacks a future marker ("will"/"won't"/"no …").
 *
 *   CLAIMS_FILE=claims.json npx tsx scripts/check-headline-tense.ts
 *
 * Auth: VERTEX_ACCESS_TOKEN if set, else `gcloud auth print-access-token`. Project: daatan.
 */
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { modelFlags, stageGeneration, type StageGeneration } from './lib/stage-generation'

process.env.SKIP_ENV_VALIDATION = '1'

async function main() {
  const { headlinePrompt, polarityMatches, polarityRetryHint, yearsNotInClaim, yearRetryHint } = await import('../src/lib/llm/headline')
  const { overrides } = modelFlags({ headline: { prefix: '', env: 'HEADLINE_MODEL' }, translate: { prefix: 'translate-', env: 'TRANSLATE_MODEL' } })
  const headline = await stageGeneration('headline', overrides.headline)
  const translation = await stageGeneration('translation', overrides.translate)
  console.log(`headline: ${headline.model} ${JSON.stringify(headline.config)}, translate: ${translation.model} ${JSON.stringify(translation.config)}\n`)
  const token = process.env.VERTEX_ACCESS_TOKEN || execSync('gcloud auth print-access-token', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const cases: { claim: string; old?: string }[] = JSON.parse(readFileSync(process.env.CLAIMS_FILE || 'claims.json', 'utf8'))

  async function gen({ model, config }: StageGeneration, prompt: string): Promise<string> {
    const url = `https://aiplatform.googleapis.com/v1/projects/daatan/locations/global/publishers/google/models/${model}:generateContent`
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: config }),
      })
      if (res.status === 429 && attempt < 5) { await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt)); continue }
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
      const j = await res.json()
      return (j.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? '').join('').trim()
    }
  }
  const translate = (text: string, lang: string, claim: string) => gen(translation, [
    `You are a professional translator localizing a prediction-market forecast into ${lang}.`, '',
    `Translate the text below into natural, fluent ${lang} as a native news editor would write it — convey the exact meaning, do not translate word for word.`, '',
    'Rules:', `- Keep proper nouns, organisation names and acronyms in their standard ${lang} form.`,
    '- Keep all numbers, dates and units exactly as given.', '- Match the concise register of news/analysis writing.',
    '- Return ONLY the translated text: no quotes, no notes, no explanation.',
    `\nContext — this text is part of the forecast: "${claim}". Use it only to disambiguate terms and grammatical agreement; translate ONLY the text below.`, '',
    'Text to translate:', text].join('\n'))

  const FUTURE = /\b(will|won't)\b|^no\b|^\S+ no\b/i
  let bad = 0
  for (const c of cases) {
    const claim = c.claim.replace(/^🤖\s*/, '')
    const clean = (raw: string) => raw.split('\n')[0].replace(/^headline:\s*/i, '').replace(/^["'“”«»]+|["'“”«»]+$/g, '').replace(/[.。]+$/, '').trim()
    let h = clean(await gen(headline, headlinePrompt(claim)))
    if (!polarityMatches(claim, h)) h = clean(await gen(headline, headlinePrompt(claim, polarityRetryHint(h))))  // as generateHeadline (#1831)
    const stray = yearsNotInClaim(claim, h)
    if (stray.length > 0) h = clean(await gen(headline, headlinePrompt(claim, yearRetryHint(h, stray))))  // #2644
    const words = h.split(/\s+/).length
    const guard = words > 9 || h.length > 60 ? 'TOO_LONG' : !polarityMatches(claim, h) ? 'POLARITY' : yearsNotInClaim(claim, h).length > 0 ? 'YEAR' : 'ok'
    const future = claim.trim().endsWith('?') || FUTURE.test(h)
    if (!future) bad++
    const [he, ru] = guard === 'ok' ? await Promise.all([translate(h, 'Hebrew', claim), translate(h, 'Russian', claim)]) : ['', '']
    console.log(`${future ? 'OK ' : 'BAD'} [${guard}] ${c.old ?? ''} → ${h}\n      he: ${he}\n      ru: ${ru}`)
  }
  console.log(`\n${cases.length - bad}/${cases.length} future tense (${headline.model}, translate ${translation.model})`)
  process.exit(bad ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(2) })
