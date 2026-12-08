// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GCLOUD_STUB, RECORD_STUB } from './gcloud-stub'

// scripts/backup-db.sh's completeness check (daatan#2434). It used to reject any dump under
// half the previous backup; the daily snapshot strip shrank the dump from 7.3 GB to 0.7 GB and
// the 2026-12-02 04:00 backup was thrown away. Now a dump passes when it decompresses to
// pg_dump's closing comment, whatever its size. `docker` and `aws` are stubs on PATH; S3 is a
// directory.

const SCRIPT = resolve(__dirname, '../../scripts/backup-db.sh')

// Shaped like the AWS CLI calls backup-db.sh makes: `s3 ls`, `s3 cp` both ways, `s3 rm`,
// `s3api head-object --key K --query ContentLength`.
const AWS_STUB = `#!/bin/bash
OBJ="$STUB_DIR/s3"
pos=(); key=""
while [ $# -gt 0 ]; do
  case "$1" in
    --key) key="$2"; shift 2 ;;
    --bucket|--query|--output) shift 2 ;;
    --*) shift ;;
    *) pos+=("$1"); shift ;;
  esac
done
case "\${pos[0]} \${pos[1]}" in
  "s3 ls")
    [ -z "\${PREV_BYTES_STUB:-}" ] || echo "2026-12-01 16:00:20 $PREV_BYTES_STUB 20261201T160015Z.sql.gz"
    for f in "$OBJ"/*; do
      if [ -e "$f" ]; then echo "2026-12-02 04:00:20 $(stat -c %s "$f") $(basename "$f")"; fi
    done
    ;;
  "s3 cp")
    if [ "\${pos[2]}" = - ]; then
      f="$OBJ/$(basename "\${pos[3]}")"; cat > "$f"
      # A stored object cut off in transit: the upload "succeeded" but the gzip is short.
      if [ "\${STUB_CORRUPT:-0}" = 1 ]; then truncate -s $(( $(stat -c %s "$f") / 2 )) "$f"; fi
    else
      cat "$OBJ/$(basename "\${pos[2]}")"
    fi
    ;;
  "s3 rm") rm -f "$OBJ/$(basename "\${pos[2]}")" ;;
  "s3api head-object") stat -c %s "$OBJ/$(basename "$key")" ;;
  *) echo "aws stub: unexpected call: \${pos[*]}" >&2; exit 2 ;;
esac
`

// \`docker exec <container> pg_dump ...\`: base64 of DUMP_RANDOM_BYTES random bytes (default
// 800 KB: a ~800 KB gzip, so even half of it clears the 256 KiB floor), then pg_dump 16.13's
// closing lines unless DUMP_COMPLETE=0.
const DOCKER_STUB = `#!/bin/bash
head -c "\${DUMP_RANDOM_BYTES:-800000}" /dev/urandom | base64 -w 76
if [ "\${DUMP_COMPLETE:-1}" = 1 ]; then
  printf -- '--\\n-- PostgreSQL database dump complete\\n--\\n\\n\\\\unrestrict abc123\\n\\n'
fi
`

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function run(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'backup-db-'))
  dirs.push(dir)
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  mkdirSync(join(dir, 's3'))
  writeFileSync(join(bin, 'aws'), AWS_STUB)
  writeFileSync(join(bin, 'docker'), DOCKER_STUB)
  chmodSync(join(bin, 'aws'), 0o755)
  chmodSync(join(bin, 'docker'), 0o755)
  const r = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      NODE_ENV: 'test',
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      STUB_DIR: dir,
      BACKUP_LOCK_FILE: join(dir, 'lock'),
      PREV_BYTES_STUB: '7293394246',
      ...env,
    },
  })
  return { ...r, out: r.stdout + r.stderr, stored: readdirSync(join(dir, 's3')), dir }
}

// The gzip header's XFL byte (offset 8) is 4 when gzip compressed at its fastest level, -1.
const gzipLevelByte = (file: string) => readFileSync(file)[8]

describe('backup-db.sh completeness check (daatan#2434)', () => {
  it('keeps a complete dump far under half the previous backup', () => {
    const r = run({})
    expect(r.out).toContain('expected after a snapshot strip')
    expect(r.out).toContain('Backup completed successfully')
    expect(r.status).toBe(0)
    expect(r.stored).toHaveLength(1)
    // daatan#2495: the fastest level, to spare the CPU the live site shares.
    expect(gzipLevelByte(join(r.dir, 's3', r.stored[0]))).toBe(4)
  })

  it('rejects a dump without pg_dump’s closing comment and removes it', () => {
    const r = run({ DUMP_COMPLETE: '0', PREV_BYTES_STUB: '' })
    expect(r.out).toContain('does not decompress to a complete pg_dump')
    expect(r.out).toContain('Removed incomplete')
    expect(r.status).toBe(1)
    expect(r.stored).toHaveLength(0)
  })

  it('rejects a stored object whose gzip is cut off', () => {
    const r = run({ STUB_CORRUPT: '1', PREV_BYTES_STUB: '' })
    expect(r.out).toContain('does not decompress to a complete pg_dump')
    expect(r.status).toBe(1)
    expect(r.stored).toHaveLength(0)
  })

  it('still rejects a dump under 256 KiB, without reading it back', () => {
    const r = run({ DUMP_RANDOM_BYTES: '1000', PREV_BYTES_STUB: '' })
    expect(r.out).toMatch(/Uploaded dump is \d+ bytes .* treating it as incomplete/)
    expect(r.out).not.toContain('does not decompress')
    expect(r.status).toBe(1)
    expect(r.stored).toHaveLength(0)
  })
})

