// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// infra/gcp/prod-deploy-gate.sh: what deploy.yml's "Deploy to Production (GCE)" job may do
// (Daatan/platform#74). The invariant: PROD_PLATFORM=gce goes with the VM in mode active and
// nothing else, and a v* tag never goes green without deploying (daatan#2564).

const SCRIPT = resolve(__dirname, '../../infra/gcp/prod-deploy-gate.sh')

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function gate(args: string[], env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'prod-gate-'))
  dirs.push(dir)
  const outFile = join(dir, 'out')
  writeFileSync(outFile, '')
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { NODE_ENV: 'test', PATH: process.env.PATH, GITHUB_OUTPUT: outFile, ...env },
  })
  const outputs = Object.fromEntries(
    readFileSync(outFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('=') as [string, string]),
  )
  return { status: r.status, stdout: r.stdout, outputs }
}

describe('prod-deploy-gate.sh plan', () => {
  it('a tag expects active', () => {
    const r = gate(['plan'], { EVENT: 'push', PLATFORM: 'gce' })
    expect(r.status).toBe(0)
    expect(r.outputs).toEqual({ expect: 'active' })
  })

  it.each(['', 'aws'])('a tag fails while PROD_PLATFORM is %j', (platform) => {
    const r = gate(['plan'], { EVENT: 'push', PLATFORM: platform })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('nothing was deployed')
    expect(r.outputs).toEqual({})
  })

  it.each(['standby', 'rehearsal'])('a gce-%s dispatch with PROD_PLATFORM unset expects that mode', (mode) => {
    const r = gate(['plan'], { EVENT: 'workflow_dispatch', TARGET: `gce-${mode}`, PLATFORM: '' })
    expect(r.status).toBe(0)
    expect(r.outputs).toEqual({ expect: mode })
  })

  it('refuses gce-active while PROD_PLATFORM is unset', () => {
    const r = gate(['plan'], { EVENT: 'workflow_dispatch', TARGET: 'gce-active', PLATFORM: '' })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('needs PROD_PLATFORM=gce')
    expect(r.outputs).toEqual({})
  })

  it('accepts gce-active with PROD_PLATFORM=gce', () => {
    const r = gate(['plan'], { EVENT: 'workflow_dispatch', TARGET: 'gce-active', PLATFORM: 'gce' })
    expect(r.status).toBe(0)
    expect(r.outputs).toEqual({ expect: 'active' })
  })

  it.each(['gce-standby', 'gce-rehearsal'])('refuses %s with PROD_PLATFORM=gce', (target) => {
    const r = gate(['plan'], { EVENT: 'workflow_dispatch', TARGET: target, PLATFORM: 'gce' })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('deploys only in mode active')
  })

  it.each(['ec2', '', 'gce-other'])('refuses a dispatch with target %j', (target) => {
    const r = gate(['plan'], { EVENT: 'workflow_dispatch', TARGET: target, PLATFORM: 'gce' })
    expect(r.status).toBe(1)
    expect(r.outputs).toEqual({})
  })
})

// EXPECT is all deploy.yml passes to these two.
describe('prod-deploy-gate.sh vm', () => {
  it('goes on when the VM is running', () => {
    expect(gate(['vm', 'RUNNING'], { EXPECT: 'active' }).status).toBe(0)
  })

  it.each(['TERMINATED', 'STAGING', ''])('fails on a VM that is %j', (status) => {
    const r = gate(['vm', status], { EXPECT: 'active' })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('::error::')
  })
})

describe('prod-deploy-gate.sh mode', () => {
  it.each(['active', 'standby', 'rehearsal'])('goes on when the mode is the expected %s', (mode) => {
    expect(gate(['mode', mode], { EXPECT: mode }).status).toBe(0)
  })

  it.each([
    ['active', 'standby'],
    ['both', 'standby'],
    ['both', 'active'],
    ['standby', 'active'],
    ['rehearsal', 'active'],
    ['rehearsal', 'standby'],
    ['standby', 'rehearsal'],
    ['', 'active'],
  ])('fails on mode %j when %s is expected', (mode, expected) => {
    const r = gate(['mode', mode], { EXPECT: expected })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('::error::')
  })
})

// The workflows around the gate: nothing here may fall back to "no job ran", which GitHub shows
// as a green run (daatan#2564).
describe('the workflows that deploy and roll back production', () => {
  const workflow = (name: string) =>
    readFileSync(resolve(__dirname, '../../.github/workflows', name), 'utf8')
  const job = (text: string, id: string) => {
    const start = text.indexOf(`\n  ${id}:\n`)
    expect(start).toBeGreaterThan(-1)
    const rest = text.slice(start + 1)
    const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n/)
    return next === -1 ? rest : rest.slice(0, next + 1)
  }

  it('a failed production deploy fails the release', () => {
    expect(job(workflow('deploy.yml'), 'deploy-production-gce')).not.toContain('continue-on-error')
  })

  it('rollback.yml finds the deploy job by the name deploy.yml gives it', () => {
    expect(job(workflow('deploy.yml'), 'deploy-production-gce')).toContain('name: Deploy to Production (GCE)\n')
    expect(workflow('rollback.yml')).toContain('select(.name == "Deploy to Production (GCE)")')
  })

  it('only a production dispatch skips the build, whatever its target', () => {
    const build = job(workflow('deploy.yml'), 'build')
    expect(build).toContain("github.event_name == 'workflow_dispatch' && inputs.environment == 'production'")
    expect(build).not.toContain('inputs.target')
  })

  it('a rollback and a backup check always run a job, with or without PROD_PLATFORM', () => {
    expect(workflow('rollback.yml')).not.toContain('vars.PROD_PLATFORM')
    expect(workflow('backup.yml')).not.toContain('vars.PROD_PLATFORM')
  })

  it.each(['deploy.yml', 'rollback.yml', 'backup.yml', 'watchdog.yml'])('%s has no EC2 or SSM path', (name) => {
    expect(workflow(name)).not.toMatch(/aws (ssm|ec2) /)
  })
})
