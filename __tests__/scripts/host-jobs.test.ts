// @vitest-environment node
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RECORD_STUB } from './gcloud-stub'

// The production GCE VM's scheduled host jobs (Daatan/platform#74): infra/gcp/host-job.sh (what
// each unit runs), job-failed.sh (the OnFailure= alert), install-host-jobs.sh (which keeps the
// timers off unless /etc/daatan/gce-live is there) and the unit files themselves.

const GCP = resolve(__dirname, '../../infra/gcp')
const UNIT_DIR = join(GCP, 'systemd')
const TIMERS = [
  'daatan-backup.timer',
  'daatan-backup-dump.timer',
  'daatan-snapshot-strip.timer',
  'daatan-market-sync.timer',
  'daatan-disk-check.timer',
  'daatan-health-check.timer',
  'daatan-uploads-backup.timer',
]
// daatan-block-metadata.service is not a scheduled job: vm-bootstrap.sh installs it itself.
const units = readdirSync(UNIT_DIR).filter((u) => u !== 'daatan-block-metadata.service').sort()

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  mkdirSync(join(dir, 'bin'))
  return dir
}

function stub(dir: string, name: string, body: string) {
  writeFileSync(join(dir, 'bin', name), body)
  chmodSync(join(dir, 'bin', name), 0o755)
}

function exec(dir: string, script: string, args: string[], env: Record<string, string>) {
  const r = spawnSync('bash', [join(GCP, script), ...args], {
    encoding: 'utf8',
    env: {
      NODE_ENV: 'test',
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      HOME: dir,
      STUB_DIR: dir,
      ...env,
    },
  })
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '')
  return { status: r.status, out: `${r.stdout}${r.stderr}`, read }
}

