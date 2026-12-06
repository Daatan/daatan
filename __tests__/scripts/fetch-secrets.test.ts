// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// scripts/fetch-secrets.sh on Google Cloud (DEPLOY_PLATFORM=gcp, Daatan/platform#74). Before the
// cutover the production VM holds a restored copy of real users while AWS is still production,
// so the real bundle is read only on the box marked live, and the rehearsal bundle must leave the
// outbound keys (mail, Telegram, push, ...) empty. `gcloud` is a stub on PATH that serves
// secrets from files and logs each name it is asked for.

const SCRIPT = resolve(__dirname, '../../scripts/fetch-secrets.sh')

const GCLOUD_STUB = `#!/bin/bash
secret=""; out=""
for a in "$@"; do
  case "$a" in
    --secret=*) secret="\${a#--secret=}" ;;
    --out-file=*) out="\${a#--out-file=}" ;;
  esac
done
echo "$secret" >> "$STUB_DIR/gcloud-calls"
[ -f "$STUB_DIR/secrets/$secret" ] || { echo "NOT_FOUND: $secret" >&2; exit 1; }
cp "$STUB_DIR/secrets/$secret" "$out"
`

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function run(args: string[], opts: { secrets?: Record<string, string>; live?: boolean; env?: Record<string, string>; oldEnv?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'fetch-secrets-'))
  dirs.push(dir)
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  mkdirSync(join(dir, 'secrets'))
  const work = join(dir, 'app')
  mkdirSync(work)
  writeFileSync(join(bin, 'gcloud'), GCLOUD_STUB)
  chmodSync(join(bin, 'gcloud'), 0o755)
  for (const [name, body] of Object.entries(opts.secrets ?? {})) writeFileSync(join(dir, 'secrets', name), body)
  const marker = join(dir, 'gce-live')
  if (opts.live) writeFileSync(marker, '')
  if (opts.oldEnv !== undefined) writeFileSync(join(work, '.env'), opts.oldEnv)
  const r = spawnSync('bash', [SCRIPT, ...args], {
    cwd: work,
    encoding: 'utf8',
    env: {
      NODE_ENV: 'test',
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      STUB_DIR: dir,
      DEPLOY_PLATFORM: 'gcp',
      DAATAN_LIVE_MARKER: marker,
      ...opts.env,
    },
  })
  const calls = existsSync(join(dir, 'gcloud-calls')) ? readFileSync(join(dir, 'gcloud-calls'), 'utf8').trim().split('\n') : []
  const envFile = join(work, '.env')
  return {
    ...r,
    out: r.stdout + r.stderr,
    calls,
    env: existsSync(envFile) ? readFileSync(envFile, 'utf8') : null,
    leftovers: existsSync(join(work, '.env.fetch')) || existsSync(join(work, '.env.fetch.err')),
  }
}

const REHEARSAL_OK = [
  'POSTGRES_PASSWORD=pw',
  'RESEND_API_KEY=',
  'TELEGRAM_BOT_TOKEN=""',
  "VAPID_PRIVATE_KEY=''",
  'OPENROUTER_API_KEY=sk-or-keep',
].join('\n')

describe('fetch-secrets.sh on GCP (platform#74)', () => {
  it('reads daatan-env-staging for staging, as before', () => {
    const r = run(['staging'], { secrets: { 'daatan-env-staging': 'A=1\n' } })
    expect(r.status).toBe(0)
    expect(r.calls).toEqual(['daatan-env-staging'])
    expect(r.env).toBe('A=1\n')
  })

  it('refuses daatan-env-prod without the live marker, before asking Secret Manager', () => {
    const r = run(['production'], { secrets: { 'daatan-env-prod': 'A=1\n' }, oldEnv: 'OLD=1\n' })
    expect(r.status).toBe(1)
    expect(r.out).toContain('Refusing to read daatan-env-prod')
    expect(r.calls).toEqual([])
    expect(r.env).toBe('OLD=1\n')
  })

  it('reads daatan-env-prod on the box marked live', () => {
    const r = run(['production'], { secrets: { 'daatan-env-prod': 'RESEND_API_KEY=re_live\n' }, live: true })
    expect(r.status).toBe(0)
    expect(r.calls).toEqual(['daatan-env-prod'])
    expect(r.env).toBe('RESEND_API_KEY=re_live\n')
  })

  it('reads the secret DAATAN_ENV_SECRET names, and accepts a rehearsal bundle with the outbound keys empty', () => {
    const r = run(['production'], {
      secrets: { 'daatan-env-prod-rehearsal': REHEARSAL_OK },
      env: { DAATAN_ENV_SECRET: 'daatan-env-prod-rehearsal' },
    })
    expect(r.status).toBe(0)
    expect(r.calls).toEqual(['daatan-env-prod-rehearsal'])
    expect(r.env).toBe(REHEARSAL_OK)
    expect(r.out).toContain('no outbound keys')
  })

  it('rejects a rehearsal bundle that sets an outbound key, names the keys but never prints a value, and keeps the old .env', () => {
    const r = run(['production'], {
      secrets: {
        'daatan-env-prod-rehearsal': `${REHEARSAL_OK}\nRESEND_API_KEY=re_secret_value\nGH_ROLLBACK_TOKEN="ghp_secret_value"\n`,
      },
      env: { DAATAN_ENV_SECRET: 'daatan-env-prod-rehearsal' },
      oldEnv: 'OLD=1\n',
    })
    expect(r.status).toBe(1)
    expect(r.out).toContain('RESEND_API_KEY')
    expect(r.out).toContain('GH_ROLLBACK_TOKEN')
    expect(r.out).not.toContain('secret_value')
    expect(r.env).toBe('OLD=1\n')
    expect(r.leftovers).toBe(false)
  })
})
