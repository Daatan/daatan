/**
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

/**
 * Phase 4b of blue-green-deploy.sh (the pre-migrate dump), run as written with `docker`
 * stubbed: the script's own lines between the Phase 4b and Phase 5 markers.
 */
const script = readFileSync(path.resolve(__dirname, '../../scripts/blue-green-deploy.sh'), 'utf8')
const start = script.indexOf('# ─── Phase 4b:')
const end = script.indexOf('# ─── Phase 5:')
const phase = script.slice(start, end)

const COMPLETE = '-- PostgreSQL database dump complete'

// `docker run` is `migrate status`; `docker exec` is pg_dump. Random hex does not compress
// below the 256 KiB floor.
const DOCKER_STUB = `#!/bin/bash
case "$1" in
  run) exit "\${STATUS_RC:-1}" ;;
  exec)
    head -c "\${DUMP_RANDOM_BYTES:-1048576}" /dev/urandom | od -An -tx1
    [ -z "$TRUNCATED" ] && echo "${COMPLETE}"
    exit "\${DUMP_RC:-0}" ;;
esac
exit 0
`

let dir: string

function run(env: Record<string, string> = {}) {
  const res = spawnSync('bash', ['-c', `set -e\nSECONDS=0\n${phase}\necho REACHED_PHASE_5`], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}/bin:${process.env.PATH}`,
      DB_CONTAINER: 'db',
      DB_NAME: 'daatan',
      ENVIRONMENT: 'production',
      EXPECTED_VERSION: '1.2.3',
      CONTAINER_NEW: 'daatan-app-new',
      ...env,
    },
  })
  return { status: res.status, out: res.stdout + res.stderr }
}

const dumps = () => {
  try {
    return readdirSync(path.join(dir, 'backups/pre-migrate')).sort()
  } catch {
    return []
  }
}

describe('blue-green-deploy.sh Phase 4b', () => {
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'phase4b-'))
    mkdirSync(path.join(dir, 'bin'))
    writeFileSync(path.join(dir, 'bin/docker'), DOCKER_STUB)
    chmodSync(path.join(dir, 'bin/docker'), 0o755)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('writes a complete gzip -1 dump, then goes on to the migration', () => {
    const { status, out } = run()

    expect(status, out).toBe(0)
    expect(out).toContain('REACHED_PHASE_5')
    const [file, ...rest] = dumps()
    expect(rest).toEqual([])
    expect(file).toMatch(/^production-1\.2\.3-.*\.sql\.gz$/)
    const bytes = readFileSync(path.join(dir, 'backups/pre-migrate', file))
    // XFL byte of the gzip header: 4 = fastest compression.
    expect(bytes[8]).toBe(4)
    expect(gunzipSync(bytes).toString()).toContain(COMPLETE)
  })

  it.each([
    ['pg_dump fails', { DUMP_RC: '1' }, 'pg_dump failed'],
    ['the dump is cut short', { TRUNCATED: '1' }, 'does not decompress to a complete pg_dump'],
    ['the dump is tiny', { DUMP_RANDOM_BYTES: '100' }, 'suspiciously small'],
    ['the database container is missing', { DB_CONTAINER: '' }, 'Database container not found'],
  ])('aborts before the migration and keeps no file when %s', (_name, env, message) => {
    const { status, out } = run(env)

    expect(status).toBe(1)
    expect(out).toContain(message)
    expect(out).not.toContain('REACHED_PHASE_5')
    expect(dumps()).toEqual([])
  })

  it('takes no dump when the schema is up to date', () => {
    const { status, out } = run({ STATUS_RC: '0' })

    expect(status, out).toBe(0)
    expect(dumps()).toEqual([])
  })
})
