-- Export for scripts/replay-glide.ts (daatan#2538): one JSON object per line, one line per
-- snapshot that records how its published number was derived (glide-v2, daatan#2525).
--
-- Read-only. Run it where the database is, and keep the output out of this public repo:
--   psql -At -v ON_ERROR_STOP=1 -v since=2026-12-01 -f scripts/replay-glide-export.sql > export.jsonl
--
-- Evidence rows keep the derivation under meta.glide, clock rows (the daily requote) keep
-- it flat in meta. `standing` is the number published by the forecast's previous snapshot:
-- what a held write kept. The forecast's dates are the CURRENT ones; a forecast edited
-- after a row was written shows up in the replay as `forecast-edited` (the row's own tEff
-- no longer matches), not as a difference in the math.
BEGIN TRANSACTION READ ONLY;
WITH s AS (
  SELECT cs.id, cs."predictionId", cs."createdAt", cs.kind, cs.meta,
         cs.external_probability, cs.published_probability,
         cs.oracle_snapshot->'ciLow' AS pool_ci_low, cs.oracle_snapshot->'ciHigh' AS pool_ci_high,
         lag(coalesce(cs.published_probability, cs.external_probability))
           OVER (PARTITION BY cs."predictionId" ORDER BY cs."createdAt") AS standing
  FROM context_snapshots cs
  WHERE cs."predictionId" IN (
    SELECT "predictionId" FROM context_snapshots
    WHERE "createdAt" >= :'since'::timestamp
      AND (meta->'glide'->>'engineVersion' = 'glide-v2' OR meta->>'engineVersion' = 'glide-v2')
  )
), g AS (
  SELECT s.*, CASE WHEN s.kind = 'clock' THEN s.meta ELSE s.meta->'glide' END AS glide
  FROM s
  WHERE s."createdAt" >= :'since'::timestamp
)
SELECT json_build_object(
  'id', p.id,
  'slug', left(p.slug, 60),
  'snapshotId', g.id,
  'kind', g.kind,
  'at', to_char(g."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'direction', p.claim_direction::text,
  'claimDeadline', to_char(p.claim_deadline, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'resolveByDatetime', to_char(p."resolveByDatetime", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'tauLeadDays', p.tau_lead_days,
  'pool', (g.glide->>'pool')::numeric,
  'evidenceAgeDays', (g.glide->>'evidenceAgeDays')::numeric,
  'ciLow', CASE WHEN g.kind = 'clock' THEN NULL ELSE g.pool_ci_low END,
  'ciHigh', CASE WHEN g.kind = 'clock' THEN NULL ELSE g.pool_ci_high END,
  'standing', g.standing,
  'published', coalesce(g.published_probability, g.external_probability),
  'storedTEff', g.glide->>'tEff',
  'storedCause', g.glide->>'cause'
)
FROM g JOIN predictions p ON p.id = g."predictionId"
WHERE g.glide->>'engineVersion' = 'glide-v2'
  AND g.glide->>'pool' IS NOT NULL
  AND p.claim_direction IS NOT NULL AND p.claim_deadline IS NOT NULL
ORDER BY g."createdAt";
ROLLBACK;
