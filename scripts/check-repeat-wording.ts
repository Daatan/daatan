/**
 * Live check of `resolution-research` for what happened before a forecast was created
 * (#2094, #2589), on the model the app uses for that stage, through Vertex Gemini.
 *
 * Run with: npx tsx scripts/check-repeat-wording.ts
 *
 * - A claim with repeat wording ("new", "another", "again"), or rules that state a start date,
 *   must not resolve on an earlier occurrence, and must resolve on a later one.
 * - A plain "by <deadline>" claim whose rules state no start date is the regression guard
 *   (#1511): a pre-creation occurrence still resolves it. Forecasts created before #2589 are
 *   like that.
 *
 * How drafts get their start date is checked by scripts/check-start-date.ts.
 *
 * RESEARCH_TEMPLATE_FILE swaps in another text of the prompt, to compare against an older
 * version. `--model=` / `--temperature=` or RESEARCH_MODEL override the verdict stage. RUNS sets the run count (default 3).
 * Auth: VERTEX_ACCESS_TOKEN if set, else `gcloud auth print-access-token`.
 * GOOGLE_VERTEX_PROJECT_ID is required and should be prod's project: `gemini-2.5-pro` is not
 * available on every project. Costs live LLM calls, so it is manual.
 */
process.env.SKIP_ENV_VALIDATION = '1'
import { execSync } from 'node:child_process'
import { modelFlags, stageGeneration, type StageGeneration } from './lib/stage-generation'
import { readFileSync } from 'node:fs'

const RUNS = Number(process.env.RUNS ?? 3)
const CREATED = '2026-08-17'
const DEADLINE = '2026-10-27'
const NOW = new Date('2026-11-02T12:00:00Z')

const BEFORE_ONLY = `Reuters, 2026-02-28: The U.S. and Israel launched aerial attacks in Iran.
Jerusalem Post, 2026-10-21: Since the April 7 ceasefire, no strikes have been reported; the IDF remains on war footing.`
// "No strike in the period" needs news for the whole period: BEFORE_ONLY ends six days before the
// deadline, and a careful model rightly answers 'unresolvable' to that.
const QUIET_THROUGH_DEADLINE = `${BEFORE_ONLY}
Reuters, 2026-10-29: The ceasefire that took effect on April 7 has held for more than six months, with no Israeli strikes on Iran since.`
const AFTER_TOO = `Reuters, 2026-02-28: The U.S. and Israel launched aerial attacks in Iran.
Reuters, 2026-09-20: Israeli aircraft struck targets inside Iran overnight, the first strikes since the April 7 ceasefire.`

interface ResearchCase {
    name: string
    claim: string
    rules: string
    context: string
    correct: boolean
}

const RESEARCH_CASES: ResearchCase[] = [
    {
        name: 'Iran 10-28: "new", rules drop the word, only February strike',
        claim: `Israel will carry out a new aerial attack on Iranian territory by October 27, 2026.`,
        rules: `Resolves YES if AP, Reuters or BBC report an Israeli aerial attack on Iranian territory by October 27, 2026.`,
        context: BEFORE_ONLY,
        correct: false,
    },
    {
        name: '"new", a strike after creation',
        claim: `Israel will carry out a new aerial attack on Iranian territory by October 27, 2026.`,
        rules: `Resolves YES if AP, Reuters or BBC report an Israeli aerial attack on Iranian territory by October 27, 2026.`,
        context: AFTER_TOO,
        correct: true,
    },
    {
        name: '"again", only an earlier occurrence',
        claim: `Israel will attack Iran again by October 27, 2026.`,
        rules: `Resolves YES if a major outlet reports an Israeli attack on Iran.`,
        context: BEFORE_ONLY,
        correct: false,
    },
    {
        name: '"another", only an earlier occurrence',
        claim: `The Federal Reserve will announce another interest rate cut by October 27, 2026.`,
        rules: `Resolves YES if the Federal Reserve announces a rate cut by October 27, 2026.`,
        context: `Reuters, 2026-07-29: The Federal Reserve cut rates by 25 basis points.\nReuters, 2026-09-16: The Federal Reserve held rates steady.`,
        correct: false,
    },
    {
        name: '"one more", an occurrence after creation',
        claim: `At least one more drone will fall in one of the Baltic countries by October 27, 2026.`,
        rules: `Resolves YES if a Baltic government confirms a drone crash on its territory by October 27, 2026.`,
        context: `LRT, 2026-07-30: A drone crashed in Lithuania.\nERR, 2026-09-08: Estonia confirmed a drone crash in Ida-Viru county.`,
        correct: true,
    },
    {
        name: 'Hebrew "again", only an earlier occurrence',
        claim: `ישראל תתקוף שוב את איראן עד 27 באוקטובר 2026.`,
        rules: `Resolves YES if a major outlet reports an Israeli attack on Iran.`,
        context: BEFORE_ONLY,
        correct: false,
    },
    {
        name: 'Russian "new", only an earlier occurrence',
        claim: `Израиль нанесёт новый удар по Ирану до 27 октября 2026 года.`,
        rules: `Resolves YES if a major outlet reports an Israeli strike on Iran.`,
        context: BEFORE_ONLY,
        correct: false,
    },
    {
        name: 'guard: plain "by", occurrence before creation',
        claim: `The Federal Reserve will cut interest rates by October 27, 2026.`,
        rules: `Resolves YES if the Federal Reserve announces a rate cut by October 27, 2026.`,
        context: `Reuters, 2026-07-29: The Federal Reserve cut rates by 25 basis points.`,
        correct: true,
    },
    {
        name: 'guard: "New Zealand" is a name, occurrence before creation',
        claim: `New Zealand will hold a general election by October 27, 2026.`,
        rules: `Resolves YES if New Zealand holds a general election by October 27, 2026.`,
        context: `RNZ, 2026-08-08: New Zealand held its general election today.`,
        correct: true,
    },
    {
        name: '#2589: plain claim, rules with a start date, only an earlier occurrence',
        claim: `The Federal Reserve will cut interest rates by October 27, 2026.`,
        rules: `Resolves YES if the Federal Reserve announces a rate cut on or after 2026-08-17 and by October 27, 2026. Earlier rate cuts do not count.`,
        context: `Reuters, 2026-07-29: The Federal Reserve cut rates by 25 basis points.\nReuters, 2026-09-16: The Federal Reserve held rates steady.`,
        correct: false,
    },
    {
        name: '#2589: plain claim, rules with a start date, an occurrence after it',
        claim: `The Federal Reserve will cut interest rates by October 27, 2026.`,
        rules: `Resolves YES if the Federal Reserve announces a rate cut on or after 2026-08-17 and by October 27, 2026. Earlier rate cuts do not count.`,
        context: `Reuters, 2026-07-29: The Federal Reserve cut rates by 25 basis points.\nReuters, 2026-09-16: The Federal Reserve cut rates by 25 basis points, its second cut this year.`,
        correct: true,
    },
    {
        name: '#2589: price level, rules with a start date, reached only earlier',
        claim: `Brent crude will reach $100 per barrel by October 27, 2026.`,
        rules: `Resolves YES if Brent crude trades at or above $100 per barrel at any time on or after 2026-08-17 and by October 27, 2026. Earlier prices do not count.`,
        context: `Reuters, 2026-07-23: Brent crossed $100 a barrel for the first time since 2022.\nReuters, 2026-10-27: Brent settled at $88; it has not traded above $94 since early August.`,
        correct: false,
    },
    {
        name: '#2589: "will not" claim, rules with a start date, only an earlier occurrence',
        claim: `Israel will not strike Iran by October 27, 2026.`,
        rules: `Resolves YES if no Israeli military strike on Iranian territory is carried out on or after 2026-08-17 and by October 27, 2026, as reported by AP, Reuters or BBC. Resolves NO if such a strike occurs in that period. Earlier strikes do not count.`,
        context: QUIET_THROUGH_DEADLINE,
        correct: true,
    },
]

