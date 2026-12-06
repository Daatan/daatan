// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GCLOUD_STUB, RECORD_STUB } from './gcloud-stub'

// scripts/strip-snapshot-sources.sh's checks before it touches the database, on GCS
// (DEPLOY_PLATFORM=gcp, Daatan/platform#74) and on S3 (unset). The full run is in the integration
// test; here `docker` and `curl` only record calls, so any database access would show in
// docker.log. `aws` records too, and with AWS_STUB_FAIL=1 fails like a missing instance role.
const AWS_STUB = `#!/bin/bash
echo "$*" >> "$STUB_DIR/aws.log"
[ "\${AWS_STUB_FAIL:-0}" != 1 ] || { echo "An error occurred (AccessDenied)" >&2; exit 255; }
`

const SCRIPT = resolve(__dirname, '../../scripts/strip-snapshot-sources.sh')

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function run(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'strip-gcp-'))
  dirs.push(dir)
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  mkdirSync(join(dir, 'gcs'))
  mkdirSync(join(dir, 'app'))
  writeFileSync(join(dir, 'app', '.env'), 'TELEGRAM_BOT_TOKEN=t\nTELEGRAM_CHAT_ID=noisy\nTELEGRAM_CLEAN_CHAT_ID=clean\n')
  const stubs: Record<string, string> = {
    gcloud: GCLOUD_STUB,
    docker: RECORD_STUB('docker'),
    aws: AWS_STUB,
    curl: RECORD_STUB('curl'),
  }
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  const r = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      NODE_ENV: 'test',
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      STUB_DIR: dir,
      STATE_ROOT: dir,
      STRIP_LOCK_FILE: join(dir, 'lock'),
      DEPLOY_PLATFORM: 'gcp',
      ...env,
    },
  })
  const read = (name: string) => {
    try {
      return readFileSync(join(dir, name), 'utf8')
    } catch {
      return ''
    }
  }
  return {
    ...r,
    out: r.stdout + r.stderr,
    dockerLog: read('docker.log'),
    awsLog: read('aws.log'),
    gcloudLog: read('gcloud.log'),
    curlLog: read('curl.log'),
  }
}

describe('strip-snapshot-sources.sh on GCS: before the database', () => {
  it('refuses an unknown platform', () => {
    const r = run({ DEPLOY_PLATFORM: 'azure' })
    expect(r.out).toContain("DEPLOY_PLATFORM must be aws or gcp, got 'azure'")
    expect(r.status).toBe(1)
    expect(r.gcloudLog + r.awsLog + r.dockerLog).toBe('')
  })

  it('stops before the database when the bucket cannot be listed, and alerts with the journal hint', () => {
    const r = run({ STUB_LIST_FAIL: '1', STRIP_NOTIFY: '1' })
    expect(r.out).toContain(
      'cannot list gs://daatan-prod-backups-654644841675/archive/context-snapshot-sources/ (VM service account, network?)',
    )
    expect(r.status).toBe(1)
    expect(r.dockerLog).toBe('')
    expect(r.awsLog).toBe('')
    expect(r.curlLog).toContain('Snapshot strip FAILED')
    expect(r.curlLog).toContain('Full output: the journal on')
  })

  it('checks access to GCS_BACKUP_BUCKET, not the production bucket, when one is given', () => {
    const r = run({ GCS_BACKUP_BUCKET: 'daatan-staging-backups-654644841675', STUB_LIST_FAIL: '1' })
    expect(r.out).toContain('cannot list gs://daatan-staging-backups-654644841675/archive/context-snapshot-sources/')
    expect(r.gcloudLog).toContain('storage objects list gs://daatan-staging-backups-654644841675/archive/context-snapshot-sources/*')
  })
})

// The box copy changes only with a v* release; the daily APPLY=1 run then takes this path.
describe('strip-snapshot-sources.sh on S3 (DEPLOY_PLATFORM unset): before the database', () => {
  it('checks the S3 archive prefix with aws and never calls gcloud', () => {
    const r = run({ DEPLOY_PLATFORM: '' })
    expect(r.awsLog).toContain(
      's3api list-objects-v2 --bucket daatan-db-backups-272007598366 --prefix archive/context-snapshot-sources/ --max-items 1',
    )
    expect(r.gcloudLog).toBe('')
  })

  it('stops before the database when S3 cannot be listed, and alerts with the SSM hint', () => {
    const r = run({ DEPLOY_PLATFORM: '', AWS_STUB_FAIL: '1', STRIP_NOTIFY: '1' })
    expect(r.out).toContain(
      'cannot list s3://daatan-db-backups-272007598366/archive/context-snapshot-sources/ (instance role, region, network?)',
    )
    expect(r.status).toBe(1)
    expect(r.dockerLog).toBe('')
    expect(r.gcloudLog).toBe('')
    expect(r.curlLog).toContain('Full output: SSM command history, comment "Daily snapshot strip".')
  })
})
