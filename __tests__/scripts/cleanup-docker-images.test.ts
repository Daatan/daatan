// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// The script used to fall back to the old AWS image repository (daatan#2570). On a VM that holds
// none of its images that would prune nothing and report success, while the disk filled up.
describe('cleanup-docker-images.sh', () => {
  it('refuses to run without IMAGE_REPO, before it touches docker', () => {
    const { IMAGE_REPO: _unset, ...env } = process.env
    const run = spawnSync('bash', [resolve(__dirname, '../../scripts/cleanup-docker-images.sh')], {
      env: env as NodeJS.ProcessEnv,
      encoding: 'utf8',
    })
    expect(run.status).not.toBe(0)
    expect(run.stderr).toContain('IMAGE_REPO')
    expect(run.stdout).toBe('')
  })
})
