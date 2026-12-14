// @vitest-environment node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Avatar uploads on prod use the local storage driver on a named Docker volume (#2507). Three
// files have to agree for an upload to work: the image creates /data/uploads for the nodejs user,
// the deploy script mounts the volume into every app container it starts (the rollback included),
// and nginx lets a body up to the route's 5 MB limit through (its default is 1 MB).

const ROOT = resolve(__dirname, '../..')
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8')

describe('avatar uploads on a local volume (#2507)', () => {
  it('the image creates /data/uploads owned by nodejs, before switching to that user', () => {
    const dockerfile = read('Dockerfile')
    const mkdir = dockerfile.indexOf('mkdir -p /data/uploads && chown nodejs:nodejs /data/uploads')
    expect(mkdir).toBeGreaterThan(-1)
    expect(mkdir).toBeLessThan(dockerfile.lastIndexOf('USER nodejs'))
  })

  it('every long-running app container gets the uploads volume and the local driver', () => {
    const script = read('scripts/blue-green-deploy.sh')
    expect(script).toContain('STORAGE_ARGS=(-v "${UPLOADS_VOLUME}:/data/uploads")')
    expect(script).toContain('ENV_ARGS+=(-e "STORAGE_DRIVER=${STORAGE_DRIVER:-local}")')

    // `docker run -d` starts the new container and, on a failed health check, the old image again.
    const runs = script.split('docker run -d').slice(1).map((block) => block.split('\n\n')[0])
    expect(runs).toHaveLength(2)
    for (const run of runs) {
      expect(run).toContain('"${STORAGE_ARGS[@]}"')
    }
  })

  it.each(['infra/nginx/nginx-prod-ssl.conf', 'infra/nginx/nginx-staging-ssl.conf'])(
    '%s lets an avatar up to the route limit through',
    (conf) => {
      const text = read(conf)
      const block = text.slice(text.indexOf('location = /api/profile/avatar {'))
      expect(block.length).toBeLessThan(text.length)
      const limit = block.slice(0, block.indexOf('}')).match(/client_max_body_size (\d+)m;/)
      expect(limit).not.toBeNull()
      // MAX_FILE_SIZE in src/app/api/profile/avatar/route.ts is 5 MB; the multipart body is a bit more.
      expect(Number(limit![1])).toBeGreaterThan(5)
    },
  )
})
