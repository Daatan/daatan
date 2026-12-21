// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// scripts/vertex-model-usage.py (Daatan/platform#75): the Vertex AI half of
// model-audit-weekly.yml. It must list what was called, flag what changed, and exit non-zero
// rather than report an empty week when Cloud Monitoring did not really answer.

const SCRIPT = join(resolve(__dirname, '../..'), 'scripts/vertex-model-usage.py')

let dir: string
let n = 0

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'vertex-usage-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const DAY = { startTime: '2026-12-20T17:57:26Z', endTime: '2026-12-21T17:57:26Z' }
const WEEK = { startTime: '2026-12-14T17:57:26Z', endTime: '2026-12-21T17:57:26Z' }

const response = (calls: Record<string, Array<number>>, interval = DAY) => ({
  timeSeries: Object.entries(calls).map(([model, points]) => ({
    resource: { type: 'aiplatform.googleapis.com/PublisherModel', labels: { model_user_id: model } },
    points: points.map((v) => ({ interval, value: { int64Value: String(v) } })),
  })),
})

function file(body: unknown): string {
  n += 1
  const path = join(dir, `${n}.json`)
  writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body))
  return path
}

function run(...projects: Array<[label: string, thisWeek: unknown, lastWeek: unknown]>) {
  const args = projects.flatMap(([label, now, before]) => [label, file(now), file(before)])
  const r = spawnSync('python3', [SCRIPT, ...args], { encoding: 'utf8' })
  const block = (name: string) =>
    (r.stdout.match(new RegExp(`${name}<<VERTEXEOF\\n([\\s\\S]*?)VERTEXEOF`))?.[1] ?? '')
      .split('\n')
      .filter(Boolean)
  return {
    status: r.status,
    stderr: r.stderr.trim(),
    lines: block('vertex_lines'),
    flags: block('vertex_flags'),
    flagCount: r.stdout.match(/^vertex_flag_count=(\d+)$/m)?.[1],
  }
}

describe('vertex-model-usage.py', () => {
  it('lists every called model under its project and adds up all points of a series', () => {
    const r = run(
      ['Oracul', response({ 'gemini-b': [60, 40], 'gemini-a': [100] }), response({ 'gemini-b': [100], 'gemini-a': [90] })],
      ['daatan app', response({ 'gemini-a': [30] }), response({ 'gemini-a': [30] })],
    )
    expect(r.status).toBe(0)
    expect(r.lines).toEqual([
      'Oracul:',
      '  gemini-a: 100 calls',
      '  gemini-b: 100 calls',
      'daatan app:',
      '  gemini-a: 30 calls',
    ])
    expect(r.flags).toEqual([])
    expect(r.flagCount).toBe('0')
  })

  it('flags a model that is new, gone, or moved more than 50%', () => {
    const r = run([
      'Oracul',
      response({ fresh: [500], up: [151], down: [49], steady: [150] }),
      response({ stopped: [500], up: [100], down: [100], steady: [100] }),
    ])
    expect(r.lines).toEqual([
      'Oracul:',
      '  down: 49 calls 📉 51%',
      '  fresh: 500 calls ⚠️ new',
      '  steady: 150 calls',
      '  stopped: 0 calls ⚠️ gone',
      '  up: 151 calls 📈 51%',
    ])
    expect(r.flags).toEqual([
      'down (Oracul): 📉 51% vs last week (100→49)',
      'fresh (Oracul): newly active (500 calls)',
      'stopped (Oracul): no calls (500 last week)',
      'up (Oracul): 📈 51% vs last week (100→151)',
    ])
    expect(r.flagCount).toBe('4')
  })

  it('lists a handful of manual calls without flagging them', () => {
    const r = run(['Oracul', response({ main: [100], tried: [3] }), response({ main: [100], old: [2] })])
    expect(r.lines).toEqual(['Oracul:', '  main: 100 calls', '  tried: 3 calls'])
    expect(r.flagCount).toBe('0')
  })

  it('never prints a plus sign, which a form field turns into a space', () => {
    const r = run(['Oracul', response({ up: [900] }), response({ up: [100] })])
    expect([...r.lines, ...r.flags].join('\n')).not.toContain('+')
  })

  const ok = response({ 'gemini-a': [100] })
  it.each([
    ['an API error', { error: { code: 403, status: 'PERMISSION_DENIED', message: 'x' } }, ok, 'Oracul: Cloud Monitoring answered PERMISSION_DENIED'],
    ['an API error for last week', ok, { error: { code: 500 } }, 'Oracul: Cloud Monitoring answered 500'],
    ['a body that is not JSON', '<html>', ok, 'Oracul: unreadable response (JSONDecodeError)'],
    ['one page of several', { ...ok, nextPageToken: 'x' }, ok, 'Oracul: more than one page of series'],
    ['a week with no call at all', {}, ok, 'Oracul: no Vertex call in the last 7 days'],
    ['one sum for the whole week', response({ 'gemini-a': [100] }, WEEK), ok, 'Oracul: points longer than a day, which overcount'],
  ])('exits 1 and prints no report on %s', (_name, now, before, message) => {
    const r = run(['Oracul', now, before])
    expect(r.status).toBe(1)
    expect(r.stderr).toBe(message)
    expect(r.flagCount).toBeUndefined()
  })
})
