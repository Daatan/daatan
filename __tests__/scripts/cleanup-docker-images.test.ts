// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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

  it('keeps the newest KEEP_COUNT images that were pulled by digest and have no tag', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cleanup-'))
    const images = [1, 2, 3, 4, 5, 6, 7].map((d) => `<none>|2026-12-0${d} 10:00:00 +0000 UTC|id${d}`).join('\n')
    writeFileSync(join(dir, 'docker'), `#!/bin/bash
echo "$*" >> "${dir}/calls"
[ "$1 $2" = "images --digests" ] && printf '%s\\n' "${images}"
exit 0
`)
    chmodSync(join(dir, 'docker'), 0o755)
    try {
      const run = spawnSync('bash', [resolve(__dirname, '../../scripts/cleanup-docker-images.sh'), '3'], {
        env: { ...process.env, IMAGE_REPO: 'registry/app', PATH: `${dir}:${process.env.PATH}` },
        encoding: 'utf8',
      })
      expect(run.status).toBe(0)
      const removed = readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter((c) => c.startsWith('rmi id'))
      expect(removed).toEqual(['rmi id4', 'rmi id3', 'rmi id2', 'rmi id1'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