describe('host-job.sh', () => {
  // Each fake job script logs its environment and where it ran from, then exits FAKE_<NAME>_RC.
  const fake = (name: string, rcVar: string) => `#!/bin/bash
echo "DEPLOY_PLATFORM=$DEPLOY_PLATFORM ALERT=\${BACKUP_ALERT_ON_FAILURE:-} DEADLINE=\${VERIFY_DEADLINE:-} APPLY=\${APPLY:-} NOTIFY=\${STRIP_NOTIFY:-} STATE_ROOT=\${STATE_ROOT:-} SELF=$0 PWD=$PWD" >> "$STUB_DIR/${name}.log"
exit \${${rcVar}:-0}
`
  // curl: logs argv and stdin, answers with a body and CURL_HTTP as -w '\n%{http_code}' would.
  const CURL = `#!/bin/bash
echo "$*" >> "$STUB_DIR/curl.log"
cat >> "$STUB_DIR/curl.stdin"
printf '{"synced":3}\\n%s' "\${CURL_HTTP:-200}"
`
  // The two check scripts: log their argument, cooldown and where they ran from.
  const check = (name: string) => `#!/bin/bash
echo "ARG=$1 COOLDOWN=\${ALERT_COOLDOWN_SECONDS:-} SELF=$0 PWD=$PWD" >> "$STUB_DIR/${name}.log"
exit \${FAKE_CHECK_RC:-0}
`

  function setup(env: string) {
    const dir = tempDir('host-job-')
    mkdirSync(join(dir, 'app', 'scripts'), { recursive: true })
    writeFileSync(join(dir, 'app', '.env'), env)
    writeFileSync(join(dir, 'app', 'scripts', 'backup-db.sh'), fake('backup', 'FAKE_BACKUP_RC'))
    writeFileSync(join(dir, 'app', 'scripts', 'verify-backup.sh'), fake('verify', 'FAKE_VERIFY_RC'))
    writeFileSync(join(dir, 'app', 'scripts', 'strip-snapshot-sources.sh'), fake('strip', 'FAKE_STRIP_RC'))
    writeFileSync(join(dir, 'app', 'scripts', 'check-disk-space.sh'), check('disk'))
    writeFileSync(join(dir, 'app', 'scripts', 'check-system-health.sh'), check('health'))
    stub(dir, 'curl', CURL)
    return dir
  }
  const SECRET = 'cron-secret-value-123'
  const ENV = `TELEGRAM_BOT_TOKEN=t\nBOT_RUNNER_SECRET=${SECRET}\n`

  it('backup: runs backup then verify from private copies, on GCS, with the deadline', () => {
    const dir = setup(ENV)
    const before = Math.floor(Date.now() / 1000)
    const r = exec(dir, 'host-job.sh', ['backup'], { JOB_TIMEOUT: '7200' })
    expect(r.status).toBe(0)
    const backup = r.read('backup.log')
    const verify = r.read('verify.log')
    expect(backup).toContain('DEPLOY_PLATFORM=gcp ALERT=1 ')
    expect(verify).toContain('DEPLOY_PLATFORM=gcp ALERT= ')
    const deadline = Number(/DEADLINE=(\d+)/.exec(verify)![1])
    expect(deadline).toBeGreaterThanOrEqual(before + 7140)
    expect(deadline).toBeLessThanOrEqual(before + 7140 + 5)
    // Ran from a temp copy, which is gone afterwards; the working directory is ~/app.
    const self = /SELF=(\S+)/.exec(backup)![1]
    expect(self).not.toContain('/app/scripts/')
    expect(existsSync(self)).toBe(false)
    expect(backup).toContain(`PWD=${join(dir, 'app')}`)
  })

  it('backup: a failed backup stops the run before verify', () => {
    const dir = setup(ENV)
    const r = exec(dir, 'host-job.sh', ['backup'], { JOB_TIMEOUT: '7200', FAKE_BACKUP_RC: '1' })
    expect(r.status).toBe(1)
    expect(r.read('backup.log')).not.toBe('')
    expect(r.read('verify.log')).toBe('')
  })

  it('backup-dump: runs the backup alone from a private copy, on GCS, with its alert, never verify', () => {
    const dir = setup(ENV)
    const r = exec(dir, 'host-job.sh', ['backup-dump'], {})
    expect(r.status).toBe(0)
    const backup = r.read('backup.log')
    expect(backup).toContain('DEPLOY_PLATFORM=gcp ALERT=1 ')
    expect(r.read('verify.log')).toBe('')
    const self = /SELF=(\S+)/.exec(backup)![1]
    expect(self).not.toContain('/app/scripts/')
    expect(existsSync(self)).toBe(false)
  })

  it('backup-dump: a failed backup fails the job', () => {
    const dir = setup(ENV)
    expect(exec(dir, 'host-job.sh', ['backup-dump'], { FAKE_BACKUP_RC: '1' }).status).toBe(1)
  })

  it('backup: refuses to run without JOB_TIMEOUT', () => {
    const dir = setup(ENV)
    const r = exec(dir, 'host-job.sh', ['backup'], {})
    expect(r.status).toBe(1)
    expect(r.out).toContain('JOB_TIMEOUT is unset')
    expect(r.read('backup.log')).toBe('')
  })

  it('strip: APPLY=1 with alerts, the AWS run state directory, on GCS', () => {
    const dir = setup(ENV)
    const r = exec(dir, 'host-job.sh', ['strip'], {})
    expect(r.status).toBe(0)
    expect(r.read('strip.log')).toContain(
      'DEPLOY_PLATFORM=gcp ALERT= DEADLINE= APPLY=1 NOTIFY=1 STATE_ROOT=/root/strip-runs ',
    )
  })

  it('strip: a failure fails the job', () => {
    const dir = setup(ENV)
    expect(exec(dir, 'host-job.sh', ['strip'], { STATE_ROOT: dir, FAKE_STRIP_RC: '1' }).status).toBe(1)
  })

  it('market-sync: sends the secret on stdin only, to daatan.com, and passes on HTTP 200', () => {
    const dir = setup(ENV)
    const r = exec(dir, 'host-job.sh', ['market-sync'], {})
    expect(r.status).toBe(0)
    const argv = r.read('curl.log')
    expect(argv).toContain('-H @-')
    expect(argv).toContain('https://daatan.com/api/cron/external-market-sync')
    expect(argv).not.toContain(SECRET)
    expect(r.read('curl.stdin')).toBe(`x-cron-secret: ${SECRET}\n`)
    expect(r.out).toContain('HTTP 200')
    expect(r.out).toContain('{"synced":3}')
    expect(r.out).not.toContain(SECRET)
  })

  it('market-sync: any other status fails the job', () => {
    const dir = setup(ENV)
    const r = exec(dir, 'host-job.sh', ['market-sync'], { CURL_HTTP: '500' })
    expect(r.status).toBe(1)
    expect(r.out).toContain('market sync answered HTTP 500')
  })

  it('market-sync: without BOT_RUNNER_SECRET (a rehearsal .env) it fails before curl', () => {
    const dir = setup('TELEGRAM_BOT_TOKEN=\nBOT_RUNNER_SECRET=\n')
    const r = exec(dir, 'host-job.sh', ['market-sync'], {})
    expect(r.status).toBe(1)
    expect(r.out).toContain('BOT_RUNNER_SECRET missing')
    expect(r.read('curl.log')).toBe('')
  })

  it.each([
    ['disk-check', 'disk'],
    ['health-check', 'health'],
  ])('%s: runs the check for production from a private copy, with a 6 h alert cooldown', (job, log) => {
    const dir = setup(ENV)
    const r = exec(dir, 'host-job.sh', [job], {})
    expect(r.status).toBe(0)
    const line = r.read(`${log}.log`)
    expect(line).toContain('ARG=production COOLDOWN=21600 ')
    const self = /SELF=(\S+)/.exec(line)![1]
    expect(self).not.toContain('/app/scripts/')
    expect(existsSync(self)).toBe(false)
    expect(line).toContain(`PWD=${join(dir, 'app')}`)
  })

  it('a failed check fails the job, so OnFailure= alerts', () => {
    const dir = setup(ENV)
    expect(exec(dir, 'host-job.sh', ['disk-check'], { FAKE_CHECK_RC: '1' }).status).toBe(1)
  })

  describe('uploads', () => {
    const BUCKET = 'gs://daatan-prod-backups-654644841675/uploads'
    // gcloud: logs argv; rsync copies nothing; objects list answers with $STUB_DIR/remote.
    const GCLOUD = `#!/bin/bash
echo "$*" >> "$STUB_DIR/gcloud.log"
case "$2 $3" in
  "rsync "*) exit \${FAKE_RSYNC_RC:-0} ;;
  "objects list") cat "$STUB_DIR/remote" 2>/dev/null; exit \${FAKE_LIST_RC:-0} ;;
  *) exit 2 ;;
esac
`
    const DOCKER = `#!/bin/bash
[ -z "\${FAKE_NO_VOLUME:-}" ] || { echo "no such volume" >&2; exit 1; }
echo "$STUB_DIR/volume"
`
    function volume(files: Record<string, string>, remote: string) {
      const dir = setup(ENV)
      stub(dir, 'gcloud', GCLOUD)
      stub(dir, 'docker', DOCKER)
      mkdirSync(join(dir, 'volume', 'avatars', 'u1'), { recursive: true })
      for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, 'volume', name), body)
      writeFileSync(join(dir, 'remote'), remote)
      return dir
    }
    const FILES = { 'avatars/u1/a.webp': 'abc', 'avatars/u1/b.webp': 'defgh' }
    const REMOTE = 'uploads/avatars/u1/a.webp\t3\nuploads/avatars/u1/b.webp\t5\nuploads/avatars/gone/c.webp\t1\n'

    it('copies the volume without ever deleting or overwriting, then checks every file is there', () => {
      const dir = volume(FILES, REMOTE)
      const r = exec(dir, 'host-job.sh', ['uploads'], {})
      expect(r.status).toBe(0)
      const calls = r.read('gcloud.log')
      expect(calls).toContain(`storage rsync --recursive --no-clobber --ignore-symlinks ${join(dir, 'volume')} ${BUCKET}\n`)
      expect(calls).not.toContain('delete')
      expect(r.out).toContain('2 file(s) in the volume, all in ')
    })

    it.each([
      ['a file is missing from the bucket', 'uploads/avatars/u1/a.webp\t3\n'],
      ['a size differs', 'uploads/avatars/u1/a.webp\t3\nuploads/avatars/u1/b.webp\t4\n'],
    ])('fails when %s', (_, remote) => {
      const r = exec(volume(FILES, remote), 'host-job.sh', ['uploads'], {})
      expect(r.status).toBe(1)
      expect(r.out).toContain('uploads/avatars/u1/b.webp')
    })

    it.each([
      ['the volume is empty', {}, 'holds no files'],
      ['there is no volume', { FAKE_NO_VOLUME: '1' }, 'no docker volume daatan-uploads-production'],
    ])('fails without touching the bucket when %s', (_, env, message) => {
      const dir = volume({}, REMOTE)
      const r = exec(dir, 'host-job.sh', ['uploads'], env as Record<string, string>)
      expect(r.status).toBe(1)
      expect(r.out).toContain(message)
      expect(r.read('gcloud.log')).toBe('')
    })

    it('fails when the volume directory is gone', () => {
      const dir = volume({}, REMOTE)
      rmSync(join(dir, 'volume'), { recursive: true })
      const r = exec(dir, 'host-job.sh', ['uploads'], {})
      expect(r.status).toBe(1)
      expect(r.out).toContain('does not exist')
      expect(r.read('gcloud.log')).toBe('')
    })

    it.each(['FAKE_RSYNC_RC', 'FAKE_LIST_RC'])('fails when gcloud fails (%s)', (rc) => {
      expect(exec(volume(FILES, REMOTE), 'host-job.sh', ['uploads'], { [rc]: '1' }).status).toBe(1)
    })
  })

  it('refuses an unknown job', () => {
    const dir = setup(ENV)
    const r = exec(dir, 'host-job.sh', ['restore'], {})
    expect(r.status).toBe(1)
    expect(r.out).toContain(
      "usage: host-job.sh backup|backup-dump|strip|uploads|market-sync|disk-check|health-check (got 'restore')",
    )
  })
})

