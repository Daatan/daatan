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
#      s3://$S3_BUCKET/$ARCHIVE_PREFIX/<cutoff>-<now>.jsonl.gz, or on GCS
#      gs://$GCS_BUCKET/$ARCHIVE_PREFIX/<cutoff>-<now>.jsonl.gz (never over an existing one),
#      BATCH ids per query and staging nothing on the local disk, then reads it back and checks it
#      holds exactly those ids;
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
# RESTORE=<archive object name> APPLY=1 puts the archived blobs back (sources and all), BATCH
# rows per transaction; their mirrors re-derive to the same values. A failed chunk stops it; the
# chunks before it stay restored, and running it again is safe.
#
# Disk: on 2026-12-01 an ORDER BY in the archive query made Postgres build every blob as text and
# sort them all in pgsql_tmp, taking prod's disk from 57% to full in 8 minutes. So no query here
# sorts or buffers blobs (the archive streams through COPY), every session runs with
# temp_file_limit=TEMP_FILE_LIMIT, and each archive, strip and restore chunk first checks that
# Postgres has MIN_FREE_GB free.
#
# Runs ON the production VM daatan-prod as root, like backup-db.sh. Takes the backup lock, so it never
# overlaps a backup or a restore check (and a backup that fires meanwhile skips its slot).
# DEPLOY_PLATFORM=gcp (the GCE VM daatan-prod, Daatan/platform#74) keeps the archive in the GCS
# bucket GCS_BACKUP_BUCKET instead, with gcloud storage; unset, it uses S3 as it did on AWS.
# That bucket refuses deletes for 14 days and its lifecycle rule never touches archive/, as on S3.
#
# Daily: daatan-snapshot-strip.timer (infra/gcp/systemd) runs it at 10:00 UTC with STRIP_NOTIFY=1. Then a
# failure posts to the clean Telegram channel, a finished run posts one line to the noisy one, and
# a held lock is a failure rather than a skip (no backup runs at that hour). Run dirs older than
# 14 days are pruned from STATE_ROOT: a run only resumes under its own CUTOFF.
# Runbook: docs/DATABASE.md "Stripping superseded snapshot pools".
set -euo pipefail

APPLY="${APPLY:-0}"
VACUUM_FULL="${VACUUM_FULL:-0}"
BATCH="${BATCH:-500}"
TEMP_FILE_LIMIT="${TEMP_FILE_LIMIT:-1GB}"
MIN_FREE_GB="${MIN_FREE_GB:-5}"
CUTOFF="${CUTOFF:-$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)}"
RESTORE_GIVEN="${RESTORE+yes}"
RESTORE="${RESTORE:-}"
DEPLOY_PLATFORM="${DEPLOY_PLATFORM:-aws}"
S3_BUCKET="${S3_BACKUP_BUCKET:-daatan-db-backups-272007598366}"
GCS_BUCKET="${GCS_BACKUP_BUCKET:-daatan-prod-backups-654644841675}"
ARCHIVE_PREFIX="${ARCHIVE_PREFIX:-archive/context-snapshot-sources}"
ARCHIVE_DIR="${ARCHIVE_DIR:-}" # tests: keep the archive in this directory instead of S3 or GCS
DB_CONTAINER="${DB_CONTAINER:-daatan-postgres}"
DB_NAME="${DB_NAME:-daatan}"
DB_USER="${DB_USER:-daatan}"
STATE_ROOT="${STATE_ROOT:-${HOME:-/root}/strip-runs}" # small files only: id lists, progress
LOCK_FILE="${STRIP_LOCK_FILE:-/var/lock/daatan-db-backup.lock}"
STRIP_NOTIFY="${STRIP_NOTIFY:-0}"

# Also kept in ERR_FILE, so the failure alert can quote a die() from inside a $(...) subshell.
ERR_FILE=$(mktemp "${TMPDIR:-/tmp}/strip-err.XXXXXX")
die() { echo "❌ $*" >&2; echo "$*" >> "$ERR_FILE"; exit 1; }

