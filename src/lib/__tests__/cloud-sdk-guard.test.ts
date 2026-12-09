// @vitest-environment node
/**
 * Cloud SDKs stay in adapters (Daatan/platform#106; this guard is phase 0, Daatan/platform#107).
 *
 * A cloud SDK may be imported only from a directory named `adapters/` or from a file listed in
 * `cloud-sdk-baseline.txt`, the imports that predate the guard. If a test here fails:
 *
 * - a new import: put the cloud call behind a small port, the SDK in an adapter (`StorageDriver`
 *   in `src/lib/services/storage.ts` is the shape: callers see the interface, env picks the driver);
 * - a stale baseline line: that file no longer imports a cloud SDK, so delete the line.
 *
 * ESLint's `no-restricted-imports` would miss `require()` and `import()`, cannot fail on a stale
 * baseline line, and `infra/` is outside ESLint's reach. news-indexer, retro and elections carry
 * the same guard; keep them in step.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(__dirname, '../../..')
const BASELINE = path.join(root, 'cloud-sdk-baseline.txt')
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const SKIP_DIRS = new Set([
  'node_modules', '__tests__', 'tests', 'generated', 'build', 'dist', 'out', 'coverage', 'android', 'public',
])
// An import statement, `export … from`, `import()` or `require()` naming a cloud SDK.
const IMPORT = new RegExp(
  String.raw`(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"\x60])` +
    String.raw`((?:@aws-sdk|@google-cloud)/[^'"\x60]+|aws-sdk(?:/[^'"\x60]*)?)\1`,
  'g',
)
const COMMENT = /^\s*(?:\/\/|\/\*|\*)/

function cloudImports(source: string): Array<[number, string]> {
  const found: Array<[number, string]> = []
  source.split('\n').forEach((line, i) => {
    if (COMMENT.test(line)) return
    for (const m of line.matchAll(IMPORT)) found.push([i + 1, m[2]])
  })
  return found
}

function sources(dir = root): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...sources(full))
    } else if (SOURCE.test(entry.name) && !TEST_FILE.test(entry.name)) {
      out.push(path.relative(root, full).split(path.sep).join('/'))
    }
  }
  return out.sort()
}

function baseline(): Set<string> {
  return new Set(
    readFileSync(BASELINE, 'utf-8')
      .split('\n')
      .map((line) => line.split('#')[0].trim())
      .filter(Boolean),
  )
}

const inAdapters = (rel: string) => rel.split('/').slice(0, -1).includes('adapters')

function importsByFile(): Map<string, Array<[number, string]>> {
  const out = new Map<string, Array<[number, string]>>()
  for (const rel of sources()) {
    const found = cloudImports(readFileSync(path.join(root, rel), 'utf-8'))
    if (found.length) out.set(rel, found)
  }
  return out
}

describe('cloud SDK guard', () => {
  it('imports a cloud SDK only in adapters/ or a baseline file', () => {
    const allowed = baseline()
    const offenders = [...importsByFile()]
      .filter(([rel]) => !inAdapters(rel) && !allowed.has(rel))
      .flatMap(([rel, found]) => found.map(([line, sdk]) => `${rel}:${line}: ${sdk}`))
    expect(offenders, 'cloud SDK imported outside adapters/ (put it behind a port; see this file)').toEqual([])
  })

  it('keeps no baseline line whose file no longer imports a cloud SDK', () => {
    const importing = importsByFile()
    const stale = [...baseline()].filter((rel) => !importing.has(rel)).sort()
    expect(stale, 'no cloud SDK import any more: delete from cloud-sdk-baseline.txt').toEqual([])
  })

  it('sees every import form', () => {
    const source = [
      "import { S3Client } from '@aws-sdk/client-s3'",
      'import type { Storage } from "@google-cloud/storage"',
      "export * from '@aws-sdk/client-ssm'",
      "import 'aws-sdk'",
      "const { SES } = require('aws-sdk/clients/ses')",
      'const m = await import(`@aws-sdk/client-bedrock-runtime`)',
      '} from \'@google-cloud/bigquery\'',
    ].join('\n')
    expect(cloudImports(source).map(([, sdk]) => sdk)).toEqual([
      '@aws-sdk/client-s3', '@google-cloud/storage', '@aws-sdk/client-ssm', 'aws-sdk',
      'aws-sdk/clients/ses', '@aws-sdk/client-bedrock-runtime', '@google-cloud/bigquery',
    ])
  })

  it('ignores what is not a cloud SDK', () => {
    const source = [
      "// import { S3Client } from '@aws-sdk/client-s3'",
      " * see require('aws-sdk') in the old code",
      "import { mockClient } from 'aws-sdk-client-mock'",
      "const pkg = '@aws-sdk/client-s3'",
      "import { storage } from '@/lib/services/storage'",
    ].join('\n')
    expect(cloudImports(source)).toEqual([])
  })

  it('walks the code, infra/ included, and skips tests', () => {
    const names = sources()
    expect(names).toContain('src/lib/services/storage.ts')
    expect(names).toContain('infra/telegram-alerts/index.mjs')
    expect(names.some((n) => n.includes('__tests__/') || TEST_FILE.test(n))).toBe(false)
    expect(inAdapters('src/lib/adapters/s3.ts')).toBe(true)
    expect(inAdapters('src/lib/adapters.ts')).toBe(false)
  })
})
