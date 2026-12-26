// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// scripts/check-backup-freshness.sh, which watchdog.yml runs for backup and strip-archive
// freshness, and backup.yml for backups: it reads the GCS bucket and nothing else.

const SCRIPT = resolve(__dirname, '../../scripts/check-backup-freshness.sh')
const NOW = Date.parse('2026-12-07T12:00:00Z') / 1000
const GCS = 'daatan-prod-backups-654644841675'

// gcloud: `storage objects list <glob> --format=value(update_time,name)` prints $GCS_LIST.
// GCS_FAIL=1 fails as on a 403; GCS_NOMATCH=1 fails the way gcloud does for an empty glob.
const GCLOUD = `#!/bin/bash
echo "$*" >> "$STUB_DIR/gcloud.log"
[ "\${GCS_FAIL:-0}" != 1 ] || { echo "ERROR: (gcloud.storage.objects.list) 403 Forbidden" >&2; exit 1; }
[ "\${GCS_NOMATCH:-0}" != 1 ] || { echo "ERROR: (gcloud.storage.objects.list) The following URLs matched no objects or files: $3" >&2; exit 1; }
printf '%s' "\${GCS_LIST:-}"
`

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function run(kind: string, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'freshness-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'bin'))
  writeFileSync(join(dir, 'bin', 'gcloud'), GCLOUD)
  chmodSync(join(dir, 'bin', 'gcloud'), 0o755)
  const r = spawnSync('bash', [SCRIPT, kind], {
    encoding: 'utf8',
    env: {
      NODE_ENV: 'test',
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      STUB_DIR: dir,
      GITHUB_OUTPUT: join(dir, 'output'),
      NOW: String(NOW),
      ...env,
    },
  })
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '')
  const output = Object.fromEntries(
    read('output')
      .split('\n')
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
  return { status: r.status, out: `${r.stdout}${r.stderr}`, read, output }
}

const hoursAgo = (h: number) => new Date((NOW - h * 3600) * 1000).toISOString().replace('.000Z', '+00:00')
// gcloud prints update_time as 2026-12-07T04:43:10+0000.
const gcsTime = (h: number) => hoursAgo(h).replace('+00:00', '+0000')

describe('check-backup-freshness.sh backup', () => {
  const GLOB = `gs://${GCS}/backups/*.sql.gz`

  it('lists exactly backups/*.sql.gz on GCS (never incoming/), with update_time', () => {
    const r = run('backup', { GCS_LIST: `${gcsTime(2)}\tbackups/20261207T100000Z.sql.gz\n` })
    expect(r.status).toBe(0)
    expect(r.read('gcloud.log')).toBe(`storage objects list ${GLOB} --format=value(update_time,name)\n`)
    expect(r.output).toEqual({ state: 'fresh' })
    expect(r.out).toContain(`Newest backup: gs://${GCS}/backups/20261207T100000Z.sql.gz, age 2 h`)
  })

  // What watchdog.yml and backup.yml still pass, and an unset PROD_PLATFORM, change nothing.
  it.each<Record<string, string>>([{ PROD_PLATFORM: 'gce' }, { PROD_PLATFORM: '' }, { ONLY_GCS: '1' }])(
    'reads GCS with %j',
    (env) => {
      const r = run('backup', { ...env, GCS_LIST: `${gcsTime(20)}\tbackups/old.sql.gz\n` })
      expect(r.output).toMatchObject({ state: 'stale', detail: `gs://${GCS}/backups/old.sql.gz is 20 h old` })
    },
  )

  it('a stale backup is keyed on the object so it alerts once', () => {
    const r = run('backup', { GCS_LIST: `${gcsTime(20)}\tbackups/old.sql.gz\n` })
    expect(r.output.alert_key).toBe(`backup-freshness-stale-gs___${GCS}_backups_old.sql.gz`)
  })

  it('no backup at all is stale', () => {
    const r = run('backup', { GCS_NOMATCH: '1' })
    expect(r.output).toMatchObject({ state: 'stale', detail: 'no backup objects found' })
    expect(r.out).toContain('age 999 h')
  })

  it('picks the newest object whatever order gcloud lists them in', () => {
    const r = run('backup', {
      GCS_LIST: [
        `${gcsTime(30)}\tbackups/a.sql.gz`,
        `${gcsTime(16)}\tbackups/c.sql.gz`,
        `${gcsTime(40)}\tbackups/b.sql.gz`,
      ].join('\n'),
    })
    expect(r.output).toMatchObject({ state: 'stale', detail: `gs://${GCS}/backups/c.sql.gz is 16 h old` })
  })

  it('a listing that fails is an error, not stale', () => {
    const r = run('backup', { GCS_FAIL: '1' })
    expect(r.status).toBe(0)
    expect(r.output.state).toBe('error')
    expect(r.output.alert_key).toBe('backup-freshness-error-20261207')
    expect(r.output.detail).toContain(`could not list ${GLOB}: ERROR: (gcloud.storage.objects.list) 403`)
  })

  it('an unreadable timestamp is an error, not fresh', () => {
    const r = run('backup', { GCS_LIST: 'garbage\tbackups/x.sql.gz\n' })
    expect(r.output.state).toBe('error')
    expect(r.output.detail).toContain("unreadable timestamp 'garbage'")
  })

  it('12 h 59 min is fresh at a 13 h limit, 13 h is stale', () => {
    const fresh = run('backup', { MAX_AGE_HOURS: '13', GCS_LIST: `${gcsTime(12 + 59 / 60)}\tbackups/a.sql.gz\n` })
    expect(fresh.output).toEqual({ state: 'fresh' })
    const stale = run('backup', { MAX_AGE_HOURS: '13', GCS_LIST: `${gcsTime(13)}\tbackups/a.sql.gz\n` })
    expect(stale.output.state).toBe('stale')
  })
})

describe('check-backup-freshness.sh strip', () => {
  it('reads the strip archive prefix, with a 72 h limit', () => {
    const r = run('strip', { GCS_LIST: `${gcsTime(70)}\tarchive/context-snapshot-sources/20261204.jsonl.gz\n` })
    expect(r.read('gcloud.log')).toContain(`gs://${GCS}/archive/context-snapshot-sources/*`)
    expect(r.output).toEqual({ state: 'fresh' })
  })

  it('an archive 3 days old is stale', () => {
    const r = run('strip', { GCS_LIST: `${gcsTime(72)}\tarchive/context-snapshot-sources/20261204.jsonl.gz\n` })
    expect(r.output.state).toBe('stale')
    expect(r.output.alert_key).toMatch(/^strip-freshness-stale-gs___/)
  })
})

it('refuses an unknown kind', () => {
  const r = run('restore')
  expect(r.status).toBe(2)
  expect(r.out).toContain("usage: check-backup-freshness.sh backup|strip (got 'restore')")
})

describe('check-backup-freshness.sh bad usage', () => {
  // Empty means the default, as for every other variable here.
  it.each(['abc', '13h', '-1', '0', '013', '1.5'])('refuses MAX_AGE_HOURS=%j', (limit) => {
    const r = run('backup', { MAX_AGE_HOURS: limit, GCS_LIST: `${gcsTime(99)}\tbackups/a.sql.gz\n` })
    expect(r.status).toBe(2)
    expect(r.out).toContain('MAX_AGE_HOURS must be a positive whole number')
    expect(r.read('output')).toBe('')
  })
})