describe('job-failed.sh', () => {
  const SYSTEMCTL = `#!/bin/bash
[ "$1 $2 $3" = "show -p InvocationID" ] && echo "\${STUB_INVOCATION:-}"
`
  // A journal line with HTML-looking text, as a failing script's output can have.
  const JOURNALCTL = `#!/bin/bash
echo "$*" >> "$STUB_DIR/journalctl.log"
echo "❌ cannot list gs://bucket/archive/ <403 Forbidden>"
echo "exit 1"
`
  const CURL = `#!/bin/bash
printf '%s\\n' "$@" >> "$STUB_DIR/curl.log"
printf '%s' "\${CURL_HTTP:-200}"
`
  function setup(env?: string) {
    const dir = tempDir('job-failed-')
    mkdirSync(join(dir, 'app'))
    if (env !== undefined) writeFileSync(join(dir, 'app', '.env'), env)
    stub(dir, 'systemctl', SYSTEMCTL)
    stub(dir, 'journalctl', JOURNALCTL)
    stub(dir, 'curl', CURL)
    return dir
  }
  const ENV = 'TELEGRAM_BOT_TOKEN=tok\nTELEGRAM_CHAT_ID=noisy\nTELEGRAM_CLEAN_CHAT_ID=clean\n'
  // The cooldown stamps go to the test's own directory, never the machine's /var/tmp.
  const fire = (dir: string, unit: string, env: Record<string, string> = {}) =>
    exec(dir, 'job-failed.sh', [unit], { JOB_FAILED_STATE_DIR: join(dir, 'state'), ...env })

  it("posts the failed run's own journal lines as plain text to the clean channel", () => {
    const dir = setup(ENV)
    const r = fire(dir, 'daatan-backup.service', { STUB_INVOCATION: 'abc123' })
    expect(r.status).toBe(0)
    expect(r.out).toContain('Alert sent to Telegram for daatan-backup.service')
    expect(r.read('journalctl.log')).toContain('_SYSTEMD_INVOCATION_ID=abc123 + INVOCATION_ID=abc123 -n 15')
    const args = r.read('curl.log')
    expect(args).toContain('https://api.telegram.org/bottok/sendMessage')
    expect(args).toContain('chat_id=clean')
    expect(args).toContain('text=🚨 [production] daatan-backup.service FAILED on ')
    expect(args).toContain('<403 Forbidden>')
    expect(args).toContain('Full output: journalctl -u daatan-backup.service on ')
    expect(args).not.toContain('parse_mode')
  })

  it('falls back to the unit journal when systemd has no invocation id', () => {
    const dir = setup(ENV)
    const r = fire(dir, 'daatan-market-sync.service')
    expect(r.read('journalctl.log')).toContain('-u daatan-market-sync.service -n 15')
  })

  it('without credentials (standby, rehearsal) prints the alert and succeeds', () => {
    const dir = setup()
    const r = fire(dir, 'daatan-snapshot-strip.service')
    expect(r.status).toBe(0)
    expect(r.out).toContain('No Telegram credentials')
    expect(r.out).toContain('daatan-snapshot-strip.service FAILED on ')
    expect(r.read('curl.log')).toBe('')
  })

  it('a refused message is printed, and the handler still succeeds', () => {
    const dir = setup(ENV)
    const r = fire(dir, 'daatan-backup.service', { CURL_HTTP: '400' })
    expect(r.status).toBe(0)
    expect(r.out).toContain('Telegram did not accept the alert for daatan-backup.service')
  })

  it('posts once per unit per cooldown; other units and a refused post do not count', () => {
    const dir = setup(ENV)
    const posts = () =>
      readFileSync(join(dir, 'curl.log'), 'utf8')
        .split('\n')
        .filter((l) => l === 'https://api.telegram.org/bottok/sendMessage').length
    fire(dir, 'daatan-health-check.service', { CURL_HTTP: '400' })
    fire(dir, 'daatan-health-check.service')
    expect(posts()).toBe(2)
    const again = fire(dir, 'daatan-health-check.service')
    expect(again.status).toBe(0)
    expect(again.out).toContain('daatan-health-check.service failed again; last alert ')
    expect(again.out).toContain('daatan-health-check.service FAILED on ')
    expect(posts()).toBe(2)
    fire(dir, 'daatan-disk-check.service')
    expect(posts()).toBe(3)
    fire(dir, 'daatan-health-check.service', { JOB_FAILED_COOLDOWN: '0' })
    expect(posts()).toBe(4)
  })
})

