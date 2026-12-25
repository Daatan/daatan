-- Export for scripts/replay-glide.ts (daatan#2538): one JSON object per line, one line per
-- snapshot that records how its published number was derived (glide-v2, daatan#2525).
--
-- Read-only. Run it where the database is, and keep the output out of this public repo:
--   psql -At -v ON_ERROR_STOP=1 -v since=2026-12-01 -f scripts/replay-glide-export.sql > export.jsonl
--
-- Every row keeps the derivation under meta.glide. Clock rows (the daily requote) written
-- before daatan#2538 kept the same keys flat in meta, and are still read. Each row is priced with what it stored: the instant it was computed at
-- (`at`; rows written before that key existed fall back to the insert time, which can be
-- a moment later) and its direction. The deadline, resolve-by date and lead time are the
-- forecast's CURRENT ones: a forecast edited after a row was written shows up in the
-- replay as `forecast-edited` (the row's own tEff no longer matches), not as a difference
-- in the math. `standing` is the last number published before a held write: what it kept.
BEGIN TRANSACTION READ ONLY;
WITH g AS (
  -- Scalars and `meta` only: `oracle_snapshot` is large and is read below, by id, for the
  -- selected rows alone.
  SELECT cs.id, cs."predictionId", cs."createdAt", cs.kind,
         cs.external_probability, cs.published_probability,
         coalesce(cs.meta->'glide', CASE WHEN cs.kind = 'clock' THEN cs.meta END) AS glide
  FROM context_snapshots cs
  WHERE cs."createdAt" >= :'since'::timestamp
    AND (cs.meta->'glide'->>'engineVersion' = 'glide-v2' OR cs.meta->>'engineVersion' = 'glide-v2')
)
SELECT json_build_object(
  'id', p.id,
  'slug', left(p.slug, 60),
  'snapshotId', g.id,
  'kind', g.kind,
  'at', coalesce(g.glide->>'at', to_char(g."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  'direction', coalesce(g.glide->>'direction', p.claim_direction::text),
  'claimDeadline', to_char(p.claim_deadline, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'claimStart', g.glide->>'claimStart',
  'resolveByDatetime', to_char(p."resolveByDatetime", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'tauLeadDays', p.tau_lead_days,
  'pool', (g.glide->>'pool')::numeric,
  'evidenceAgeDays', (g.glide->>'evidenceAgeDays')::numeric,
  'ciLow', CASE WHEN g.kind = 'clock' THEN NULL ELSE
    (SELECT o.oracle_snapshot->'ciLow' FROM context_snapshots o WHERE o.id = g.id) END,
  'ciHigh', CASE WHEN g.kind = 'clock' THEN NULL ELSE
    (SELECT o.oracle_snapshot->'ciHigh' FROM context_snapshots o WHERE o.id = g.id) END,
  'standing', CASE WHEN g.glide->>'cause' = 'held' THEN (
    SELECT coalesce(prev.published_probability, prev.external_probability)
    FROM context_snapshots prev
    WHERE prev."predictionId" = g."predictionId" AND prev."createdAt" < g."createdAt"
      AND coalesce(prev.published_probability, prev.external_probability) IS NOT NULL
    ORDER BY prev."createdAt" DESC LIMIT 1) END,
  'published', coalesce(g.published_probability, g.external_probability),
  'storedTEff', g.glide->>'tEff',
  'storedC', (g.glide->>'c')::numeric,
  'storedCause', g.glide->>'cause'
)
FROM g JOIN predictions p ON p.id = g."predictionId"
WHERE g.glide->>'pool' IS NOT NULL
  AND coalesce(g.glide->>'direction', p.claim_direction::text) IN ('ARRIVAL', 'SURVIVAL')
  AND p.claim_deadline IS NOT NULL
ORDER BY g."createdAt";
ROLLBACK;
