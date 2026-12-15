// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// scripts/check-backup-freshness.sh, which watchdog.yml runs for backup and strip-archive
// freshness: S3 only while PROD_PLATFORM is unset (the AWS era); GCS alone once it is gce
// (Daatan/platform#74), as with ONLY_GCS=1, so the S3 bucket can go (Daatan/platform#76).

const SCRIPT = resolve(__dirname, '../../scripts/check-backup-freshness.sh')
const NOW = Date.parse('2026-12-07T12:00:00Z') / 1000
const S3 = 'daatan-db-backups-272007598366'
const GCS = 'daatan-prod-backups-654644841675'

// aws: answers `s3api list-objects-v2 --query … --output json` with $AWS_JSON, as the CLI prints
// the query result (null for no objects). AWS_FAIL=1 fails as on a denied call.
const AWS = `#!/bin/bash
echo "$*" >> "$STUB_DIR/aws.log"
[ "\${AWS_FAIL:-0}" != 1 ] || { echo "An error occurred (AccessDenied) when calling ListObjectsV2" >&2; exit 254; }
printf '%s\\n' "\${AWS_JSON:-null}"
`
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
  for (const [name, body] of [
    ['aws', AWS],
    ['gcloud', GCLOUD],
  ]) {
    writeFileSync(join(dir, 'bin', name), body)
    chmodSync(join(dir, 'bin', name), 0o755)
  }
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
const s3Json = (h: number, key: string) => JSON.stringify([hoursAgo(h), key])

describe('check-backup-freshness.sh backup, PROD_PLATFORM unset (AWS)', () => {
  it('a backup 3 h old is fresh, and GCS is never asked', () => {
    const r = run('backup', {
      AWS_JSON: s3Json(3, 'backups/20261207T090000Z.sql.gz'),
    })
    expect(r.status).toBe(0)
    expect(r.output).toEqual({ state: 'fresh' })
    expect(r.read('aws.log')).toContain(`--bucket ${S3} --prefix backups/`)
    expect(r.read('aws.log')).toContain('--output json')
    expect(r.read('gcloud.log')).toBe('')
    expect(r.out).toContain('S3 only')
  })

  it('a backup 20 h old is stale, keyed on the object so it alerts once', () => {
    const r = run('backup', {
      AWS_JSON: s3Json(20, 'backups/20261206T160000Z.sql.gz'),
    })
    expect(r.output.state).toBe('stale')
    expect(r.output.alert_key).toBe(`backup-freshness-stale-s3___${S3}_backups_20261206T160000Z.sql.gz`)
    expect(r.output.detail).toBe(`s3://${S3}/backups/20261206T160000Z.sql.gz is 20 h old`)
  })

  it('no backups at all is stale', () => {
    const r = run('backup', { AWS_JSON: 'null' })
    expect(r.output).toMatchObject({
      state: 'stale',
      detail: 'no backup objects found',
    })
    expect(r.out).toContain('age 999 h')
  })

  it('a listing that fails is an error, not stale', () => {
    const r = run('backup', { AWS_FAIL: '1' })
    expect(r.status).toBe(0)
    expect(r.output.state).toBe('error')
    expect(r.output.alert_key).toBe('backup-freshness-error-20261207')
    expect(r.output.detail).toContain(`could not list s3://${S3}/backups/: An error occurred (AccessDenied)`)
  })

  it('a key with no timestamp is an error, not fresh', () => {
    const r = run('backup', {
      AWS_JSON: JSON.stringify([null, 'backups/x.sql.gz']),
    })
    expect(r.output.state).toBe('error')
    expect(r.output.detail).toContain('no timestamp')
  })
})

