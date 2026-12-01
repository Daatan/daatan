#!/bin/bash
# Archive, then remove, `oracle_snapshot.sources` from superseded context_snapshots rows
# (daatan#2434, the root fix for the prod disk in daatan#2421).
#
# Every snapshot re-lists its forecast's whole pool; on 2026-12-01 those copies were 14 of the
# 15 GB database. Only each forecast's newest row is read for its `sources`; history readers use
# the trigger-maintained sources_summary / sources_delta mirrors, which the migration
# 20261201120000 guard keeps when `sources` is removed. This script:
#
#   1. checks that guard and article_rating_prompts.matched_source are installed (aborts if not:
#      on the old trigger a strip would wipe the mirrors);
#   2. copies each rating prompt's article entry into matched_source, while the pool is still there;
#   3. lists every row created before CUTOFF whose `sources` is non-empty, except the newest such
#      row per (forecast, kind, insufficient_data) by (createdAt, id), so a reader filtering on
#      any of those still finds its newest pool; with each row's md5(oracle_snapshot);
#   4. streams exactly those rows, as gzip JSONL, to a new object
#      s3://$S3_BUCKET/$ARCHIVE_PREFIX/<cutoff>-<now>.jsonl.gz (never over an existing one),
#      staging nothing on the local disk, then reads it back and checks it holds exactly those ids;
#   5. strips exactly the listed ids, BATCH per transaction, skipping any whose blob no longer
#      has the listed md5 (it changed since; the next run takes it). The mirrors of every row in a
#      batch are fingerprinted before and after inside the transaction; a difference rolls the
#      batch back and stops the run;
#   6. compares a fingerprint of every pre-CUTOFF row's mirrors before and after the run;
#   7. VACUUM (ANALYZE), and with VACUUM_FULL=1 a VACUUM FULL that gives the space back to the disk.
#
# Dry run by default (prints what it would do, writes nothing). APPLY=1 to run it. Re-running
# with the same CUTOFF resumes: a verified archive and finished batches are not redone. A later
# CUTOFF handles only what is new since.
#
# RESTORE=<archive object name> APPLY=1 puts the archived blobs back (sources and all); their
# mirrors re-derive to the same values.
#
# Runs ON the prod box as root, via SSM, like backup-db.sh. Takes the backup lock, so it never
# overlaps a backup or a restore check (and a backup that fires meanwhile skips its slot).
# Runbook: docs/DATABASE.md "Stripping superseded snapshot pools".
set -euo pipefail

APPLY="${APPLY:-0}"
VACUUM_FULL="${VACUUM_FULL:-0}"
BATCH="${BATCH:-500}"
CUTOFF="${CUTOFF:-$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)}"
RESTORE_GIVEN="${RESTORE+yes}"
RESTORE="${RESTORE:-}"
S3_BUCKET="${S3_BACKUP_BUCKET:-daatan-db-backups-272007598366}"
ARCHIVE_PREFIX="${ARCHIVE_PREFIX:-archive/context-snapshot-sources}"
ARCHIVE_DIR="${ARCHIVE_DIR:-}" # tests: keep the archive in this directory instead of S3
DB_CONTAINER="${DB_CONTAINER:-daatan-postgres}"
DB_NAME="${DB_NAME:-daatan}"
DB_USER="${DB_USER:-daatan}"
STATE_ROOT="${STATE_ROOT:-${HOME:-/root}/strip-runs}" # small files only: id lists, progress
LOCK_FILE="${STRIP_LOCK_FILE:-/var/lock/daatan-db-backup.lock}"

die() { echo "❌ $*" >&2; exit 1; }
# `RESTORE=$NAME` with an empty $NAME would otherwise run a fresh strip, not a restore.
[ -n "$RESTORE" ] || [ -z "$RESTORE_GIVEN" ] || die "RESTORE is set but empty: give the archive object name, or unset it"

