// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// scripts/check-system-health.sh: memory and CPU alerts, and the app's memory-pressure restart.
// Run over SSM on AWS, and by daatan-health-check.timer every 5 min on the GCE VM
// (Daatan/platform#74), where ALERT_COOLDOWN_SECONDS keeps a lasting condition from alerting on
// every run.

const SCRIPT = resolve(__dirname, '../../scripts/check-system-health.sh')

const STUBS: Record<string, string> = {
  nproc: '#!/bin/bash\necho "${CORES:-4}"\n',
  hostname: '#!/bin/bash\necho daatan-prod\n',
  // docker exec answers /api/health with $HEALTH_JSON; restart is logged.
  docker: `#!/bin/bash
case "$1" in
  exec) echo "\${HEALTH_JSON:-{\\"status\\":\\"ok\\"}}" ;;
  restart) echo "$*" >> "$STUB_DIR/docker.log" ;;
esac
`,
  // The EC2 metadata path fails as off EC2; Telegram answers $TG_HTTP, and each call is logged.
  curl: `#!/bin/bash
case "$*" in
  *169.254.169.254*) exit 22 ;;
  *) echo "$*" >> "$STUB_DIR/telegram.log"; printf '%s' "\${TG_HTTP:-200}" ;;
esac
`,
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'health-check-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'bin'))
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(dir, 'bin', name), body)
    chmodSync(join(dir, 'bin', name), 0o755)
  }
  // memPct: share of memory in use; load: the 1-minute load average.
  const run = ({ memPct = '50', load = '1.00', ...env }: Record<string, string> = {}) => {
    const total = 4_000_000
    writeFileSync(
      join(dir, 'meminfo'),
      `MemTotal: ${total} kB\nMemFree: 1 kB\nMemAvailable: ${(total * (100 - Number(memPct))) / 100} kB\n`,
    )
    writeFileSync(join(dir, 'loadavg'), `${load} 0.50 0.40 1/200 1234\n`)
    const r = spawnSync('bash', [SCRIPT, 'production'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        NODE_ENV: 'test',
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        HOME: dir,
        STUB_DIR: dir,
        PROC_MEMINFO: join(dir, 'meminfo'),
        PROC_LOADAVG: join(dir, 'loadavg'),
        CHECK_STATE_DIR: join(dir, 'state'),
        PRESSURE_STATE_FILE: join(dir, 'pressure-count'),
        TELEGRAM_BOT_TOKEN: 'tok',
        TELEGRAM_CHAT_ID: 'chat',
        ...env,
      },
    })
    return { status: r.status, out: `${r.stdout}${r.stderr}` }
  }
  const log = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean) : []
  return {
    dir,
    run,
    sent: () => log('telegram.log'),
    restarts: () => log('docker.log'),
  }
}

describe('check-system-health.sh', () => {
  it('a healthy box: no alert, exit 0', () => {
    const { run, sent } = setup()
    const r = run()
    expect(r.status).toBe(0)
    expect(r.out).toContain('Memory OK')
    expect(r.out).toContain('CPU load OK')
    expect(sent()).toEqual([])
  })

  it('compares the load in awk, fractions included: alerts only above cores × 2', () => {
    const { run, sent } = setup()
    expect(run({ load: '8.00' }).out).toContain('CPU load OK')
    expect(sent()).toEqual([])
    run({ load: '8.01' })
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('High CPU Load')
    expect(sent()[0]).toContain('<code>daatan-prod</code>')
  })

  it('without a cooldown (AWS) every run alerts, and no state is written', () => {
    const { dir, run, sent } = setup()
    run({ memPct: '95' })
    run({ memPct: '95' })
    expect(sent()).toHaveLength(2)
    expect(existsSync(join(dir, 'state'))).toBe(false)
  })

  it('with a cooldown: each kind alerts once while it lasts, and again after it recovers', () => {
    const { run, sent } = setup()
    const high = { memPct: '95', load: '9.00', ALERT_COOLDOWN_SECONDS: '21600' }
    run(high)
    expect(sent()).toHaveLength(2)
    expect(run(high).out).toContain('already alerted within the cooldown')
    expect(sent()).toHaveLength(2)
    run({ ...high, memPct: '50' })
    run(high)
    expect(sent()).toHaveLength(3)
    expect(sent()[2]).toContain('Memory Pressure')
  })

  it('an alert Telegram refuses fails the run and starts no cooldown', () => {
    const { dir, run, sent } = setup()
    const r = run({
      memPct: '95',
      ALERT_COOLDOWN_SECONDS: '21600',
      TG_HTTP: '400',
    })
    expect(r.status).toBe(1)
    expect(r.out).toContain('Telegram did not accept the alert (HTTP 400)')
    expect(existsSync(join(dir, 'state', 'memory-alert'))).toBe(false)
    run({ memPct: '95', ALERT_COOLDOWN_SECONDS: '21600' })
    expect(sent()).toHaveLength(2)
  })

  it('restarts daatan-app on the second memory-pressure reading in a row, not the first', () => {
    const { run, sent, restarts } = setup()
    const pressure = {
      HEALTH_JSON: '{"status":"memory-pressure","version":"1.94.18"}',
    }
    run(pressure)
    expect(restarts()).toEqual([])
    run({ HEALTH_JSON: '{"status":"ok"}' })
    run(pressure)
    expect(restarts()).toEqual([])
    const r = run(pressure)
    expect(r.status).toBe(0)
    expect(restarts()).toEqual(['restart daatan-app'])
    expect(sent()[0]).toContain('Restarted daatan-app')
  })

  it('a degraded (DB) status never restarts the app', () => {
    const { run, restarts } = setup()
    const degraded = { HEALTH_JSON: '{"status":"degraded"}' }
    run(degraded)
    run(degraded)
    expect(restarts()).toEqual([])
  })
})
