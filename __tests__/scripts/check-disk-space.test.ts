// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// scripts/check-disk-space.sh: run over SSM on AWS, and by daatan-disk-check.timer every 15 min
// on the GCE VM (Daatan/platform#74), where ALERT_COOLDOWN_SECONDS keeps a full disk from
// alerting on every run.

const SCRIPT = resolve(__dirname, '../../scripts/check-disk-space.sh')

// df: prints a root filesystem at $DF_USE percent.
const DF = `#!/bin/bash
echo "Filesystem 1K-blocks Used Available Use% Mounted on"
echo "/dev/root 40000000 1 1 \${DF_USE}% /"
`
// curl: the EC2 metadata path answers $META (404 with -f, as off EC2, when unset); the Telegram
// call is logged and answers $TG_HTTP.
const CURL = `#!/bin/bash
case "$*" in
  *169.254.169.254*) [ -n "\${META:-}" ] || exit 22; echo "$META" ;;
  *) echo "$*" >> "$STUB_DIR/telegram.log"; printf '%s' "\${TG_HTTP:-200}" ;;
esac
`

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'disk-check-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'bin'))
  for (const [name, body] of [
    ['df', DF],
    ['curl', CURL],
    ['hostname', '#!/bin/bash\necho daatan-prod\n'],
  ]) {
    writeFileSync(join(dir, 'bin', name), body)
    chmodSync(join(dir, 'bin', name), 0o755)
  }
  const run = (env: Record<string, string>) => {
    const r = spawnSync('bash', [SCRIPT, 'production'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        NODE_ENV: 'test',
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        STUB_DIR: dir,
        CHECK_STATE_DIR: join(dir, 'state'),
        TELEGRAM_BOT_TOKEN: 'tok',
        TELEGRAM_CHAT_ID: 'chat',
        ...env,
      },
    })
    return { status: r.status, out: `${r.stdout}${r.stderr}` }
  }
  const sent = () =>
    existsSync(join(dir, 'telegram.log'))
      ? readFileSync(join(dir, 'telegram.log'), 'utf8').split('\n').filter(Boolean)
      : []
  return { dir, run, sent }
}

describe('check-disk-space.sh', () => {
  it('off EC2 the alert names the host, not the metadata error page', () => {
    const { run, sent } = setup()
    expect(run({ DF_USE: '91' }).status).toBe(0)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('<code>daatan-prod</code>')
  })

  it('on EC2 it names the instance id', () => {
    const { run, sent } = setup()
    run({ DF_USE: '91', META: 'i-04ea44d4243d35624' })
    expect(sent()[0]).toContain('<code>i-04ea44d4243d35624</code>')
  })

  it('without a cooldown (AWS) every run alerts, and no state is written', () => {
    const { dir, run, sent } = setup()
    run({ DF_USE: '91' })
    run({ DF_USE: '91' })
    expect(sent()).toHaveLength(2)
    expect(existsSync(join(dir, 'state'))).toBe(false)
  })

  it('with a cooldown: one alert while the disk stays full, a new one after it recovers', () => {
    const { run, sent } = setup()
    const env = { DF_USE: '91', ALERT_COOLDOWN_SECONDS: '21600' }
    run(env)
    const second = run(env)
    expect(second.status).toBe(0)
    expect(second.out).toContain('within the cooldown')
    expect(sent()).toHaveLength(1)
    expect(run({ ...env, DF_USE: '40' }).out).toContain('Disk space OK')
    run(env)
    expect(sent()).toHaveLength(2)
  })

  it('without Telegram credentials it fails, so the unit reports it, and starts no cooldown', () => {
    const { dir, run } = setup()
    const r = run({
      DF_USE: '91',
      ALERT_COOLDOWN_SECONDS: '21600',
      TELEGRAM_BOT_TOKEN: '',
    })
    expect(r.status).toBe(1)
    expect(existsSync(join(dir, 'state', 'disk-alert'))).toBe(false)
  })

  it('an alert Telegram refuses fails the run and starts no cooldown', () => {
    const { dir, run } = setup()
    const r = run({ DF_USE: '91', ALERT_COOLDOWN_SECONDS: '21600', TG_HTTP: '400' })
    expect(r.status).toBe(1)
    expect(r.out).toContain('Telegram did not accept the alert (HTTP 400)')
    expect(existsSync(join(dir, 'state', 'disk-alert'))).toBe(false)
  })
})