[[ "$CUTOFF" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] \
  || die "CUTOFF must look like 2026-12-01T12:00:00Z (got '$CUTOFF')"
[[ "$BATCH" =~ ^[1-9][0-9]*$ ]] || die "BATCH must be a positive integer"
RUN_ID="${CUTOFF//[-:]/}"
STATE="$STATE_ROOT/$RUN_ID"
LIST="$STATE/strip.tsv" # id <TAB> md5(oracle_snapshot::text), oldest first

command -v flock >/dev/null || die "flock is not on PATH ($PATH)" # else the lock below reads as busy
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "STRIP_SKIPPED: a DB backup or restore verification holds $LOCK_FILE; nothing done"
  exit 0
fi

# psql with the cutoff bound as :'cutoff'. "createdAt" is a UTC timestamp without time zone.
q() {
  docker exec -i "$DB_CONTAINER" psql -X -At -q -v ON_ERROR_STOP=1 -v cutoff="$CUTOFF" \
    -U "$DB_USER" -d "$DB_NAME" "$@"
}

# True if the object exists, false if not; any other answer (no credentials, no network) stops
# the run rather than reading as "not there".
archive_exists() {
  if [ -n "$ARCHIVE_DIR" ]; then [ -e "$ARCHIVE_DIR/$1" ]; return; fi
  local n
  # Not `--query KeyCount`: CLI v2 auto-paginates and keeps only Contents, so it prints "None".
  n=$(aws s3api list-objects-v2 --bucket "$S3_BUCKET" --prefix "$ARCHIVE_PREFIX/$1" --query 'length(Contents || `[]`)' --output text) \
    || die "cannot list s3://$S3_BUCKET/$ARCHIVE_PREFIX/"
  [[ "$n" =~ ^[0-9]+$ ]] || die "unexpected S3 listing answer '$n'"
  [ "$n" != 0 ]
}
archive_put() {
  if [ -n "$ARCHIVE_DIR" ]; then cat > "$ARCHIVE_DIR/$1"
  else aws s3 cp --no-progress - "s3://$S3_BUCKET/$ARCHIVE_PREFIX/$1"; fi
}
archive_get() {
  if [ -n "$ARCHIVE_DIR" ]; then cat "$ARCHIVE_DIR/$1"
  else aws s3 cp --no-progress "s3://$S3_BUCKET/$ARCHIVE_PREFIX/$1" -; fi
}
archive_uri() {
  if [ -n "$ARCHIVE_DIR" ]; then echo "$ARCHIVE_DIR/$1"
  else echo "s3://$S3_BUCKET/$ARCHIVE_PREFIX/$1"; fi
}

sizes() {
  q <<'SQL'
SELECT 'context_snapshots ' || pg_size_pretty(pg_total_relation_size('context_snapshots'))
    || ', database ' || pg_size_pretty(pg_database_size(current_database()));
SQL
}

# Tools and S3 access, checked in a dry run too, so the dry run proves the real run can start.
for tool in docker gzip gunzip sed cut split cmp; do
  command -v "$tool" >/dev/null || die "$tool is not on PATH ($PATH)"
done
if [ -z "$ARCHIVE_DIR" ]; then
  command -v aws >/dev/null || die "aws is not on PATH ($PATH)"
  aws s3api list-objects-v2 --bucket "$S3_BUCKET" --prefix "$ARCHIVE_PREFIX/" --max-items 1 >/dev/null \
    || die "cannot list s3://$S3_BUCKET/$ARCHIVE_PREFIX/ (instance role, region, network?)"
fi

if [ -n "$RESTORE" ]; then
  [[ "$RESTORE" =~ ^[0-9TZ-]+\.jsonl\.gz$ ]] || die "RESTORE takes an archive object name, e.g. 20261201T120000Z-20261201T131502Z.jsonl.gz"
  archive_exists "$RESTORE" || die "no archive $(archive_uri "$RESTORE")"
  if [ "$APPLY" != 1 ]; then
    echo "DRY RUN: would restore $(archive_get "$RESTORE" | gunzip | wc -l) rows from $(archive_uri "$RESTORE"). Set APPLY=1."
    exit 0
  fi
  # Raw lines in, one jsonb each: CSV with quote/delimiter bytes that JSON text never contains.
  {
    printf '%s\n' "CREATE TEMP TABLE strip_restore (line jsonb);" \
      "COPY strip_restore FROM STDIN WITH (FORMAT csv, QUOTE E'\\x01', DELIMITER E'\\x02');"
    archive_get "$RESTORE" | gunzip
    printf '%s\n' '\.' \
      "WITH u AS (UPDATE context_snapshots cs SET oracle_snapshot = r.line -> 'oracle_snapshot'
                  FROM strip_restore r WHERE cs.id = r.line ->> 'id' RETURNING 1)
       SELECT '   restored ' || (SELECT count(*) FROM u) || ' of ' || (SELECT count(*) FROM strip_restore) || ' rows';"
  } | q
  echo "✅ restored from $(archive_uri "$RESTORE")"
  exit 0
