-- A question's estimate series: evidence snapshots only (clock rows are arithmetic).
-- $1 = predictions.id. Probabilities are 0-100.
SELECT "createdAt" AS at, external_probability, published_probability, engine, schema_version,
       articles_used
FROM context_snapshots
WHERE "predictionId" = $1
  AND kind = 'evidence'
ORDER BY "createdAt";
