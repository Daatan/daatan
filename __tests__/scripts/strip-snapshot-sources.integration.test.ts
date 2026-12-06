import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { gunzipSync, gzipSync } from 'zlib'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { GCLOUD_STUB, RECORD_STUB } from './gcloud-stub'

/**
 * scripts/strip-snapshot-sources.sh (daatan#2434) against the integration Postgres container,
 * with the archive kept in a temp dir instead of S3. One case runs the GCS path
 * (DEPLOY_PLATFORM=gcp) through a gcloud stub instead.
 */

const ROOT = path.resolve(__dirname, '../..')
const SCRIPT = path.join(ROOT, 'scripts/strip-snapshot-sources.sh')
const CUTOFF = '2026-11-01T12:00:00Z'
const RUN_ID = '20261101T120000Z'
const T = (min: number) => new Date(Date.UTC(2026, 10, 1, 0, min)) // T(720) is the cutoff

let dir: string
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'strip-sources-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function run(env: Record<string, string> = {}) {
  const r = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      APPLY: '1',
      CUTOFF,
      DB_CONTAINER: 'daatan-postgres-test',
      DB_USER: 'daatan_test',
      DB_NAME: 'daatan_test',
      ARCHIVE_DIR: dir,
      STATE_ROOT: dir,
      STRIP_LOCK_FILE: path.join(dir, 'lock'),
      MIN_FREE_GB: '0', // the guard has its own test; the tmpfs size is the host's business
      ...env,
    },
  })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

/**
 * STRIP_NOTIFY=1 as the daily schedule runs it: a HOME whose app/.env names a noisy and a clean
 * chat, and a `curl` on PATH that records each call instead of reaching Telegram.
 */
