// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// scripts/openrouter-usage.py (daatan#2269): OpenRouter spend for the cost reports as the
// difference between readings of the key's all-time `usage`, not the period-to-date
// usage_daily/usage_weekly/usage_monthly fields.

const ROOT = resolve(__dirname, '../..')
const SCRIPT = join(ROOT, 'scripts/openrouter-usage.py')

type Reading = { t: string; usage: number }

let dir: string
let n = 0

function run(opts: {
  key: unknown
  ledger?: Reading[]
  now: string
  windows: string[]
  record?: boolean
}): { out: Record<string, string>; ledger: Array<{ t: number; usage: number }> | null } {
  n += 1
  const keyPath = join(dir, `key-${n}.json`)
  const ledgerPath = join(dir, `ledger-${n}.json`)
  writeFileSync(keyPath, typeof opts.key === 'string' ? opts.key : JSON.stringify(opts.key))
  if (opts.ledger) {
    const readings = opts.ledger.map((r) => ({ t: Date.parse(r.t) / 1000, usage: r.usage }))
    writeFileSync(ledgerPath, JSON.stringify({ readings }))
  }
  const args = [SCRIPT, keyPath, ledgerPath, '--now', opts.now, ...opts.windows]
  if (opts.record) args.push('--record')
  const r = spawnSync('python3', args, { encoding: 'utf8' })
  expect(r.stderr).toBe('')
  expect(r.status).toBe(0)
  const out: Record<string, string> = {}
  for (const line of r.stdout.trim().split('\n')) {
    const i = line.indexOf('=')
    out[line.slice(0, i)] = line.slice(i + 1)
  }
  const ledger = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')).readings : null
  return { out, ledger }
}

const key = (usage: unknown, extra: Record<string, unknown> = {}) => ({ data: { usage, ...extra } })

// The daily report's real start times 11-16..11-23 (cron 12:00, GitHub runs it 6-11 h late).
const DAILY: Reading[] = [
  { t: '2026-11-16T21:36:24Z', usage: 40.0 },
  { t: '2026-11-17T20:25:51Z', usage: 41.25 },
  { t: '2026-11-18T19:55:50Z', usage: 42.5 },
  { t: '2026-11-19T19:54:48Z', usage: 44.0 },
  { t: '2026-11-20T19:34:58Z', usage: 45.0 },
  { t: '2026-11-21T18:39:31Z', usage: 46.0 },
  { t: '2026-11-22T18:59:26Z', usage: 47.5 },
]