// DEPLOY_PLATFORM=gcp, the GCE VM (Daatan/platform#74). GCS is a directory (see gcloud-stub.ts);
// `aws` and `curl` stubs only record calls.

function runGcp(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'backup-db-gcp-'))
  dirs.push(dir)
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  mkdirSync(join(dir, 'gcs'))
  mkdirSync(join(dir, 'app'))
  writeFileSync(join(dir, 'app', '.env'), 'TELEGRAM_BOT_TOKEN=t\nTELEGRAM_CHAT_ID=c\n')
  const stubs: Record<string, string> = {
    gcloud: GCLOUD_STUB,
    docker: DOCKER_STUB,
    aws: RECORD_STUB('aws'),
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
      BACKUP_LOCK_FILE: join(dir, 'lock'),
      DEPLOY_PLATFORM: 'gcp',
      PREV_BYTES_STUB: '7293394246',
      ...env,
    },
  })
  const ls = (sub: string) => {
    try {
      return readdirSync(join(dir, 'gcs', sub)).filter((f) => f.endsWith('.sql.gz'))
    } catch {
      return []
    }
  }
  const log = (name: string) => {
    try {
      return readFileSync(join(dir, `${name}.log`), 'utf8')
    } catch {
      return ''
    }
  }
  return {
    ...r,
    out: r.stdout + r.stderr,
    backups: ls('backups'),
    incoming: ls('backups/incoming'),
    gcloudLog: log('gcloud'),
    awsLog: log('aws'),
    curlLog: log('curl'),
    dir,
  }
}

describe('backup-db.sh on GCS (DEPLOY_PLATFORM=gcp)', () => {
  it('writes to incoming/, checks it, then copies it into backups/', () => {
    const r = runGcp({})
    expect(r.out).toContain('Uploaded gs://daatan-prod-backups-654644841675/backups/')
    expect(r.out).toContain('Backup completed successfully')
    expect(r.status).toBe(0)
    expect(r.backups).toHaveLength(1)
    expect(r.incoming).toEqual(r.backups)
    expect(gzipLevelByte(join(r.dir, 'gcs', 'backups', r.backups[0]))).toBe(4)
    expect(r.awsLog).toBe('')
    expect(r.gcloudLog).not.toMatch(/(^|\n)storage rm /)
  })

  it('leaves backups/ untouched when the dump is incomplete, and alerts', () => {
    const r = runGcp({ DUMP_COMPLETE: '0', PREV_BYTES_STUB: '', BACKUP_ALERT_ON_FAILURE: '1' })
    expect(r.out).toContain('does not decompress to a complete pg_dump')
    expect(r.out).toContain('Nothing was added to backups/')
    expect(r.out).not.toContain('Removed')
    expect(r.status).toBe(1)
    expect(r.backups).toHaveLength(0)
    expect(r.incoming).toHaveLength(1)
    expect(r.curlLog).toContain('DB Backup FAILED')
    expect(r.curlLog).toContain('See the journal on')
    expect(r.awsLog).toBe('')
  })

  it('rejects a stored object whose gzip is cut off', () => {
    const r = runGcp({ STUB_CORRUPT: '1', PREV_BYTES_STUB: '' })
    expect(r.out).toContain('does not decompress to a complete pg_dump')
    expect(r.status).toBe(1)
    expect(r.backups).toHaveLength(0)
  })

  it('rejects a dump under 256 KiB', () => {
    const r = runGcp({ DUMP_RANDOM_BYTES: '1000', PREV_BYTES_STUB: '' })
    expect(r.out).toMatch(/Uploaded dump is \d+ bytes .* treating it as incomplete/)
    expect(r.status).toBe(1)
    expect(r.backups).toHaveLength(0)
  })

  it('refuses an unknown platform before dumping anything', () => {
    const r = runGcp({ DEPLOY_PLATFORM: 'azure' })
    expect(r.out).toContain("DEPLOY_PLATFORM must be aws or gcp, got 'azure'")
    expect(r.status).toBe(1)
    expect(r.gcloudLog).toBe('')
  })
})
