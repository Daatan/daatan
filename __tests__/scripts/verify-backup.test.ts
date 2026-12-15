// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { GCLOUD_STUB, RECORD_STUB } from './gcloud-stub'

// scripts/verify-backup.sh: which backup it picks and that it restores exactly that one, on AWS
// (DEPLOY_PLATFORM unset, the EC2 box) and on GCS (DEPLOY_PLATFORM=gcp, the GCE VM,
// Daatan/platform#74). The bucket is a directory under $STUB_DIR (s3/ or gcs/); `docker` is a stub
// that keeps what the restore pipes into psql and reports USERS_STUB users.

const SCRIPT = resolve(__dirname, '../../scripts/verify-backup.sh')

// The two AWS CLI calls verify-backup.sh makes: `s3 ls s3://B/backups/` (direct children only)
// and `s3 cp s3://B/backups/<name> -`. Every call is appended to $STUB_DIR/aws.log.
const AWS_STUB = `#!/bin/bash
echo "$*" >> "$STUB_DIR/aws.log"
pos=()
for a in "$@"; do case "$a" in --*) ;; *) pos+=("$a") ;; esac; done
case "\${pos[0]} \${pos[1]}" in
  "s3 ls")
    for f in "$STUB_DIR"/s3/backups/*.sql.gz; do
      if [ -e "$f" ]; then echo "2026-12-06 16:00:20 $(stat -c %s "$f") $(basename "$f")"; fi
    done
    ;;
  "s3 cp") [ "\${pos[3]}" = - ] && cat "$STUB_DIR/s3/\${pos[2]#s3://*/}" ;;
  *) echo "aws stub: unexpected call: \${pos[*]}" >&2; exit 2 ;;
esac
`

const DOCKER_STUB = `#!/bin/bash
echo "$*" >> "$STUB_DIR/docker.log"
case "$1" in
  inspect) echo pgvector/pgvector:pg16 ;;
  rm) ;;
  run) echo 0123abcd ;;
  logs) echo 'PostgreSQL init process complete; ready for start up.' ;;
  stats) echo '100MiB / 768MiB' ;;
  exec)
    if [ "$2" = -i ]; then cat > "$STUB_DIR/restored.sql"; exit 0; fi
    case "$*" in
      *'FROM users'*) echo " \${USERS_STUB:-42}" ;;
      *'SELECT 1'*) echo 1 ;;
      *pg_roles*) ;;
      *) echo "docker stub: unexpected exec: $*" >&2; exit 2 ;;
    esac
    ;;
  *) echo "docker stub: unexpected call: $*" >&2; exit 2 ;;
esac
`

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

// objects: path under the bucket -> SQL text, stored gzipped in the platform's bucket directory.
function run(
  objects: Record<string, string>,
  env: Record<string, string> = {},
  platform: 'aws' | 'gcp' = 'gcp',
) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-backup-gcp-'))
  dirs.push(dir)
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const bucket = join(dir, platform === 'gcp' ? 'gcs' : 's3')
  mkdirSync(join(bucket, 'backups', 'incoming'), { recursive: true })
  mkdirSync(join(dir, 'app'))
  writeFileSync(join(dir, 'app', '.env'), 'TELEGRAM_BOT_TOKEN=t\nTELEGRAM_CHAT_ID=c\n')
  for (const [key, sql] of Object.entries(objects)) writeFileSync(join(bucket, key), gzipSync(sql))
  const stubs: Record<string, string> = {
    gcloud: platform === 'gcp' ? GCLOUD_STUB : RECORD_STUB('gcloud'),
    docker: DOCKER_STUB,
    aws: platform === 'gcp' ? RECORD_STUB('aws') : AWS_STUB,
    curl: RECORD_STUB('curl'),
  }
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  const r = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    cwd: dir,
    env: {
      NODE_ENV: 'test',
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      STUB_DIR: dir,
      BACKUP_LOCK_FILE: join(dir, 'lock'),
      ...(platform === 'gcp' ? { DEPLOY_PLATFORM: 'gcp' } : {}),
      PREV_BYTES_STUB: '',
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
    restored: read('restored.sql'),
    awsLog: read('aws.log'),
    gcloudLog: read('gcloud.log'),
    curlLog: read('curl.log'),
    runLine: read('docker.log')
      .split('\n')
      .find((l) => l.startsWith('run ')) ?? '',
  }
}

