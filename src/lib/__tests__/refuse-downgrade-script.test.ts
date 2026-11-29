import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// scripts/refuse-downgrade.sh gates every v* deploy three times (daatan#2188, #2304).
const SCRIPT = path.resolve(__dirname, '../../../scripts/refuse-downgrade.sh')

function run(version: string, live: string) {
  const r = spawnSync('bash', [SCRIPT, version, live], { encoding: 'utf8' })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

describe('refuse-downgrade.sh', () => {
  it('refuses a version lower than live, comparing numerically, not as text', () => {
    expect(run('1.84.0', '1.85.0').code).toBe(1)
    expect(run('1.9.0', '1.10.0').code).toBe(1)
    expect(run('1.91.9', '1.91.10').out).toContain('refusing a downgrade')
  })

  it('passes a higher version', () => {
    expect(run('1.85.0', '1.84.0').code).toBe(0)
    expect(run('1.10.0', '1.9.0').code).toBe(0)
    expect(run('2.0.0', '1.99.99').code).toBe(0)
  })

  it('passes an equal version, so re-running the live tag restores it', () => {
    expect(run('1.91.8', '1.91.8').code).toBe(0)
  })

  it('fails open with a warning when the live version is unreadable', () => {
    for (const live of ['', 'unknown', 'null', '1.91']) {
      const r = run('1.0.0', live)
      expect(r.code).toBe(0)
      expect(r.out).toContain('skipping the downgrade check')
    }
  })

  it('rejects a malformed release version outright', () => {
    expect(run('v1.2.3', '1.0.0').code).toBe(2)
    expect(run('', '1.0.0').code).toBe(2)
  })
})
