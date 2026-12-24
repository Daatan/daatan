import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { alertText, markdown, pinnedImages, summarize } from '../../scripts/image-scan.mjs'

const sha = (c: string) => `@sha256:${c.repeat(64)}`
const vuln = (Severity: string, i: number) => ({
  Severity, PkgName: 'openssl', InstalledVersion: '3.0.1', FixedVersion: '3.0.2', VulnerabilityID: `CVE-${i + 1}`,
})
const report = (...severities: string[]) => ({ Results: [{ Vulnerabilities: severities.map(vuln) }, {}] })

describe('image-scan', () => {
  it('reads pinned images from FROM and image: lines, once each', () => {
    const dockerfile = `FROM node:24${sha('a')} AS builder\nFROM builder AS migrations\nFROM node:24${sha('a')} AS runner\n`
    const compose = `    image: nginx:1${sha('b')}\n    image: daatan-app:latest\n    # image: old:1${sha('c')}\n    image: \${X:-y}:z\n`
    expect(pinnedImages([dockerfile, compose])).toEqual([`nginx:1${sha('b')}`, `node:24${sha('a')}`])
  })

  it('finds the four images the repo runs on', () => {
    const texts = ['Dockerfile', 'docker-compose.prod.yml'].map((f) => readFileSync(f, 'utf8'))
    const names = pinnedImages(texts).map((i: string) => i.split(':')[0])
    expect(names).toEqual(['certbot/certbot', 'nginx', 'node', 'pgvector/pgvector'])
  })

  it('stays quiet on high findings and still reports them', () => {
    const rows = [summarize(`nginx:1${sha('b')}`, report('HIGH', 'HIGH')), summarize(`node:24${sha('a')}`, {})]
    expect(alertText(rows)).toBeNull()
    expect(markdown(rows)).toContain('| `nginx:1` | 0 | 2 |')
  })

  it('counts a CVE once however many packages it affects', () => {
    const twice = { Results: [{ Vulnerabilities: [vuln('CRITICAL', 0), { ...vuln('CRITICAL', 0), PkgName: 'libssl3' }] }] }
    expect(summarize(`nginx:1${sha('b')}`, twice).critical).toHaveLength(1)
  })

  it('alerts on a critical finding with the package and the fix', () => {
    const rows = [summarize(`nginx:1${sha('b')}`, report('CRITICAL', 'HIGH'))]
    expect(alertText(rows)).toContain('nginx:1: 1 critical, e.g. openssl 3.0.1 → 3.0.2 (CVE-1)')
    expect(markdown(rows)).toContain('| `nginx:1` | 1 | 1 |')
  })

  it('alerts when a scan failed instead of reporting it as clean', () => {
    const rows = [{ image: 'nginx:1', error: true }]
    expect(alertText(rows)).toContain('nginx:1: scan failed')
    expect(markdown(rows)).toContain('not scanned')
  })
})