describe('check-backup-freshness.sh backup, PROD_PLATFORM=gce', () => {
  const GLOB = `gs://${GCS}/backups/*.sql.gz`

  it('lists exactly backups/*.sql.gz on GCS (never incoming/), with update_time', () => {
    const r = run('backup', {
      PROD_PLATFORM: 'gce',
      AWS_JSON: 'null',
      GCS_LIST: `${gcsTime(2)}\tbackups/20261207T100000Z.sql.gz\n`,
    })
    expect(r.read('gcloud.log')).toBe(`storage objects list ${GLOB} --format=value(update_time,name)\n`)
    expect(r.output).toEqual({ state: 'fresh' })
  })

  it('S3 is never asked, so a bucket that is gone does not matter', () => {
    const r = run('backup', {
      PROD_PLATFORM: 'gce',
      AWS_FAIL: '1',
      GCS_LIST: `${gcsTime(2)}\tbackups/20261207T100000Z.sql.gz\n`,
    })
    expect(r.read('aws.log')).toBe('')
    expect(r.output).toEqual({ state: 'fresh' })
    expect(r.out).toContain('GCS only (PROD_PLATFORM=gce or ONLY_GCS=1), S3 not asked')
    expect(r.out).toContain(`Newest backup: gs://${GCS}/backups/20261207T100000Z.sql.gz, age 2 h`)
  })

  it('no backup in GCS is stale, whatever S3 holds', () => {
    const r = run('backup', {
      PROD_PLATFORM: 'gce',
      AWS_JSON: s3Json(5, 'backups/20261207T070000Z.sql.gz'),
      GCS_NOMATCH: '1',
    })
    expect(r.read('aws.log')).toBe('')
    expect(r.output).toMatchObject({ state: 'stale', detail: 'no backup objects found' })
  })

  it('picks the newest GCS object whatever order gcloud lists them in', () => {
    const r = run('backup', {
      PROD_PLATFORM: 'gce',
      AWS_JSON: 'null',
      GCS_LIST: [
        `${gcsTime(30)}\tbackups/a.sql.gz`,
        `${gcsTime(16)}\tbackups/c.sql.gz`,
        `${gcsTime(40)}\tbackups/b.sql.gz`,
      ].join('\n'),
    })
    expect(r.output).toMatchObject({
      state: 'stale',
      detail: `gs://${GCS}/backups/c.sql.gz is 16 h old`,
    })
  })

  it('a newer S3 object does not count', () => {
    const r = run('backup', {
      PROD_PLATFORM: 'gce',
      AWS_JSON: s3Json(1, 'backups/new.sql.gz'),
      GCS_LIST: `${gcsTime(20)}\tbackups/old.sql.gz\n`,
    })
    expect(r.output.state).toBe('stale')
    expect(r.output.detail).toBe(`gs://${GCS}/backups/old.sql.gz is 20 h old`)
  })

  it('a GCS listing that fails is an error, even with a fresh S3', () => {
    const r = run('backup', {
      PROD_PLATFORM: 'gce',
      AWS_JSON: s3Json(1, 'backups/x.sql.gz'),
      GCS_FAIL: '1',
    })
    expect(r.output.state).toBe('error')
    expect(r.output.detail).toContain(`could not list ${GLOB}: ERROR: (gcloud.storage.objects.list) 403`)
  })

  it('an unreadable GCS timestamp is an error', () => {
    const r = run('backup', {
      PROD_PLATFORM: 'gce',
      AWS_JSON: 'null',
      GCS_LIST: 'garbage\tbackups/x.sql.gz\n',
    })
    expect(r.output.state).toBe('error')
    expect(r.output.detail).toContain("unreadable timestamp 'garbage'")
  })
})

describe('check-backup-freshness.sh strip', () => {
  it('reads the strip archive prefix on GCS only once production is on GCE, with a 72 h limit', () => {
    const r = run('strip', {
      PROD_PLATFORM: 'gce',
      GCS_LIST: `${gcsTime(70)}\tarchive/context-snapshot-sources/20261204.jsonl.gz\n`,
    })
    expect(r.read('aws.log')).toBe('')
    expect(r.read('gcloud.log')).toContain(`gs://${GCS}/archive/context-snapshot-sources/*`)
    expect(r.output).toEqual({ state: 'fresh' })
  })

  it('reads the strip archive prefix on S3 while PROD_PLATFORM is unset', () => {
    const r = run('strip', {
      AWS_JSON: s3Json(70, 'archive/context-snapshot-sources/20261204.jsonl.gz'),
    })
    expect(r.read('aws.log')).toContain('--prefix archive/context-snapshot-sources/')
    expect(r.read('gcloud.log')).toBe('')
    expect(r.output).toEqual({ state: 'fresh' })
  })

  it('an archive 3 days old is stale', () => {
    const r = run('strip', {
      AWS_JSON: s3Json(72, 'archive/context-snapshot-sources/20261204.jsonl.gz'),
    })
    expect(r.output.state).toBe('stale')
    expect(r.output.alert_key).toMatch(/^strip-freshness-stale-s3___/)
  })
})