describe('verify-backup.sh on GCS (DEPLOY_PLATFORM=gcp)', () => {
  it('restores the newest checked backup, never one still in incoming/', () => {
    const r = run({
      'backups/20261206T040000Z.sql.gz': '-- older\n',
      'backups/20261206T160000Z.sql.gz': '-- newest checked\n',
      'backups/incoming/20261207T040000Z.sql.gz': '-- not checked yet\n',
    })
    expect(r.out).toContain('Looking for latest backup in gs://daatan-prod-backups-654644841675/backups/')
    expect(r.out).toContain('Latest backup: 20261206T160000Z.sql.gz')
    expect(r.restored).toBe('-- newest checked\n')
    expect(r.out).toContain('Backup verified: 42 users in restored DB (20261206T160000Z.sql.gz)')
    expect(r.status).toBe(0)
    expect(r.awsLog).toBe('')
  })

  // daatan#2495: on the GCE VM the restore shares one sustained vCPU with the live site.
  it('caps the verify container at half a vCPU, with a low CPU weight and lz4 TOAST', () => {
    const r = run({ 'backups/20261206T040000Z.sql.gz': '-- dump\n' })
    expect(r.status).toBe(0)
    expect(r.runLine).toContain('--memory 768m --memory-swap 768m --cpus 0.5 --cpu-shares 64 ')
    expect(r.runLine).toContain('-c default_toast_compression=lz4 ')
    expect(r.out).toContain('memory 768m, cpus 0.5)')
  })

  it('VERIFY_CPUS sets the cap', () => {
    const r = run({ 'backups/20261206T040000Z.sql.gz': '-- dump\n' }, { VERIFY_CPUS: '1' })
    expect(r.status).toBe(0)
    expect(r.runLine).toContain('--cpus 1 ')
  })

  it('alerts when backups/ holds no checked backup', () => {
    const r = run({ 'backups/incoming/20261207T040000Z.sql.gz': '-- not checked yet\n' })
    expect(r.out).toContain('No backup files found in the gcp backup bucket')
    expect(r.status).toBe(1)
    expect(r.curlLog).toContain('No backup files found')
    expect(r.restored).toBe('')
  })

  it('alerts when the restored database has no users', () => {
    const r = run({ 'backups/20261206T160000Z.sql.gz': '-- empty\n' }, { USERS_STUB: '0' })
    expect(r.out).toContain("User count was '0'")
    expect(r.status).toBe(1)
  })
})

// The AWS-era path: nothing runs it since 2026-12-07. It goes with the S3 bucket (Daatan/platform#76).
describe('verify-backup.sh on S3 (DEPLOY_PLATFORM unset)', () => {
  it('restores the newest backup from s3://<bucket>/backups/ and never calls gcloud', () => {
    const r = run(
      {
        'backups/20261206T040000Z.sql.gz': '-- older\n',
        'backups/20261206T160000Z.sql.gz': '-- newest\n',
      },
      {},
      'aws',
    )
    expect(r.out).toContain('Looking for latest backup in s3://daatan-db-backups-272007598366/backups/')
    expect(r.out).toContain('Latest backup: 20261206T160000Z.sql.gz')
    expect(r.restored).toBe('-- newest\n')
    expect(r.out).toContain('Backup verified: 42 users in restored DB (20261206T160000Z.sql.gz)')
    expect(r.status).toBe(0)
    expect(r.awsLog).toContain('s3 cp --no-progress s3://daatan-db-backups-272007598366/backups/20261206T160000Z.sql.gz -')
    expect(r.gcloudLog).toBe('')
  })

  it('alerts when the bucket holds no backup', () => {
    const r = run({}, {}, 'aws')
    expect(r.out).toContain('No backup files found in the aws backup bucket')
    expect(r.status).toBe(1)
    expect(r.curlLog).toContain('No backup files found')
  })
})