fi

# One fingerprint per row of everything the guard must keep. pg_temp: per session, never stored.
MIRROR_FN="CREATE FUNCTION pg_temp.mirror_md5(cs context_snapshots) RETURNS text LANGUAGE sql AS \$f\$
  SELECT md5(concat_ws('|', coalesce(cs.sources_summary::text, '~'), coalesce(cs.sources_delta::text, '~'),
                            coalesce(cs.oracle_mean::text, '~'), coalesce(cs.oracle_settled::text, '~')))
\$f\$;"

checksum() {
  local out
  out=$(q <<SQL
$MIRROR_FN
SELECT count(*) || ' ' || md5(coalesce(string_agg(pg_temp.mirror_md5(cs), '' ORDER BY cs.id), ''))
FROM context_snapshots cs WHERE cs."createdAt" < (:'cutoff')::timestamptz AT TIME ZONE 'UTC';
SQL
  ) || die "mirror fingerprint query failed"
  [[ "$out" =~ ^[0-9]+\ [0-9a-f]{32}$ ]] || die "unexpected mirror fingerprint '$out'"
  echo "$out"
}

# Rows to strip. Shared by the dry-run count and the list.
CANDIDATES="
WITH ranked AS (
  SELECT id, \"createdAt\",
         row_number() OVER (PARTITION BY \"predictionId\", kind, insufficient_data
                            ORDER BY \"createdAt\" DESC, id DESC) AS rn
  FROM context_snapshots
  WHERE jsonb_typeof(oracle_snapshot -> 'sources') = 'array'
    AND jsonb_array_length(oracle_snapshot -> 'sources') > 0
)
SELECT r.id, r.\"createdAt\" FROM ranked r
WHERE r.rn > 1 AND r.\"createdAt\" < (:'cutoff')::timestamptz AT TIME ZONE 'UTC'"

PROMPTS="
SELECT p.id,
       (SELECT e.s FROM jsonb_array_elements(cs.oracle_snapshot -> 'sources') WITH ORDINALITY AS e(s, i)
        WHERE e.s ->> 'url' = a.url ORDER BY e.i LIMIT 1) AS src
FROM article_rating_prompts p
JOIN context_snapshots cs ON cs.id = p.context_snapshot_id
JOIN evidence_pool_articles a ON a.id = p.\"evidencePoolArticleId\"
WHERE p.matched_source IS NULL AND jsonb_typeof(cs.oracle_snapshot -> 'sources') = 'array'"

echo "🧹 daatan#2434 strip, cutoff $CUTOFF ($( [ "$APPLY" = 1 ] && echo APPLY || echo 'DRY RUN' ))"
echo "   $(sizes)"

# 1. Preflight.
PREFLIGHT=$(q <<'SQL'
SELECT (SELECT count(*) FROM pg_proc
        WHERE proname IN ('context_snapshot_mirrors', 'context_snapshot_delta_successor')
          AND prosrc LIKE '%NOT (NEW.oracle_snapshot ? ''sources'')%')
    || ' ' ||
       (SELECT count(*) FROM information_schema.columns
        WHERE table_name = 'article_rating_prompts' AND column_name = 'matched_source');
SQL
) || die "preflight query failed"
[ "$PREFLIGHT" = "2 1" ] \
  || die "migration 20261201120000 is not applied (guards/matched_source: '$PREFLIGHT', want '2 1'): stripping now would wipe the mirrors"

if [ "$APPLY" != 1 ]; then
  q <<SQL
SELECT '   would fill matched_source on ' || count(*) FILTER (WHERE src IS NOT NULL)
    || ' prompts (' || count(*) FILTER (WHERE src IS NULL) || ' have no pool entry for their url)'
FROM ($PROMPTS) m;
SELECT '   would strip ' || count(*) || ' rows holding ' || pg_size_pretty(coalesce(sum(pg_column_size(cs.oracle_snapshot)), 0))
FROM ($CANDIDATES) c JOIN context_snapshots cs ON cs.id = c.id;
SQL
  echo "DRY RUN: nothing written. Set APPLY=1 to run it."
  exit 0
fi

mkdir -p "$STATE"

# 2. matched_source, before any pool goes.
q <<SQL
WITH m AS ($PROMPTS),
u AS (UPDATE article_rating_prompts p SET matched_source = m.src FROM m
      WHERE p.id = m.id AND m.src IS NOT NULL RETURNING 1)
SELECT '   matched_source filled on ' || (SELECT count(*) FROM u) || ' prompts ('
    || (SELECT count(*) FROM m WHERE src IS NULL) || ' have no pool entry for their url)';
SQL

# 3 + 4. List, archive exactly the listed rows, verify the archive.
if [ ! -f "$STATE/archive.verified" ]; then
  rm -f "$LIST" "$STATE"/batch.* "$STATE/batches.done" "$STATE/archive.name"
  q > "$LIST" <<SQL
SELECT cs.id || E'\\t' || md5(cs.oracle_snapshot::text)
FROM ($CANDIDATES) c JOIN context_snapshots cs ON cs.id = c.id
ORDER BY c."createdAt", c.id;
SQL
  # Ids are cuids, hashes hex: the batches below put them inside SQL text.
  if grep -qvE $'^[A-Za-z0-9_-]+\t[0-9a-f]{32}$' "$LIST"; then die "unexpected line in $LIST"; fi
  ROWS=$(wc -l < "$LIST")
  if [ "$ROWS" -eq 0 ]; then
    echo "   nothing to strip before $CUTOFF"
  else
    NAME="$RUN_ID-$(date -u +%Y%m%dT%H%M%SZ).jsonl.gz"
    archive_exists "$NAME" && die "$(archive_uri "$NAME") already exists; not overwriting it"
    # jsonb prints the shortest key first, so every line starts with {"id": "...". Each line is
    # one blob (MBs on prod); only gzip, cut and GNU sed ever see it whole.
    {
      printf '%s\n' "CREATE TEMP TABLE strip_ids (id text PRIMARY KEY);" "COPY strip_ids FROM STDIN;"
      cut -f1 "$LIST"
      printf '%s\n' '\.' '\set FETCH_COUNT 100' \
        "SELECT jsonb_build_object('id', cs.id, 'predictionId', cs.\"predictionId\", 'createdAt', cs.\"createdAt\",
                                   'kind', cs.kind, 'oracle_snapshot', cs.oracle_snapshot)::text
         FROM context_snapshots cs JOIN strip_ids USING (id) ORDER BY cs.\"createdAt\", cs.id;"
    } | q | gzip | archive_put "$NAME"
    archive_get "$NAME" | gunzip | sed -n 's/^{"id": "\([^"]*\)".*/\1/p' | LC_ALL=C sort > "$STATE/archived.ids"
    cut -f1 "$LIST" | LC_ALL=C sort > "$STATE/listed.ids"
    cmp -s "$STATE/archived.ids" "$STATE/listed.ids" \
      || die "archive $(archive_uri "$NAME") does not hold exactly the $ROWS listed ids; nothing stripped"
    echo "$NAME" > "$STATE/archive.name"
    echo "   archived $ROWS rows to $(archive_uri "$NAME") (verified)"
  fi
  touch "$STATE/archive.verified"
