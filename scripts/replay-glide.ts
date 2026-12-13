/**
 * Replay the published-number math on exported snapshot rows (daatan#2538).
 *
 * Run with: npx tsx scripts/replay-glide.ts <export.jsonl> [out.json] [--now=<ISO date>]
 *
 * Offline: no database, no Oracul, no model call. It recomputes what `quotePoolWrite`
 * (`src/lib/services/evidence-glide.ts`) publishes for each row and compares it with the
 * number that was stored. On unchanged code every row should come back `same`; on a
 * branch that changes the glide, the rows that differ are the forecasts the change moves.
 *
 * The export is one JSON object per line (`ReplayRow` in `src/lib/services/glide-replay.ts`).
 * `scripts/replay-glide-export.sql` writes it from the snapshots that record how their
 * number was derived (`glide-v2` rows). Keep the export out of this public repo.
 *
 * --now prices every forecast's newest row at that moment instead, as if its pool had not
 * changed since, to see where the numbers go with time alone. The evidence age is advanced
 * by the time elapsed, which is an approximation (see `ReplayOptions.now`).
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { parseReplayExport, replayRow, summarizeReplay, type ReplayResult, type ReplayRow } from '../src/lib/services/glide-replay'

function newestPerForecast(rows: ReplayRow[]): ReplayRow[] {
  const newest = new Map<string, ReplayRow>()
  for (const row of rows) {
    const seen = newest.get(row.id)
    if (!seen || new Date(row.at).getTime() > new Date(seen.at).getTime()) newest.set(row.id, row)
  }
  return [...newest.values()]
}

function line(r: ReplayResult): string {
  const label = (r.slug ?? r.id).slice(0, 56).padEnd(56)
  const age = r.evidenceAgeDays === null ? '   n/a' : r.evidenceAgeDays.toFixed(1).padStart(6)
  const c = r.c === null ? ' n/a' : r.c.toFixed(2)
  const delta = r.delta === null ? '' : ` (${r.delta > 0 ? '+' : ''}${r.delta})`
  return `${label} pool ${String(r.pool).padStart(3)} age ${age} c ${c} ${r.cause.padEnd(15)} stored ${String(r.stored ?? 'n/a').padStart(3)} -> ${String(r.recomputed ?? 'n/a').padStart(3)}${delta}  ${r.verdict}`
}

function main() {
  const args = process.argv.slice(2)
  const nowArg = args.find((a) => a.startsWith('--now='))
  const [exportPath, outPath] = args.filter((a) => !a.startsWith('--'))
  if (!exportPath) throw new Error('usage: replay-glide.ts <export.jsonl> [out.json] [--now=<ISO date>]')
  const now = nowArg ? new Date(nowArg.slice('--now='.length)) : undefined
  if (now && Number.isNaN(now.getTime())) throw new Error(`--now is not a date: ${nowArg}`)

  const exported = parseReplayExport(readFileSync(exportPath, 'utf8'))
  const rows = now ? newestPerForecast(exported) : exported
  const results = rows.map((row) => replayRow(row, { now }))
  const summary = summarizeReplay(results)

  const moved = results
    .filter((r) => r.delta !== null && r.delta !== 0)
    .sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0))
  console.log(`${exported.length} exported rows, ${rows.length} replayed${now ? ` at ${now.toISOString()} (newest row per forecast)` : ' at their own write time'}\n`)
  if (moved.length > 0) {
    console.log(`${moved.length} rows where the recomputed number differs from the stored one, largest first:`)
    for (const r of moved.slice(0, 40)) console.log(line(r))
    if (moved.length > 40) console.log(`... and ${moved.length - 40} more (all of them are in the out file)`)
    console.log()
  }
  console.log('verdicts:', JSON.stringify(summary.byVerdict))
  console.log('causes:  ', JSON.stringify(summary.byCause))
  console.log(
    `compared ${summary.compared}: lower ${summary.lower}, higher ${summary.higher}, mean delta ${summary.meanDelta?.toFixed(2) ?? 'n/a'}, ` +
      `largest ${summary.maxAbsDelta ?? 'n/a'}, moved 10 points or more: ${summary.movedTenOrMore}`,
  )
  if (outPath) {
    writeFileSync(outPath, JSON.stringify({ now: now?.toISOString() ?? null, summary, results }, null, 2))
    console.log(`\nwrote ${outPath}`)
  }
}

main()
