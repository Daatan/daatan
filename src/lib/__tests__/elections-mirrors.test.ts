import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import * as chartZoom from '../chart-zoom'
import { DAY_MS } from '../time'

/**
 * elections checks nightly that these files still compute what its own copies do
 * (`scripts/daatan-mirrors.mjs` there). It loads each file alone, with only the Prisma client
 * stubbed, so any other import breaks that check a day after the merge.
 */
const MIRRORED: Record<string, string[]> = {
  'src/lib/chart-zoom.ts': [],
  'src/lib/services/outcome-cutoff.ts': ['@/lib/prisma'],
}

describe('files mirrored in elections', () => {
  it.each(Object.entries(MIRRORED))('%s imports only what elections stubs', (file, allowed) => {
    const source = readFileSync(path.join(process.cwd(), file), 'utf8')
    const imports = [...source.matchAll(/^\s*(?:import|export)\s(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)].map((m) => m[1])
    expect(imports).toEqual(allowed)
  })

  it('exports the DAY_MS the elections case table expects, equal to the shared one', () => {
    expect(chartZoom.DAY_MS).toBe(DAY_MS)
  })
})
