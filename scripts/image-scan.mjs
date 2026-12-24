// Weekly vulnerability scan of the Docker images this repo pins by digest
// (.github/workflows/image-scan.yml). Dependabot says that a newer image exists; this says
// how urgent it is. Usage: node scripts/image-scan.mjs <alert-file>
// Prints a Markdown report. Writes <alert-file> only when somebody has to act.
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const TRIVY = 'aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36'

/** Digest-pinned images in Dockerfile `FROM` and compose `image:` lines, without repeats. */
export function pinnedImages(texts) {
  const refs = texts.flatMap((t) => [...t.matchAll(/^\s*(?:FROM|image:)\s+["']?([^\s"'$]+@sha256:[0-9a-f]{64})/gm)].map((m) => m[1]))
  return [...new Set(refs)].sort()
}

/** Counts per severity plus the critical findings, from one Trivy JSON report. */
export function summarize(image, report) {
  // Trivy lists a CVE once per affected package; count it once.
  const all = (report.Results ?? []).flatMap((r) => r.Vulnerabilities ?? [])
  const found = [...new Map(all.map((v) => [v.VulnerabilityID, v])).values()]
  const critical = found.filter((v) => v.Severity === 'CRITICAL')
  return { image: image.split('@')[0], critical, high: found.length - critical.length }
}

const fix = (v) => `${v.PkgName} ${v.InstalledVersion} → ${v.FixedVersion} (${v.VulnerabilityID})`

export function markdown(rows) {
  const line = (r) => (r.error ? `| \`${r.image}\` | not scanned | |` : `| \`${r.image}\` | ${r.critical.length} | ${r.high} |`)
  const details = rows.flatMap((r) => (r.critical ?? []).map((v) => `- \`${r.image}\`: ${fix(v)}`))
  return [
    '## Image scan',
    '',
    'System packages with a fix available. Only a critical finding or a failed scan is sent to Telegram.',
    '',
    '| Image | Critical | High |',
    '|---|--:|--:|',
    ...rows.map(line),
    ...(details.length ? ['', '### Critical', '', ...details] : []),
  ].join('\n')
}

/** The Telegram text, or null when nobody has to act. */
export function alertText(rows) {
  const lines = rows.flatMap((r) => {
    if (r.error) return [`${r.image}: scan failed`]
    if (r.critical.length === 0) return []
    return [`${r.image}: ${r.critical.length} critical, e.g. ${fix(r.critical[0])}`]
  })
  return lines.length ? ['🐳 Image scan: action needed', '', ...lines, '', 'Move the pinned image to a newer build.'].join('\n') : null
}

function scan(image) {
  const args = ['run', '--rm', '-v', 'trivy-cache:/root/.cache/trivy', TRIVY, 'image', '--quiet', '--image-src', 'remote',
    '--scanners', 'vuln', '--pkg-types', 'os', '--severity', 'HIGH,CRITICAL', '--ignore-unfixed', '--format', 'json', image]
  const run = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 5 * 60 * 1000 })
  try {
    if (run.status !== 0) throw new Error(run.stderr || `exit ${run.status}`)
    return summarize(image, JSON.parse(run.stdout))
  } catch (e) {
    console.error(`${image}: ${e.message}`)
    return { image: image.split('@')[0], error: true }
  }
}

function main(alertFile) {
  const files = readdirSync('.').filter((f) => f === 'Dockerfile' || /^docker-compose.*\.yml$/.test(f))
  const images = pinnedImages(files.map((f) => readFileSync(f, 'utf8')))
  if (images.length === 0) throw new Error('no digest-pinned image found: the pins or this parser changed')
  const rows = images.map(scan)
  console.log(markdown(rows))
  const alert = alertText(rows)
  if (alert) writeFileSync(alertFile, alert)
  if (rows.some((r) => r.error)) process.exitCode = 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv[2])
