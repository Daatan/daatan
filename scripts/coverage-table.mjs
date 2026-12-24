// Prints a Markdown table of test coverage by area from vitest's `json-summary` report
// (.github/workflows/coverage.yml). Usage: node scripts/coverage-table.mjs <coverage-summary.json>
import { readFileSync } from 'node:fs'
import { relative, sep } from 'node:path'

/** First match wins, so the narrower paths come first. */
const AREAS = [
  ['src/lib/services/', 'Services'],
  ['src/lib/llm/', 'LLM calls'],
  ['src/lib/', 'Other `src/lib`'],
  ['src/app/api/', 'API routes'],
  ['src/app/', 'Pages'],
  ['src/components/', 'Components'],
  ['src/', 'Everything else'],
]
const WORST = 15

const report = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const files = Object.entries(report)
  .filter(([path]) => path !== 'total')
  .map(([path, c]) => ({ path: relative(process.cwd(), path).split(sep).join('/'), lines: c.lines, branches: c.branches }))

const pct = ({ covered, total }) => (total === 0 ? '–' : `${Math.round((100 * covered) / total)}%`)
const sum = (rows, key) => rows.reduce((a, r) => ({ covered: a.covered + r[key].covered, total: a.total + r[key].total }), { covered: 0, total: 0 })
const row = (name, rows) => `| ${name} | ${rows.length} | ${pct(sum(rows, 'lines'))} | ${pct(sum(rows, 'branches'))} |`

const byArea = new Map(AREAS.map(([, name]) => [name, []]))
for (const f of files) byArea.get(AREAS.find(([prefix]) => f.path.startsWith(prefix))?.[1] ?? 'Everything else').push(f)

console.log('## Test coverage\n\nUnit tests only: a file at 0% may still have an integration test. A report, not a gate.\n')
console.log('| Area | Files | Lines | Branches |\n|---|--:|--:|--:|')
for (const [name, rows] of byArea) if (rows.length > 0) console.log(row(name, rows))
console.log(row('**All**', files))

const missed = (f) => f.lines.total - f.lines.covered
console.log(`\n### Most untested lines in \`src/lib\` and \`src/app/api\`\n\n| File | Lines not run | Covered |\n|---|--:|--:|`)
files
  .filter((f) => /^src\/(lib|app\/api)\//.test(f.path) && missed(f) > 0)
  .sort((a, b) => missed(b) - missed(a))
  .slice(0, WORST)
  .forEach((f) => console.log(`| \`${f.path}\` | ${missed(f)} | ${pct(f.lines)} |`))