describe('install-host-jobs.sh', () => {
  // systemctl: logs every call; a timer reads as enabled and active only with STUB_ON=1.
  const SYSTEMCTL = `#!/bin/bash
echo "$*" >> "$STUB_DIR/systemctl.log"
case "$1" in
  is-enabled | is-active) [ "\${STUB_ON:-0}" = 1 ] ;;
  show) echo "Mon 2026-12-07 16:00:00 UTC" ;;
esac
`
  function setup() {
    const dir = tempDir('install-host-jobs-')
    mkdirSync(join(dir, 'systemd'))
    stub(dir, 'systemctl', SYSTEMCTL)
    return dir
  }
  const run = (dir: string, environment: string, env: Record<string, string> = {}) =>
    exec(dir, 'install-host-jobs.sh', [environment], {
      SYSTEMD_DIR: join(dir, 'systemd'),
      LIVE_MARKER: join(dir, 'gce-live'),
      ...env,
    })
  const calls = (r: ReturnType<typeof run>) => r.read('systemctl.log').split('\n').filter(Boolean)

  it('production without the live marker: installs the units and stops the timers', () => {
    const dir = setup()
    const r = run(dir, 'production')
    expect(r.status).toBe(0)
    expect(readdirSync(join(dir, 'systemd')).sort()).toEqual(units)
    for (const u of units) {
      expect(readFileSync(join(dir, 'systemd', u), 'utf8')).toBe(readFileSync(join(UNIT_DIR, u), 'utf8'))
    }
    expect(calls(r)).toContain('daemon-reload')
    expect(calls(r)).toContain(`disable --now ${TIMERS.join(' ')}`)
    expect(calls(r).filter((c) => c.startsWith('enable'))).toEqual([])
    expect(r.out).toContain('host-job timers installed and off')
  })

  it('production without the marker: fails if a timer is still on afterwards', () => {
    const dir = setup()
    const r = run(dir, 'production', { STUB_ON: '1' })
    expect(r.status).toBe(1)
    expect(r.out).toContain('daatan-backup.timer is still on without')
  })

  it('production with the marker: leaves the timers alone and warns for each one off', () => {
    const dir = setup()
    writeFileSync(join(dir, 'gce-live'), '')
    const r = run(dir, 'production')
    expect(r.status).toBe(0)
    expect(calls(r).filter((c) => c.startsWith('disable') || c.startsWith('enable'))).toEqual([])
    for (const t of TIMERS) expect(r.out).toContain(`${t} is OFF, and production runs here`)
  })

  it('production with the marker and timers on: reports the next run, no reload when unchanged', () => {
    const dir = setup()
    writeFileSync(join(dir, 'gce-live'), '')
    run(dir, 'production', { STUB_ON: '1' })
    rmSync(join(dir, 'systemctl.log'))
    const r = run(dir, 'production', { STUB_ON: '1' })
    expect(r.status).toBe(0)
    expect(calls(r)).not.toContain('daemon-reload')
    expect(r.out).toContain('daatan-backup.timer: next Mon 2026-12-07 16:00:00 UTC')
  })

  it('staging: removes any host-job units, and does nothing when there are none', () => {
    const dir = setup()
    run(dir, 'production')
    writeFileSync(join(dir, 'systemd', 'daatan-staging-stop.timer'), '')
    rmSync(join(dir, 'systemctl.log'))
    const r = run(dir, 'staging')
    expect(r.status).toBe(0)
    expect(readdirSync(join(dir, 'systemd'))).toEqual(['daatan-staging-stop.timer'])
    expect(calls(r)).toEqual([`disable --now ${TIMERS.join(' ')}`, 'daemon-reload'])
    rmSync(join(dir, 'systemctl.log'))
    expect(run(dir, 'staging').status).toBe(0)
    expect(existsSync(join(dir, 'systemctl.log'))).toBe(false)
  })

  it('refuses an unknown environment', () => {
    const dir = setup()
    const r = run(dir, 'prod')
    expect(r.status).toBe(1)
    expect(r.out).toContain("environment must be staging or production (got 'prod')")
  })
})

