import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(__dirname, '../..')

function textFiles(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = path.join(dir, e.name)
    if (e.isDirectory()) return textFiles(rel)
    return /\.(md|ya?ml|sh|ts|json)$/.test(e.name) ? [rel] : []
  })
}

// daatan#2408: docker-compose.selfhost.test.yml sat in the repo with nothing using it and
// missed the #2399 build fix its sibling got. A compose file no workflow, script or doc
// names is not maintained by anyone; delete it or say where it is used.
describe('root docker-compose files', () => {
  it('each one is named by a workflow, script, doc or test helper', () => {
    const composeFiles = fs.readdirSync(ROOT).filter((f) => /^docker-compose.*\.ya?ml$/.test(f))
    const sources = [
      ...textFiles('.github'),
      ...textFiles('scripts'),
      ...textFiles('docs'),
      ...textFiles('src/test'),
      ...fs.readdirSync(ROOT).filter((f) => f.endsWith('.md') || f === 'package.json'),
    ].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf-8'))

    expect(composeFiles.length).toBeGreaterThan(0)
    const unreferenced = composeFiles.filter((f) => !sources.some((text) => text.includes(f)))
    expect(unreferenced).toEqual([])
  })
})