fi

ROWS=$(wc -l < "$LIST")
if [ "$ROWS" -gt 0 ]; then
  if grep -qvE $'^[A-Za-z0-9_-]+\t[0-9a-f]{32}$' "$LIST"; then die "unexpected line in $LIST"; fi
  CHK=$(checksum) # an assignment, so a failure stops the run
  read -r BEFORE_ROWS BEFORE_SUM <<<"$CHK"

  # 5. Strip in batches, oldest first.
  [ -e "$STATE/batch.00000" ] || split -l "$BATCH" -d -a 5 "$LIST" "$STATE/batch."
  touch "$STATE/batches.done"
  STRIPPED=0; SKIPPED=0
  for f in "$STATE"/batch.*; do
    name=$(basename "$f")
    grep -qx "$name" "$STATE/batches.done" && continue
    values=$(awk -F'\t' '{ printf "%s('\''%s'\'','\''%s'\'')", (NR > 1 ? "," : ""), $1, $2 }' "$f")
    out=$(q -v values="$values" <<SQL
BEGIN;
$MIRROR_FN
CREATE TEMP TABLE strip_batch (id text PRIMARY KEY, h text NOT NULL) ON COMMIT DROP;
INSERT INTO strip_batch VALUES :values;
SELECT count(*) FROM (SELECT 1 FROM context_snapshots cs JOIN strip_batch b ON b.id = cs.id FOR UPDATE OF cs) locked \\g /dev/null
CREATE TEMP TABLE strip_before ON COMMIT DROP AS
  SELECT cs.id, pg_temp.mirror_md5(cs) AS m FROM context_snapshots cs JOIN strip_batch b ON b.id = cs.id;
WITH u AS (
  UPDATE context_snapshots cs SET oracle_snapshot = cs.oracle_snapshot - 'sources'
  FROM strip_batch b
  WHERE cs.id = b.id AND cs.oracle_snapshot ? 'sources' AND md5(cs.oracle_snapshot::text) = b.h
  RETURNING 1)
SELECT (SELECT count(*) FROM u) || ' ' || (SELECT count(*) FROM strip_batch);
SELECT count(*) > 0 AS bad FROM strip_before s JOIN context_snapshots cs ON cs.id = s.id
WHERE pg_temp.mirror_md5(cs) IS DISTINCT FROM s.m \\gset
\\if :bad
  ROLLBACK;
  \\echo MIRRORS_CHANGED
\\else
  COMMIT;
\\endif
SQL
    )
    case "$out" in *MIRRORS_CHANGED*) die "$name: the mirrors changed inside the transaction; rolled back. Nothing after it ran." ;; esac
    [[ "$out" =~ ^[0-9]+\ [0-9]+$ ]] || die "$name: unexpected batch result '$out'"
    read -r n_stripped n_total <<<"$out"
    STRIPPED=$((STRIPPED + n_stripped)); SKIPPED=$((SKIPPED + n_total - n_stripped))
    echo "$name" >> "$STATE/batches.done"
  done
  echo "   stripped $STRIPPED rows; $SKIPPED skipped (already stripped, or rewritten since listed: the next run takes them)"

  # 6. Whole-history fingerprint.
  CHK=$(checksum)
  read -r AFTER_ROWS AFTER_SUM <<<"$CHK"
  [ "$BEFORE_ROWS $BEFORE_SUM" = "$AFTER_ROWS $AFTER_SUM" ] \
    || die "mirror fingerprint of pre-cutoff rows changed ($BEFORE_ROWS $BEFORE_SUM -> $AFTER_ROWS $AFTER_SUM). Each batch passed its own check, so look for a concurrent rewrite (remediate/restore, a backdated insert) before suspecting the strip."
  echo "   mirrors unchanged on all $AFTER_ROWS pre-cutoff rows"
fi

# 7. Vacuum. A dump holds only live rows, so backups shrink after this alone.
q <<<'VACUUM (ANALYZE) context_snapshots;'
if [ "$VACUUM_FULL" = 1 ]; then
  # Takes an ACCESS EXCLUSIVE lock for its duration (seconds, with ~50 MB left), but must first
  # wait for every open reader, and blocks everyone queued behind it meanwhile: hence the timeout.
  for attempt in 1 2 3 4 5; do
    if q <<<"SET lock_timeout = '10s'; VACUUM (FULL, ANALYZE) context_snapshots;"; then break; fi
    [ "$attempt" = 5 ] && die "VACUUM FULL could not get its lock in 5 tries; the strip itself is done"
    echo "   VACUUM FULL lock timeout, retrying ($attempt/5)"
    sleep 30
  done
fi
echo "   $(sizes)"
echo "✅ done"