it('refuses an unknown kind', () => {
  const r = run('restore')
  expect(r.status).toBe(2)
  expect(r.out).toContain("usage: check-backup-freshness.sh backup|strip (got 'restore')")
})

// backup.yml with production on GCE (daatan#2466): GCS alone, and S3 never asked.
describe('check-backup-freshness.sh backup, ONLY_GCS=1', () => {
  const GLOB = `gs://${GCS}/backups/*.sql.gz`

  it('a fresh GCS backup is fresh, and S3 is never asked even when it would fail', () => {
    const r = run('backup', {
      ONLY_GCS: '1',
      AWS_FAIL: '1',
      GCS_LIST: `${gcsTime(2)}\tbackups/20261207T100000Z.sql.gz\n`,
    })
    expect(r.status).toBe(0)
    expect(r.output).toEqual({ state: 'fresh' })
    expect(r.read('aws.log')).toBe('')
    expect(r.read('gcloud.log')).toBe(`storage objects list ${GLOB} --format=value(update_time,name)\n`)
    expect(r.out).toContain('S3 not asked')
  })

  it('reads GCS without PROD_PLATFORM', () => {
    const r = run('backup', {
      ONLY_GCS: '1',
      GCS_LIST: `${gcsTime(14)}\tbackups/old.sql.gz\n`,
      MAX_AGE_HOURS: '13',
    })
    expect(r.output).toMatchObject({ state: 'stale', detail: `gs://${GCS}/backups/old.sql.gz is 14 h old` })
  })

  it('a newer S3 object does not count', () => {
    const r = run('backup', {
      ONLY_GCS: '1',
      PROD_PLATFORM: 'gce',
      AWS_JSON: s3Json(1, 'backups/frozen.sql.gz'),
      GCS_LIST: `${gcsTime(20)}\tbackups/new.sql.gz\n`,
    })
    expect(r.output.state).toBe('stale')
    expect(r.output.detail).toBe(`gs://${GCS}/backups/new.sql.gz is 20 h old`)
    expect(r.read('aws.log')).toBe('')
  })

  it('no backup in GCS at all is stale', () => {
    const r = run('backup', { ONLY_GCS: '1', GCS_NOMATCH: '1' })
    expect(r.output).toMatchObject({ state: 'stale', detail: 'no backup objects found' })
  })

  it('a GCS listing that fails is an error', () => {
    const r = run('backup', { ONLY_GCS: '1', GCS_FAIL: '1' })
    expect(r.output.state).toBe('error')
  })

  it('12 h 59 min is fresh at a 13 h limit, 13 h is stale', () => {
    const fresh = run('backup', {
      ONLY_GCS: '1',
      MAX_AGE_HOURS: '13',
      GCS_LIST: `${gcsTime(12 + 59 / 60)}\tbackups/a.sql.gz\n`,
    })
    expect(fresh.output).toEqual({ state: 'fresh' })
    const stale = run('backup', {
      ONLY_GCS: '1',
      MAX_AGE_HOURS: '13',
      GCS_LIST: `${gcsTime(13)}\tbackups/a.sql.gz\n`,
    })
    expect(stale.output.state).toBe('stale')
  })
})

describe('check-backup-freshness.sh bad usage', () => {
  // Empty means the default, as for every other variable here.
  it.each(['abc', '13h', '-1', '0', '013', '1.5'])('refuses MAX_AGE_HOURS=%j', (limit) => {
    const r = run('backup', { ONLY_GCS: '1', MAX_AGE_HOURS: limit, GCS_LIST: `${gcsTime(99)}\tbackups/a.sql.gz\n` })
    expect(r.status).toBe(2)
    expect(r.out).toContain('MAX_AGE_HOURS must be a positive whole number')
    expect(r.read('output')).toBe('')
  })

  it('refuses an ONLY_GCS it does not know', () => {
    const r = run('backup', { ONLY_GCS: 'yes' })
    expect(r.status).toBe(2)
    expect(r.read('gcloud.log')).toBe('')
  })
})
