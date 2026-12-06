// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// infra/gcp/prod-deploy-gate.sh: what deploy.yml's "Deploy to Production (GCE)" job may do
// (Daatan/platform#74). The invariant: PROD_PLATFORM=gce goes with the VM in mode active and
// nothing else; before the cutover a tag's standby sync never turns a release red.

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
  it('a tag before the cutover expects standby, leniently', () => {
    const r = gate(['plan'], { EVENT: 'push', PLATFORM: '' })
    expect(r.status).toBe(0)
    expect(r.outputs).toEqual({ expect: 'standby', strict: '0' })
  })

  it('a tag after the cutover expects active, strictly', () => {
    const r = gate(['plan'], { EVENT: 'push', PLATFORM: 'gce' })
    expect(r.status).toBe(0)
    expect(r.outputs).toEqual({ expect: 'active', strict: '1' })
  })

  it.each(['standby', 'rehearsal'])('a gce-%s dispatch before the cutover expects that mode, strictly', (mode) => {
    const r = gate(['plan'], { EVENT: 'workflow_dispatch', TARGET: `gce-${mode}`, PLATFORM: '' })
    expect(r.status).toBe(0)
    expect(r.outputs).toEqual({ expect: mode, strict: '1' })
  })

  it('refuses gce-active before PROD_PLATFORM=gce', () => {
    const r = gate(['plan'], { EVENT: 'workflow_dispatch', TARGET: 'gce-active', PLATFORM: '' })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('needs PROD_PLATFORM=gce')
    expect(r.outputs).toEqual({})
  })

  it('accepts gce-active after the cutover', () => {
    const r = gate(['plan'], { EVENT: 'workflow_dispatch', TARGET: 'gce-active', PLATFORM: 'gce' })
    expect(r.status).toBe(0)
    expect(r.outputs).toEqual({ expect: 'active', strict: '1' })
  })

  it.each(['gce-standby', 'gce-rehearsal'])('refuses %s after the cutover', (target) => {
    const r = gate(['plan'], { EVENT: 'workflow_dispatch', TARGET: target, PLATFORM: 'gce' })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('deploys only in mode active')
  })

  it.each(['ec2', '', 'gce-other'])('refuses a dispatch with target %j', (target) => {
    const r = gate(['plan'], { EVENT: 'workflow_dispatch', TARGET: target, PLATFORM: '' })
    expect(r.status).toBe(1)
    expect(r.outputs).toEqual({})
  })
})

describe('prod-deploy-gate.sh vm', () => {
  it('goes on when the VM is running', () => {
    const r = gate(['vm', 'RUNNING'], { EXPECT: 'active', STRICT: '1' })
    expect(r.status).toBe(0)
    expect(r.outputs).toEqual({ go: '1' })
  })

  it('skips a stopped VM with a warning before the cutover', () => {
    const r = gate(['vm', 'TERMINATED'], { EXPECT: 'standby', STRICT: '0' })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('::warning::')
    expect(r.outputs).toEqual({ go: '0' })
  })

  it('fails on a stopped VM when the run needs it', () => {
    const r = gate(['vm', 'TERMINATED'], { EXPECT: 'active', STRICT: '1' })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('::error::')
    expect(r.outputs).toEqual({})
  })
})

describe('prod-deploy-gate.sh mode', () => {
  it('goes on when the mode is the expected one', () => {
    const r = gate(['mode', 'standby'], { EXPECT: 'standby', STRICT: '0' })
    expect(r.status).toBe(0)
    expect(r.outputs).toEqual({ go: '1' })
  })

  it('skips a VM holding the rehearsal copy on a tag before the cutover', () => {
    const r = gate(['mode', 'rehearsal'], { EXPECT: 'standby', STRICT: '0' })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('::warning::')
    expect(r.outputs).toEqual({ go: '0' })
  })

  it.each([
    ['active', 'standby', '0'],
    ['both', 'standby', '0'],
    ['standby', 'active', '1'],
    ['rehearsal', 'active', '1'],
    ['standby', 'rehearsal', '1'],
    ['', 'standby', '0'],
  ])('fails on mode %j when %s is expected (strict=%s)', (mode, expected, strict) => {
    const r = gate(['mode', mode], { EXPECT: expected, STRICT: strict })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('::error::')
    expect(r.outputs).toEqual({})
  })
})