# telegram <clean|noisy> <text>, only with STRIP_NOTIFY=1. Credentials come from ~/app/.env, read
# in a subshell as backup-db.sh does; clean falls back to noisy. Never fails the run.
telegram() {
  [ "$STRIP_NOTIFY" = 1 ] && [ -f "$HOME/app/.env" ] || return 0
  (
    set +eu
    # shellcheck disable=SC1091
    source "$HOME/app/.env" >/dev/null 2>&1
    [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ] || exit 0
    chat="$TELEGRAM_CHAT_ID"
    [ "$1" = clean ] && chat="${TELEGRAM_CLEAN_CHAT_ID:-$TELEGRAM_CHAT_ID}"
    curl -s -m 20 -X POST "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
      --data-urlencode "chat_id=$chat" --data-urlencode "text=$2" >/dev/null
  ) || true
}

on_exit() {
  local rc=$?
  [ -z "${RESTORE_TMP:-}" ] || rm -rf "$RESTORE_TMP"
  if [ "$rc" -ne 0 ]; then
    telegram clean "🚨 [production] Snapshot strip FAILED (exit $rc, cutoff ${CUTOFF:-?})
$(tail -n 1 "$ERR_FILE")
Nothing is stripped before its archive is verified; the next run takes what is left. Full output: $LOG_HINT"
  fi
  rm -f "$ERR_FILE"
}
LOG_HINT="SSM command history, comment \"Daily snapshot strip\"."
[ "$DEPLOY_PLATFORM" != gcp ] || LOG_HINT="the journal on $(hostname)."
trap on_exit EXIT

case "$DEPLOY_PLATFORM" in
  aws | gcp) ;;
  *) die "DEPLOY_PLATFORM must be aws or gcp, got '$DEPLOY_PLATFORM'" ;;
esac

# `RESTORE=$NAME` with an empty $NAME would otherwise run a fresh strip, not a restore.
[ -n "$RESTORE" ] || [ -z "$RESTORE_GIVEN" ] || die "RESTORE is set but empty: give the archive object name, or unset it"