describe.skipIf(process.platform !== 'linux')('openrouter-usage.py', () => {
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'or-usage-')) })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('reports a full week on a late Monday run, not the Monday-to-date usage_weekly', () => {
    // 11-23's weekly ran at 23:38 UTC and posted usage_weekly: under one day of spend.
    const { out } = run({
      key: key(55.75, { usage_weekly: 1.1, usage_daily: 1.1 }),
      ledger: DAILY,
      now: '2026-11-23T23:38:45Z',
      windows: ['week=7'],
    })
    expect(out.week).toBe('$15.75 over the last 7.1 days (since 2026-11-16 21:36 UTC)')
    expect(out.recorded).toBe('false')
  })

  it('picks the reading nearest the target age, so an extra dispatched reading does not shift it', () => {
    const { out } = run({
      key: key(50),
      ledger: [...DAILY, { t: '2026-11-17T09:00:00Z', usage: 40.5 }],
      now: '2026-11-24T09:30:00Z',
      windows: ['week=7'],
    })
    expect(out.week).toBe('$9.50 over the last 7.0 days (since 2026-11-17 09:00 UTC)')
  })

  it('reports an exact 30-day window for the monthly line', () => {
    const { out } = run({
      key: key(130.4),
      ledger: [
        { t: '2026-11-01T17:50:00Z', usage: 10 },
        { t: '2026-11-02T18:00:00Z', usage: 12 },
        { t: '2026-11-20T18:00:00Z', usage: 80 },
      ],
      now: '2026-12-02T18:00:00Z',
      windows: ['month=30'],
    })
    expect(out.month).toBe('$118.40 over the last 30.0 days (since 2026-11-02 18:00 UTC)')
  })

  it('says n/a, with where the history starts, when no reading is half the window old', () => {
    const { out } = run({
      key: key(50),
      ledger: DAILY.slice(4),
      now: '2026-11-23T20:00:00Z',
      windows: ['week=7', 'month=30'],
    })
    expect(out.week).toBe('n/a: history starts 2026-11-20 19:34 UTC, too short for 7 days')
    expect(out.month).toBe('n/a: history starts 2026-11-20 19:34 UTC, too short for 30 days')
  })

  it('says n/a with no history at all, and the daily run starts one', () => {
    const { out, ledger } = run({
      key: key(47.5),
      now: '2026-11-29T19:30:00Z',
      windows: ['day=1', 'week=7'],
      record: true,
    })
    expect(out.day).toBe('n/a: no earlier reading yet (cost-report.yml keeps the history)')
    expect(out.week).toBe(out.day)
    expect(out.recorded).toBe('true')
    expect(ledger).toEqual([{ t: Date.parse('2026-11-29T19:30:00Z') / 1000, usage: 47.5 }])
  })

  it('labels the daily line in hours, across a run that came late the day before', () => {
    const { out } = run({
      key: key(48.1),
      ledger: [
        ...DAILY.slice(0, 6),
        { t: '2026-11-22T23:20:43Z', usage: 47.9 },
        { t: '2026-11-23T09:00:00Z', usage: 48.0 },
      ],
      now: '2026-11-23T13:40:00Z',
      windows: ['day=1'],
    })
    // 43 h and 14.3 h old are the candidates; 4.7 h is under half a day and never one.
    expect(out.day).toBe('$0.20 over the last 14.3 h (since 2026-11-22 23:20 UTC)')
  })

  it('restarts the history when usage goes down (a new key)', () => {
    const { out, ledger } = run({
      key: key(0.3),
      ledger: DAILY,
      now: '2026-11-23T20:00:00Z',
      windows: ['day=1', 'week=7'],
      record: true,
    })
    expect(out.day).toBe('n/a: usage counter went down (new key?), history restarted')
    expect(out.week).toBe(out.day)
    expect(ledger).toEqual([{ t: Date.parse('2026-11-23T20:00:00Z') / 1000, usage: 0.3 }])
  })

  it.each([
    ['an API error', { error: { code: 401, message: 'User not found.' } }, 'ERROR: User not found.'],
    ['a missing usage figure', key(null, { usage_weekly: 3 }), 'ERROR: response has no usage figure'],
    ['an empty body', '', 'ERROR: unreadable response from OpenRouter'],
  ])('prints ERROR and records nothing on %s', (_, body, text) => {
    const { out, ledger } = run({
      key: body,
      ledger: DAILY,
      now: '2026-11-23T20:00:00Z',
      windows: ['day=1', 'week=7'],
      record: true,
    })
    expect(out.day).toBe(text)
    expect(out.week).toBe(text)
    expect(out.remaining).toBe('ERROR')
    expect(out.recorded).toBe('false')
    expect(ledger).toHaveLength(DAILY.length)
  })

  it('keeps an error message safe for an HTML message sent as a form field', () => {
    const { out } = run({
      key: { error: { message: 'bad <key> & 100% +x' } },
      now: '2026-11-23T20:00:00Z',
      windows: ['week=7'],
    })
    expect(out.week).not.toMatch(/[<>&+%]/)
  })

  it('prunes readings older than 40 days and appends the new one', () => {
    const { ledger } = run({
      key: key(60),
      ledger: [{ t: '2026-10-01T12:00:00Z', usage: 1 }, ...DAILY],
      now: '2026-11-23T20:00:00Z',
      windows: ['day=1'],
      record: true,
    })
    expect(ledger?.map((r) => r.usage)).toEqual([...DAILY.map((r) => r.usage), 60])
  })

  it('formats the key limit', () => {
    expect(run({ key: key(1, { limit_remaining: 1234.5 }), now: '2026-11-23T20:00:00Z', windows: ['day=1'] }).out.remaining)
      .toBe('$1,234.50')
    expect(run({ key: key(1, { limit_remaining: null }), now: '2026-11-23T20:00:00Z', windows: ['day=1'] }).out.remaining)
      .toBe('no limit set')
  })
})

describe('cost report workflows', () => {
  const wf = (name: string) => readFileSync(join(ROOT, '.github/workflows', name), 'utf8')

  it.each(['cost-report.yml', 'cost-report-weekly.yml', 'cost-report-monthly.yml'])(
    '%s reads OpenRouter through the script, not a period-to-date field',
    (name) => {
      const text = wf(name)
      expect(text).toContain('python3 scripts/openrouter-usage.py')
      expect(text).toContain('restore-keys: or-usage-ledger-')
      expect(text).not.toContain("open('/tmp/or_key.json')")
    },
  )

  it('the daily run makes no paid Cost Explorer call and posts nothing', () => {
    expect(wf('cost-report.yml')).not.toMatch(/aws ce |api\.telegram\.org/)
  })

  it('only the daily run writes the history', () => {
    expect(wf('cost-report.yml')).toMatch(/cache\/save@v\d+\n\s+with:\n\s+path: \/tmp\/or-usage-ledger\.json/)
    expect(wf('cost-report.yml')).toContain('--record')
    for (const name of ['cost-report-weekly.yml', 'cost-report-monthly.yml']) {
      expect(wf(name)).not.toContain('cache/save')
      expect(wf(name)).not.toContain('--record')
    }
  })
})