function notifyEnv() {
  const home = path.join(dir, 'home')
  const bin = path.join(dir, 'bin')
  const log = path.join(dir, 'curl.log')
  mkdirSync(path.join(home, 'app'), { recursive: true })
  mkdirSync(bin)
  writeFileSync(path.join(home, 'app/.env'), 'TELEGRAM_BOT_TOKEN=t\nTELEGRAM_CHAT_ID=noisy\nTELEGRAM_CLEAN_CHAT_ID=clean\n')
  writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\necho '---END---' >> '${log}'\n`)
  chmodSync(path.join(bin, 'curl'), 0o755)
  const sent = () =>
    (existsSync(log) ? readFileSync(log, 'utf8') : '')
      .split('---END---\n')
      .filter(Boolean)
      .map((call) => ({
        chat: call.match(/^chat_id=(.*)$/m)?.[1],
        text: call.slice(call.indexOf('text=') + 'text='.length).trimEnd(),
      }))
  return { env: { STRIP_NOTIFY: '1', HOME: home, PATH: `${bin}:${process.env.PATH}` }, sent }
}

type Src = { url: string; sourceName: string; stance: number; author: null; publishedAt: null }
const src = (url: string, stance = 0.5): Src => ({ url, sourceName: 'x.com', stance, author: null, publishedAt: null })

let seq = 0
async function makePrediction() {
  seq++
  const user = await prisma.user.create({ data: { email: `strip${seq}@example.com`, name: `U${seq}`, rs: 100 } })
  return prisma.prediction.create({
    data: {
      claimText: `Claim ${seq}`,
      authorId: user.id,
      status: 'ACTIVE',
      outcomeType: 'BINARY',
      resolveByDatetime: new Date('2030-01-01'),
      shareToken: `strip-${seq}-${Date.now()}`,
      confidence: 50,
      claimArchetype: 'DIFFUSE',
    } as Parameters<typeof prisma.prediction.create>[0]['data'],
  })
}

async function snap(predictionId: string, at: Date, sources: object[] | null, extra: Record<string, unknown> = {}) {
  return prisma.contextSnapshot.create({
    data: {
      predictionId,
      summary: 's',
      sources: [],
      createdAt: at,
      oracleSnapshot: sources === null ? Prisma.DbNull : { mean: 40, ciLow: 30, ciHigh: 50, sources },
      ...extra,
    } as Parameters<typeof prisma.contextSnapshot.create>[0]['data'],
  })
}

const blobs = async () =>
  new Map(
    (await prisma.contextSnapshot.findMany({ select: { id: true, oracleSnapshot: true } })).map((r) => [r.id, r.oracleSnapshot]),
  )

const mirrors = () =>
  prisma.$queryRaw<unknown[]>`SELECT id, sources_summary::text AS summary, sources_delta::text AS delta,
                                     oracle_mean AS mean, oracle_settled AS settled
                              FROM context_snapshots ORDER BY id`

/** Archive objects the run wrote for one cutoff: `<cutoff>-<written at>.jsonl.gz`. */
const archives = (runId = RUN_ID) => readdirSync(dir).filter((f) => f.startsWith(`${runId}-`) && f.endsWith('.jsonl.gz'))

function archived(): Array<{ id: string; oracle_snapshot: unknown }> {
  const [file, ...more] = archives()
  if (more.length) throw new Error(`more than one archive: ${archives()}`)
  if (!file) return []
  return gunzipSync(readFileSync(path.join(dir, file)))
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

const hasSources = (blob: unknown) => typeof blob === 'object' && blob !== null && 'sources' in blob

/** The functions as one migration left them; `CREATE OR REPLACE` puts them back. */
function triggerFunctions(migration: string) {
  const sql = readFileSync(path.join(ROOT, 'prisma/migrations', migration, 'migration.sql'), 'utf8')
  return ['context_snapshot_mirrors', 'context_snapshot_delta_successor'].map((fn) => {
    const m = sql.match(new RegExp(`CREATE OR REPLACE FUNCTION ${fn}\\(\\)[\\s\\S]*?\\nEND \\$\\$;`))
    if (!m) throw new Error(`${fn} not found in ${migration}`)
    return m[0]
  })
}

describe('strip-snapshot-sources.sh (daatan#2434)', () => {
  it('archives and strips every superseded pool, keeping the newest per forecast and kind', async () => {
    const p1 = await makePrediction()
    const e1 = await snap(p1.id, T(0), [src('a')])
    const e2 = await snap(p1.id, T(1), [src('a'), src('b')])
    const twinA = await snap(p1.id, T(2), [src('a'), src('b'), src('c')])
    const twinB = await snap(p1.id, T(2), [src('a'), src('b'), src('c', 0.9)])
    const c1 = await snap(p1.id, T(1), [src('a')], { kind: 'clock', origin: 'clock' })
    const c2 = await snap(p1.id, T(3), [src('a'), src('b')], { kind: 'clock', origin: 'clock' })

    const p2 = await makePrediction()
    const f1 = await snap(p2.id, T(0), [src('a')])
    const f2 = await snap(p2.id, T(1), [src('b')])
    const after = await snap(p2.id, T(800), [src('c')]) // newest, but after the cutoff

    const p3 = await makePrediction()
    const g1 = await snap(p3.id, T(0), [src('a')]) // newest non-empty pool: kept
    await snap(p3.id, T(1), [])
    await snap(p3.id, T(2), null)

    // A prod-sized blob (~3 MB, one archive line) goes through psql, gzip and sed whole.
    const p4 = await makePrediction()
    const long = (i: number) => ({ ...src(`https://big.example/${i}`), title: 'x'.repeat(1000) })
    const big = await snap(p4.id, T(0), Array.from({ length: 3000 }, (_, i) => long(i)))
    await snap(p4.id, T(1), [src('a')])

    // The twin getLatestOracleSnapshot returns (createdAt desc, id desc) is the one kept.
    const [{ id: keptTwin }] = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM context_snapshots WHERE id IN (${twinA.id}, ${twinB.id}) ORDER BY id DESC LIMIT 1`
    const lostTwin = keptTwin === twinA.id ? twinB.id : twinA.id

    const before = await blobs()
    const mirrorsBefore = await mirrors()

    const { code, out } = run({ BATCH: '2' }) // 7 rows: four batches
    expect(out).toContain('stripped 7 rows; 0 skipped')
    expect(code).toBe(0)

    const stripped = [e1.id, e2.id, lostTwin, c1.id, f1.id, f2.id, big.id]
    const now = await blobs()
    for (const [id, blob] of now) {
      if (stripped.includes(id)) {
        const { sources: _gone, ...rest } = before.get(id) as Record<string, unknown>
        expect(blob).toEqual(rest)
      } else {
        expect(blob).toEqual(before.get(id))
      }
    }
    expect(hasSources(now.get(keptTwin))).toBe(true)
    expect(hasSources(now.get(c2.id))).toBe(true)
    expect(hasSources(now.get(after.id))).toBe(true)
    expect(hasSources(now.get(g1.id))).toBe(true)

    expect(await mirrors()).toEqual(mirrorsBefore)

    const lines = archived()
    expect(lines.map((l) => l.id).sort()).toEqual([...stripped].sort())
    for (const l of lines) expect(l.oracle_snapshot).toEqual(before.get(l.id))

    // Undo: the archived blobs go back, and their mirrors re-derive to the same values.
    const restore = run({ RESTORE: archives()[0], BATCH: '3' }) // 7 lines: three transactions
    expect(restore.out).toContain('restored 7 of 7 rows')
    expect(restore.code).toBe(0)
    expect(await blobs()).toEqual(before)
    expect(await mirrors()).toEqual(mirrorsBefore)
  })

  it('copies each rating prompt’s article entry into matched_source before the pool goes', async () => {
    const p = await makePrediction()
    const old = await snap(p.id, T(0), [src('https://a.example/1', 0.8), src('https://b.example/2')])
    await snap(p.id, T(1), [src('https://b.example/2')])
    const inPool = await prisma.evidencePoolArticle.create({
      data: { predictionId: p.id, url: 'https://a.example/1', urlHash: 'h1', origin: 'news-indexer' },
    })
    const notInPool = await prisma.evidencePoolArticle.create({
      data: { predictionId: p.id, url: 'https://c.example/3', urlHash: 'h3', origin: 'news-indexer' },
    })
    const base = { predictionId: p.id, contextSnapshotId: old.id, messageChatId: '-100' }
    const hit = await prisma.articleRatingPrompt.create({ data: { ...base, evidencePoolArticleId: inPool.id, messageId: 1 } })
    const miss = await prisma.articleRatingPrompt.create({ data: { ...base, evidencePoolArticleId: notInPool.id, messageId: 2 } })

    const { code, out } = run()
    expect(code).toBe(0)
    expect(out).toContain('matched_source filled on 1 prompts (1 have no pool entry for their url)')

    const prompt = (id: string) => prisma.articleRatingPrompt.findUniqueOrThrow({ where: { id } })
    expect((await prompt(hit.id)).matchedSource).toEqual(src('https://a.example/1', 0.8))
    expect((await prompt(miss.id)).matchedSource).toBeNull()
    expect(hasSources((await blobs()).get(old.id))).toBe(false)
  })

  it('writes nothing on a dry run, and a later run with nothing new is a no-op', async () => {
    const p = await makePrediction()
    const s0 = await snap(p.id, T(0), [src('a')])
    await snap(p.id, T(1), [src('b')])
    const before = await blobs()

    const dry = run({ APPLY: '0' })
    expect(dry.code).toBe(0)
    expect(dry.out).toContain('would strip 1 rows')
    expect(await blobs()).toEqual(before)
    expect(archives()).toEqual([])

    expect(run().code).toBe(0)
    expect(hasSources((await blobs()).get(s0.id))).toBe(false)

    const again = run({ CUTOFF: '2026-11-02T00:00:00Z' })
    expect(again.code).toBe(0)
    expect(again.out).toContain('nothing to strip')
    expect(archives('20261102T000000Z')).toEqual([])
  })

  it('refuses an empty RESTORE instead of running a fresh strip', async () => {
    const p = await makePrediction()
    const s0 = await snap(p.id, T(0), [src('a')])
    await snap(p.id, T(1), [src('b')])

    const { code, out } = run({ RESTORE: '' })
    expect(code).not.toBe(0)
    expect(out).toContain('RESTORE is set but empty')
    expect(hasSources((await blobs()).get(s0.id))).toBe(true)
    expect(archives()).toEqual([])
  })

  it('skips a row whose blob changed after it was archived', async () => {
    const p = await makePrediction()
    const s0 = await snap(p.id, T(0), [src('a')])
    await snap(p.id, T(1), [src('b')])
    // A run that archived s0 with a different blob than it now has.
    mkdirSync(path.join(dir, RUN_ID))
    writeFileSync(path.join(dir, RUN_ID, 'strip.tsv'), `${s0.id}\t${'0'.repeat(32)}\n`)
    writeFileSync(path.join(dir, RUN_ID, 'archive.verified'), '')

    const { code, out } = run()
    expect(code).toBe(0)
    expect(out).toContain('stripped 0 rows; 1 skipped')
    expect(hasSources((await blobs()).get(s0.id))).toBe(true)
  })

  it('rolls a batch back when the mirrors move inside it', async () => {
    const p = await makePrediction()
    const s0 = await snap(p.id, T(0), [src('a')])
    await snap(p.id, T(1), [src('b')])
    // Runs after context_snapshot_mirrors (triggers fire in name order) and moves a mirror.
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION test_bump_mean() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.oracle_mean := coalesce(NEW.oracle_mean, 0) + 1; RETURN NEW; END $$`)
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER zz_test_bump_mean BEFORE UPDATE ON context_snapshots
      FOR EACH ROW EXECUTE FUNCTION test_bump_mean()`)
    try {
      const { code, out } = run()
      expect(code).not.toBe(0)
      expect(out).toContain('the mirrors changed inside the transaction; rolled back')
      expect(hasSources((await blobs()).get(s0.id))).toBe(true)
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER zz_test_bump_mean ON context_snapshots')
      await prisma.$executeRawUnsafe('DROP FUNCTION test_bump_mean()')
    }
  })

  // 2026-12-01 on prod: the archive query's ORDER BY made Postgres build every blob as text and
  // sort them in pgsql_tmp, which filled the disk. Here any sort or buffering of these blobs
  // spills past a 1 MB temp_file_limit, so the archive passes only if nothing ever does.
  it('archives blobs bigger than work_mem without temp files', async () => {
    const p = await makePrediction()
    const long = (i: number) => ({ ...src(`https://big.example/${i}`), title: 'x'.repeat(1000) })
    await snap(p.id, T(0), Array.from({ length: 2000 }, (_, i) => long(i)))
    await snap(p.id, T(1), Array.from({ length: 2000 }, (_, i) => long(i + 5000)))
    await snap(p.id, T(2), [src('a')])
    const before = await blobs()

    await prisma.$executeRawUnsafe(`ALTER DATABASE daatan_test SET work_mem = '64kB'`)
    await prisma.$executeRawUnsafe(`ALTER DATABASE daatan_test SET temp_file_limit = '1MB'`)
    try {
      const strip = run({ BATCH: '2', TEMP_FILE_LIMIT: '1MB' })
      expect(strip.out).toContain('stripped 2 rows; 0 skipped')
      expect(strip.code).toBe(0)
      expect(archived()).toHaveLength(2)

      // Restoring a blob runs the mirror trigger, whose jsonb_array_elements over its sources
      // spills that one blob's array: bounded by the largest blob, not by the run.
      const restore = run({ RESTORE: archives()[0], BATCH: '1', TEMP_FILE_LIMIT: '16MB' })
      expect(restore.out).toContain('restored 2 of 2 rows')
      expect(restore.code).toBe(0)
      expect(await blobs()).toEqual(before)
    } finally {
      await prisma.$executeRawUnsafe(`ALTER DATABASE daatan_test RESET work_mem`)
      await prisma.$executeRawUnsafe(`ALTER DATABASE daatan_test RESET temp_file_limit`)
    }
  })

  it('stops a restore at the first failed chunk, keeping the chunks before it', async () => {
    const p = await makePrediction()
    for (let i = 0; i < 4; i++) await snap(p.id, T(i), [src(`s${i}`)])
    await snap(p.id, T(10), [src('newest')])
    expect(run().code).toBe(0)

    const lines = gunzipSync(readFileSync(path.join(dir, archives()[0]))).toString('utf8').split('\n').filter(Boolean)
    expect(lines).toHaveLength(4)
    const ids = lines.map((l) => (JSON.parse(l) as { id: string }).id)
    const broken = `${RUN_ID}-20990101T000000Z.jsonl.gz`
    writeFileSync(path.join(dir, broken), gzipSync([lines[0], lines[1], '{"id": broken', lines[2], lines[3], ''].join('\n')))

    const { code, out } = run({ RESTORE: broken, BATCH: '2' }) // [0 1] [bad 2] [3]
    expect(code).not.toBe(0)
    expect(out).toContain('restore stopped at a failed chunk, after restoring 2 rows')
    const now = await blobs()
    expect(ids.map((id) => hasSources(now.get(id)))).toEqual([true, true, false, false])
  })

  it('stops before archiving when Postgres is short of disk', async () => {
    const p = await makePrediction()
    const s0 = await snap(p.id, T(0), [src('a')])
    await snap(p.id, T(1), [src('b')])

    const { code, out } = run({ MIN_FREE_GB: '1000000' })
    expect(code).not.toBe(0)
    expect(out).toContain('GB free for Postgres (MIN_FREE_GB=1000000); stopping')
    expect(hasSources((await blobs()).get(s0.id))).toBe(true)
    expect(archives()).toEqual([])
  })

  it('with STRIP_NOTIFY=1, posts one line to the noisy channel when a run finishes', async () => {
    const p = await makePrediction()
    await snap(p.id, T(0), [src('a')])
    await snap(p.id, T(1), [src('b')])
    const n = notifyEnv()

    const { code, out } = run(n.env)
    expect(code, out).toBe(0)
    const [msg, ...more] = n.sent()
    expect(more).toEqual([])
    expect(msg.chat).toBe('noisy')
    expect(msg.text).toContain('🧹 Snapshot strip: 1 rows archived and stripped, 0 skipped')
    expect(msg.text).toContain(archives()[0])

    const again = run({ ...n.env, CUTOFF: '2026-11-02T00:00:00Z' })
    expect(again.code).toBe(0)
    expect(n.sent()[1]).toMatchObject({ chat: 'noisy' })
    expect(n.sent()[1].text).toContain('nothing new before 2026-11-02T00:00:00Z')
  })

  it('with STRIP_NOTIFY=1, a failure posts its reason to the clean channel', async () => {
    const p = await makePrediction()
    await snap(p.id, T(0), [src('a')])
    await snap(p.id, T(1), [src('b')])
    const n = notifyEnv()

    const { code } = run({ ...n.env, MIN_FREE_GB: '1000000' })
    expect(code).not.toBe(0)
    const [msg, ...more] = n.sent()
    expect(more).toEqual([])
    expect(msg.chat).toBe('clean')
    expect(msg.text).toContain('Snapshot strip FAILED (exit 1, cutoff 2026-11-01T12:00:00Z)')
    expect(msg.text).toContain('GB free for Postgres (MIN_FREE_GB=1000000); stopping')
  })

  it('skips on a held lock by hand, but fails and alerts on the schedule', async () => {
    const p = await makePrediction()
    const s0 = await snap(p.id, T(0), [src('a')])
    await snap(p.id, T(1), [src('b')])
    const n = notifyEnv()
    // flock(1) holds the lock while the script runs; -o keeps its descriptor from the script.
    const held = (env: Record<string, string>) => {
      const r = spawnSync('flock', ['-o', path.join(dir, 'lock'), 'bash', SCRIPT], {
        encoding: 'utf8',
        env: { ...process.env, APPLY: '1', CUTOFF, DB_CONTAINER: 'daatan-postgres-test', DB_USER: 'daatan_test',
               DB_NAME: 'daatan_test', ARCHIVE_DIR: dir, STATE_ROOT: dir, STRIP_LOCK_FILE: path.join(dir, 'lock'), ...env },
      })
      return { code: r.status, out: `${r.stdout}${r.stderr}` }
    }

    const byHand = held({})
    expect(byHand.code).toBe(0)
    expect(byHand.out).toContain('STRIP_SKIPPED')

    const scheduled = held(n.env)
    expect(scheduled.code).not.toBe(0)
    expect(n.sent()).toHaveLength(1)
    expect(n.sent()[0].chat).toBe('clean')
    expect(n.sent()[0].text).toContain('outside the backup windows')
    expect(hasSources((await blobs()).get(s0.id))).toBe(true)
    expect(archives()).toEqual([])
  })

  it('prunes run dirs older than 14 days, and nothing else', async () => {
    const old = path.join(dir, '20261001T000000Z')
    const recent = path.join(dir, '20261030T000000Z')
    const other = path.join(dir, 'keep-me')
    for (const d of [old, recent, other]) mkdirSync(d)
    spawnSync('touch', ['-d', '20 days ago', old, other])

    expect(run().code).toBe(0)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(recent)).toBe(true)
    expect(existsSync(other)).toBe(true)
  })

  it('refuses to run before migration 20261201120000 is applied', async () => {
    const p = await makePrediction()
    const s0 = await snap(p.id, T(0), [src('a')])
    await snap(p.id, T(1), [src('b')])
    for (const fn of triggerFunctions('20261112000000_context_snapshot_sources_delta')) await prisma.$executeRawUnsafe(fn)
    try {
      const { code, out } = run()
      expect(code).not.toBe(0)
      expect(out).toContain("migration 20261201120000 is not applied (guards/matched_source: '0 1', want '2 1')")
      expect(hasSources((await blobs()).get(s0.id))).toBe(true)
    } finally {
      for (const fn of triggerFunctions('20261201120000_snapshot_sources_strip_prep')) await prisma.$executeRawUnsafe(fn)
    }
  })

  it('on GCS (DEPLOY_PLATFORM=gcp), archives through gcloud and restores from there', async () => {
    const p = await makePrediction()
    const old = await snap(p.id, T(0), [src('a')])
    await snap(p.id, T(1), [src('a'), src('b')])
    const before = await blobs()

    const bin = path.join(dir, 'bin')
    mkdirSync(bin)
    for (const [name, body] of Object.entries({ gcloud: GCLOUD_STUB, aws: RECORD_STUB('aws') })) {
      writeFileSync(path.join(bin, name), body)
      chmodSync(path.join(bin, name), 0o755)
    }
    const gcs = { DEPLOY_PLATFORM: 'gcp', ARCHIVE_DIR: '', STUB_DIR: dir, PATH: `${bin}:${process.env.PATH}` }

    const { code, out } = run(gcs)
    expect(out).toContain('stripped 1 rows; 0 skipped')
    expect(code).toBe(0)
    expect(hasSources((await blobs()).get(old.id))).toBe(false)

    const archiveDir = path.join(dir, 'gcs/archive/context-snapshot-sources')
    const [name, ...more] = readdirSync(archiveDir)
    expect(more).toEqual([])
    expect(name).toMatch(new RegExp(`^${RUN_ID}-\\d{8}T\\d{6}Z\\.jsonl\\.gz$`))
    expect(out).toContain(`archived 1 rows to gs://daatan-prod-backups-654644841675/archive/context-snapshot-sources/${name} (verified)`)
    const lines = gunzipSync(readFileSync(path.join(archiveDir, name))).toString('utf8').split('\n').filter(Boolean)
    expect(lines.map((l) => JSON.parse(l).id)).toEqual([old.id])

    const restore = run({ ...gcs, RESTORE: name })
    expect(restore.out).toContain('restored 1 of 1 rows')
    expect(restore.code).toBe(0)
    expect(await blobs()).toEqual(before)

    expect(readFileSync(path.join(dir, 'gcloud.log'), 'utf8')).not.toMatch(/(^|\n)storage rm /)
    expect(existsSync(path.join(dir, 'aws.log'))).toBe(false)
  })
})