[[ "$CUTOFF" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] \
  || die "CUTOFF must look like 2026-12-01T12:00:00Z (got '$CUTOFF')"
[[ "$BATCH" =~ ^[1-9][0-9]*$ ]] || die "BATCH must be a positive integer"
[[ "$TEMP_FILE_LIMIT" =~ ^[1-9][0-9]*(kB|MB|GB)$ ]] || die "TEMP_FILE_LIMIT must look like 1GB"
[[ "$MIN_FREE_GB" =~ ^[0-9]+$ ]] || die "MIN_FREE_GB must be a whole number"
RUN_ID="${CUTOFF//[-:]/}"
STATE="$STATE_ROOT/$RUN_ID"
LIST="$STATE/strip.tsv" # id <TAB> md5(oracle_snapshot::text), oldest first

command -v flock >/dev/null || die "flock is not on PATH ($PATH)" # else the lock below reads as busy
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  [ "$STRIP_NOTIFY" = 1 ] \
    && die "$LOCK_FILE was held at $(date -u +%H:%M) UTC, outside the backup windows (a stuck backup or restore check?); nothing done"
  echo "STRIP_SKIPPED: a DB backup or restore verification holds $LOCK_FILE; nothing done"
  exit 0
fi

# psql with the cutoff bound as :'cutoff'. "createdAt" is a UTC timestamp without time zone.
# temp_file_limit is superuser-only; the prod role is one.
q() {
  docker exec -i -e PGOPTIONS="-c temp_file_limit=$TEMP_FILE_LIMIT" "$DB_CONTAINER" \
    psql -X -At -q -v ON_ERROR_STOP=1 -v cutoff="$CUTOFF" -U "$DB_USER" -d "$DB_NAME" "$@"
}

# Stops the run when the volume Postgres writes to has less than MIN_FREE_GB free.
check_disk() {
  local kb
  kb=$(docker exec "$DB_CONTAINER" sh -c 'df -Pk "$PGDATA" | awk "NR == 2 { print \$4 }"') \
    || die "cannot read free space in $DB_CONTAINER"
  [[ "$kb" =~ ^[0-9]+$ ]] || die "unexpected free-space answer '$kb'"
  [ "$((kb / 1048576))" -ge "$MIN_FREE_GB" ] \
    || die "only $((kb / 1048576)) GB free for Postgres (MIN_FREE_GB=$MIN_FREE_GB); stopping"
}

# True if the object exists, false if not; any other answer (no credentials, no network) stops
# the run rather than reading as "not there".
archive_exists() {
  if [ -n "$ARCHIVE_DIR" ]; then [ -e "$ARCHIVE_DIR/$1" ]; return; fi
  local n
  if [ "$DEPLOY_PLATFORM" = gcp ]; then
    # The same prefix match as on S3. `*` stops at `/`, and a glob that matches nothing is an
    # empty answer with exit 0; a missing bucket or no access exits non-zero.
    n=$(gcloud storage objects list "gs://$GCS_BUCKET/$ARCHIVE_PREFIX/$1*" --format='value(name)' | wc -l) \
      || die "cannot list gs://$GCS_BUCKET/$ARCHIVE_PREFIX/"
    [ "$n" != 0 ]
    return
  fi
  # Not `--query KeyCount`: CLI v2 auto-paginates and keeps only Contents, so it prints "None".
  n=$(aws s3api list-objects-v2 --bucket "$S3_BUCKET" --prefix "$ARCHIVE_PREFIX/$1" --query 'length(Contents || `[]`)' --output text) \
    || die "cannot list s3://$S3_BUCKET/$ARCHIVE_PREFIX/"
  [[ "$n" =~ ^[0-9]+$ ]] || die "unexpected S3 listing answer '$n'"
  [ "$n" != 0 ]
}
archive_put() {
  if [ -n "$ARCHIVE_DIR" ]; then cat > "$ARCHIVE_DIR/$1"
  elif [ "$DEPLOY_PLATFORM" = gcp ]; then gcloud storage cp --no-user-output-enabled - "$(archive_uri "$1")"
  else aws s3 cp --no-progress - "s3://$S3_BUCKET/$ARCHIVE_PREFIX/$1"; fi
}
archive_get() {
  if [ -n "$ARCHIVE_DIR" ]; then cat "$ARCHIVE_DIR/$1"
  elif [ "$DEPLOY_PLATFORM" = gcp ]; then gcloud storage cp --no-user-output-enabled "$(archive_uri "$1")" -
  else aws s3 cp --no-progress "s3://$S3_BUCKET/$ARCHIVE_PREFIX/$1" -; fi
}
archive_uri() {
  if [ -n "$ARCHIVE_DIR" ]; then echo "$ARCHIVE_DIR/$1"
  elif [ "$DEPLOY_PLATFORM" = gcp ]; then echo "gs://$GCS_BUCKET/$ARCHIVE_PREFIX/$1"
  else echo "s3://$S3_BUCKET/$ARCHIVE_PREFIX/$1"; fi
}

sizes() {
  q <<'SQL'
SELECT 'context_snapshots ' || pg_size_pretty(pg_total_relation_size('context_snapshots'))
    || ', database ' || pg_size_pretty(pg_database_size(current_database()));
SQL
}

# Tools and bucket access, checked in a dry run too, so the dry run proves the real run can start.
for tool in docker gzip gunzip sed cut paste split sort cmp awk; do
  command -v "$tool" >/dev/null || die "$tool is not on PATH ($PATH)"
done
if [ -z "$ARCHIVE_DIR" ] && [ "$DEPLOY_PLATFORM" = gcp ]; then
  command -v gcloud >/dev/null || die "gcloud is not on PATH ($PATH)"
  gcloud storage objects list "gs://$GCS_BUCKET/$ARCHIVE_PREFIX/*" --limit=1 --format='value(name)' >/dev/null \
    || die "cannot list gs://$GCS_BUCKET/$ARCHIVE_PREFIX/ (VM service account, network?)"
elif [ -z "$ARCHIVE_DIR" ]; then
  command -v aws >/dev/null || die "aws is not on PATH ($PATH)"
  aws s3api list-objects-v2 --bucket "$S3_BUCKET" --prefix "$ARCHIVE_PREFIX/" --max-items 1 >/dev/null \
    || die "cannot list s3://$S3_BUCKET/$ARCHIVE_PREFIX/ (instance role, region, network?)"
fi

# One transaction per chunk of archive lines on stdin; prints "<rows restored> <lines>". Raw
# lines in, one jsonb each: CSV with quote/delimiter bytes that JSON text never contains.
# A failed chunk leaves RESTORE_FAILED and drains its input, so the feeder never sees a broken
# pipe; any chunk that still comes after it is only drained.
restore_chunk() {
  if [ -e "$RESTORE_FAILED" ]; then cat > /dev/null; return 1; fi
  # A subshell, so that die (check_disk) still marks the failure.
  if ! (check_disk && restore_chunk_sql); then touch "$RESTORE_FAILED"; cat > /dev/null; return 1; fi
}

restore_chunk_sql() {
  {
    printf '%s\n' "BEGIN;" "CREATE TEMP TABLE strip_restore (line jsonb) ON COMMIT DROP;" \
      "COPY strip_restore FROM STDIN WITH (FORMAT csv, QUOTE E'\\x01', DELIMITER E'\\x02');"
    cat
    printf '%s\n' '\.' "ANALYZE strip_restore;" \
      "WITH u AS (UPDATE context_snapshots cs SET oracle_snapshot = r.line -> 'oracle_snapshot'
                  FROM strip_restore r WHERE cs.id = r.line ->> 'id' RETURNING 1)
       SELECT (SELECT count(*) FROM u) || ' ' || (SELECT count(*) FROM strip_restore);" \
      "COMMIT;"
  } | q
}