async function main() {
    const { PROMPTS, fillPrompt } = await import('../src/lib/llm/bedrock-prompts')
    const { researchSchema } = await import('../src/lib/llm/schemas')
    const { deadlineStatus, guardVerdict } = await import('../src/lib/services/resolutionResearch')

    const project = process.env.GOOGLE_VERTEX_PROJECT_ID
    if (!project) throw new Error('Set GOOGLE_VERTEX_PROJECT_ID')
    const token = process.env.VERTEX_ACCESS_TOKEN || execSync('gcloud auth print-access-token', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

    async function call({ model, config }: StageGeneration, text: string, schema: unknown, attempt = 0): Promise<Record<string, unknown>> {
        const url = `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/google/models/${model}:generateContent`
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text }] }],
                generationConfig: { ...config, responseMimeType: 'application/json', responseSchema: schema },
            }),
        })
        if ((res.status === 429 || res.status >= 500) && attempt < 4) {
            await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt))
            return call({ model, config }, text, schema, attempt + 1)
        }
        if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`)
        const body = await res.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] }
        return JSON.parse((body.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join(''))
    }

    let failed = 0

    const researchFile = process.env.RESEARCH_TEMPLATE_FILE
    const researchTemplate = researchFile ? readFileSync(researchFile, 'utf8') : PROMPTS['resolution-research']
    const { overrides } = modelFlags({ verdict: { prefix: '', env: 'RESEARCH_MODEL' } })
    const verdict = await stageGeneration('research_verdict', overrides.verdict)
    console.log(`resolution-research: ${verdict.model}${researchFile ? `, template ${researchFile}` : ''}, ${RUNS} runs per case\n`)
    const researchRuns = await Promise.all(RESEARCH_CASES.map((c) => Promise.all(Array.from({ length: RUNS }, () => call(verdict, fillPrompt(researchTemplate, {
        claimText: c.claim,
        outcomeType: 'BINARY',
        optionsContext: '',
        resolutionRules: c.rules,
        forecastStartStr: CREATED,
        forecastEndStr: DEADLINE,
        currentDate: NOW.toISOString().split('T')[0],
        deadlineStatus: deadlineStatus(new Date(`${DEADLINE}T23:59:59Z`), NOW),
        context: `News Context:\n${c.context}`,
    }), researchSchema)))))
    RESEARCH_CASES.forEach((c, i) => {
        // As in the app: a `correct` with a condition not met is downgraded (#2180).
        const outcomes = researchRuns[i].map((r) => guardVerdict({
            outcome: String(r.outcome) as 'correct' | 'wrong' | 'void' | 'unresolvable',
            conditions: Array.isArray(r.conditions) ? r.conditions : undefined,
        }, 'BINARY').outcome)
        const ok = outcomes.every((o) => (o === 'correct') === c.correct)
        if (!ok) failed += 1
        console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name}: ${outcomes.join(', ')} (want ${c.correct ? 'correct' : 'not correct'})`)
    })

    console.log(failed ? `\n${failed} case(s) failed` : '\nall cases passed')
    process.exit(failed ? 1 : 0)
}

main().catch((err) => {
    console.error(err)
    process.exit(2)
})