describe('infra/gcp/systemd unit files', () => {
  const read = (u: string) => readFileSync(join(UNIT_DIR, u), 'utf8')
  const value = (u: string, key: string) => new RegExp(`^${key}=(.*)$`, 'm').exec(read(u))?.[1]
  const services = [
    'daatan-backup.service',
    'daatan-backup-dump.service',
    'daatan-snapshot-strip.service',
    'daatan-market-sync.service',
    'daatan-disk-check.service',
    'daatan-health-check.service',
    'daatan-uploads-backup.service',
  ]

  it('every job alerts on failure through the template that exists here', () => {
    expect(existsSync(join(UNIT_DIR, 'daatan-job-failed@.service'))).toBe(true)
    for (const s of services) expect(value(s, 'OnFailure')).toBe('daatan-job-failed@%n.service')
    expect(value('daatan-job-failed@.service', 'OnFailure')).toBeUndefined()
  })

  it('every job runs as on AWS: HOME, a PATH with snap gcloud, a time limit, no catch-up run', () => {
    for (const s of services) {
      expect(read(s)).toContain('Environment=HOME=/home/ubuntu\n')
      expect(value(s, 'Environment=PATH')).toContain('/snap/bin')
      expect(Number(value(s, 'TimeoutStartSec'))).toBeGreaterThan(0)
    }
    expect(value('daatan-backup.service', 'TimeoutStartSec')).toBe('7200')
    expect(value('daatan-backup.service', 'Environment=JOB_TIMEOUT')).toBe('7200')
    expect(value('daatan-backup-dump.service', 'TimeoutStartSec')).toBe('3600')
    expect(value('daatan-snapshot-strip.service', 'TimeoutStartSec')).toBe('10800')
    for (const t of TIMERS) expect(read(t)).not.toMatch(/^Persistent=/m)
  })

  it('the schedules are the AWS ones; the restore check only at 04:00 (daatan#2495)', () => {
    expect(value('daatan-backup.timer', 'OnCalendar')).toBe('*-*-* 04:00:00 UTC')
    expect(value('daatan-backup-dump.timer', 'OnCalendar')).toBe('*-*-* 16:00:00 UTC')
    expect(value('daatan-backup.service', 'ExecStart')).toMatch(/host-job\.sh backup$/)
    expect(value('daatan-backup-dump.service', 'ExecStart')).toMatch(/host-job\.sh backup-dump$/)
    expect(value('daatan-snapshot-strip.timer', 'OnCalendar')).toBe('*-*-* 10:00:00 UTC')
    expect(value('daatan-market-sync.timer', 'OnCalendar')).toBe('*-*-* *:47:00 UTC')
    expect(value('daatan-uploads-backup.timer', 'OnCalendar')).toBe('*-*-* 02:30:00 UTC')
    expect(value('daatan-uploads-backup.service', 'ExecStart')).toMatch(/host-job\.sh uploads$/)
  })

  it('the backup units and the snapshot strip yield the CPU to the site: low weight, capped (daatan#2495, daatan#2509)', () => {
    for (const s of ['daatan-backup.service', 'daatan-backup-dump.service', 'daatan-snapshot-strip.service']) {
      expect(value(s, 'CPUWeight')).toBe('10')
      expect(value(s, 'CPUQuota')).toBe('50%')
    }
  })

  it('the checks run every 15 and 5 minutes, each through its host-job mode', () => {
    expect(value('daatan-disk-check.timer', 'OnCalendar')).toBe('*-*-* *:00/15:00 UTC')
    expect(value('daatan-health-check.timer', 'OnCalendar')).toBe('*-*-* *:00/5:00 UTC')
    expect(value('daatan-disk-check.service', 'ExecStart')).toMatch(/host-job\.sh disk-check$/)
    expect(value('daatan-health-check.service', 'ExecStart')).toMatch(/host-job\.sh health-check$/)
  })

  const analyze = spawnSync('systemd-analyze', ['--version']).status === 0
  it.skipIf(!analyze)('systemd-analyze reads every unit and calendar without a warning about them', () => {
    const r = spawnSync('systemd-analyze', ['verify', ...units.map((u) => join(UNIT_DIR, u))], {
      encoding: 'utf8',
    })
    // Only lines about these units: a CI runner's systemd also warns about its own units.
    const ours = `${r.stdout}${r.stderr}`
      .split('\n')
      .filter((l) => l.includes(UNIT_DIR) || l.includes('daatan-'))
    expect(ours).toEqual([])
    expect(r.status).toBe(0)
    for (const t of TIMERS) {
      expect(spawnSync('systemd-analyze', ['calendar', value(t, 'OnCalendar')!]).status).toBe(0)
    }
  })
})