if [ -n "$RESTORE" ]; then
  [[ "$RESTORE" =~ ^[0-9TZ-]+\.jsonl\.gz$ ]] || die "RESTORE takes an archive object name, e.g. 20261201T120000Z-20261201T131502Z.jsonl.gz"
  archive_exists "$RESTORE" || die "no archive $(archive_uri "$RESTORE")"
  if [ "$APPLY" != 1 ]; then
    echo "DRY RUN: would restore $(archive_get "$RESTORE" | gunzip | wc -l) rows from $(archive_uri "$RESTORE"). Set APPLY=1."
    exit 0
  fi
  check_disk
  RESTORE_TMP=$(mktemp -d "${TMPDIR:-/tmp}/strip-restore.XXXXXX") # removed by on_exit
  RESTORE_FAILED="$RESTORE_TMP/failed"
  { declare -f q die check_disk restore_chunk restore_chunk_sql; echo restore_chunk; } > "$RESTORE_TMP/chunk.sh"
  export DB_CONTAINER DB_USER DB_NAME CUTOFF TEMP_FILE_LIMIT MIN_FREE_GB RESTORE_FAILED ERR_FILE
  # awk pipes each BATCH lines into its own bash, and close() waits for that bash: one chunk at a
  # time, in order, stopping at the first failure. Not split --filter: uutils split (CI's
  # ubuntu-26.04, and Ubuntu's default from 26.04) runs the filters concurrently.
  if counts=$(archive_get "$RESTORE" | gunzip | awk -v n="$BATCH" -v cmd="bash '$RESTORE_TMP/chunk.sh'" '
                { print | cmd }
                NR % n == 0 && close(cmd) != 0 { bad = 1; exit 1 }
                END { if (!bad && NR % n != 0 && close(cmd) != 0) exit 1 }') \
     && [ ! -e "$RESTORE_FAILED" ]; then
    ok=1
  else
    ok=0
  fi
  read -r RESTORED TOTAL <<<"$(awk '{ r += $1; t += $2 } END { print r + 0, t + 0 }' <<<"$counts")"
  [ "$ok" = 1 ] || die "restore stopped at a failed chunk, after restoring $RESTORED rows; running it again is safe"
  echo "   restored $RESTORED of $TOTAL rows"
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
    rm -f "$STATE"/chunk.*
    cut -f1 "$LIST" | split -l "$BATCH" -d -a 5 - "$STATE/chunk."
    check_disk
    # One COPY per chunk of ids, by primary key and never ORDER BY (see "Disk" above). COPY TO
    # streams rows to psql and on to gzip; a SELECT would sit in psql's memory, and psql's
    # FETCH_COUNT cursor spills each fetch past work_mem to pgsql_tmp. CSV with quote/delimiter
    # bytes that JSON text never contains writes each line raw, as RESTORE reads it. jsonb prints
    # the shortest key first, so every line starts with {"id": "...". Each line is one blob (MBs
    # on prod); only gzip, cut and GNU sed ever see it whole. Inside `if !` set -e is off, hence
    # the explicit `|| die`s.
    if ! for f in "$STATE"/chunk.*; do
           check_disk
           q -v ids="{$(paste -sd, "$f")}" <<'SQL' || die "archive query failed on $(basename "$f")"
COPY (SELECT jsonb_build_object('id', cs.id, 'predictionId', cs."predictionId", 'createdAt', cs."createdAt",
                                'kind', cs.kind, 'oracle_snapshot', cs.oracle_snapshot)::text
      FROM context_snapshots cs WHERE cs.id = ANY (:'ids'::text[]))
  TO STDOUT WITH (FORMAT csv, QUOTE E'\x01', DELIMITER E'\x02');
SQL
         done | gzip | archive_put "$NAME"; then
      die "archiving failed: $(archive_uri "$NAME") is incomplete, not an archive (leave it). Nothing was stripped."
    fi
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
    check_disk
    values=$(awk -F'\t' '{ printf "%s('\''%s'\'','\''%s'\'')", (NR > 1 ? "," : ""), $1, $2 }' "$f")
    out=$(q -v values="$values" <<SQL
BEGIN;
$MIRROR_FN
CREATE TEMP TABLE strip_batch (id text PRIMARY KEY, h text NOT NULL) ON COMMIT DROP;
INSERT INTO strip_batch VALUES :values;
ANALYZE strip_batch;
SELECT count(*) FROM (SELECT 1 FROM context_snapshots cs JOIN strip_batch b ON b.id = cs.id FOR UPDATE OF cs) locked \\g /dev/null
CREATE TEMP TABLE strip_before ON COMMIT DROP AS
  SELECT cs.id, pg_temp.mirror_md5(cs) AS m FROM context_snapshots cs JOIN strip_batch b ON b.id = cs.id;
ANALYZE strip_before;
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
SIZES=$(sizes)
echo "   $SIZES"
find "$STATE_ROOT" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended -regex '.*/[0-9]{8}T[0-9]{6}Z' \
  -mtime +14 -exec rm -rf {} + || echo "   could not prune run dirs older than 14 days from $STATE_ROOT"
if [ "$ROWS" -gt 0 ]; then
  telegram noisy "🧹 Snapshot strip: ${STRIPPED:-0} rows archived and stripped, ${SKIPPED:-0} skipped (cutoff $CUTOFF, $(cat "$STATE/archive.name" 2>/dev/null)). $SIZES"
else
  telegram noisy "🧹 Snapshot strip: nothing new before $CUTOFF. $SIZES"
fi
echo "✅ done"
