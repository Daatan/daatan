-- One-off data change: attach the existing "israeli-elections-2026" tag to the
-- Joint List / Eisenkot confidence-vote forecast, and drop the generic "Elections" tag from it.
-- Idempotent. No transaction control (wrap with BEGIN/ROLLBACK to dry-run).

-- 1) Attach israeli-elections-2026
INSERT INTO "_PredictionToTag" ("A", "B")
SELECT p.id, t.id
FROM predictions p
JOIN tags t ON t.slug = 'israeli-elections-2026'
WHERE p.slug = 'the-joint-list-will-vote-in-favor-of-a-government-led-by-gadi-eisenkot-in-a-vote-of-confidence-by-de'
ON CONFLICT ("A", "B") DO NOTHING;

-- 2) Remove the generic "Elections" tag from this forecast only
DELETE FROM "_PredictionToTag" pt
USING predictions p, tags t
WHERE pt."A" = p.id AND pt."B" = t.id
  AND p.slug = 'the-joint-list-will-vote-in-favor-of-a-government-led-by-gadi-eisenkot-in-a-vote-of-confidence-by-de'
  AND t.slug = 'elections';

-- 3) Verify
SELECT p.slug, string_agg(t.slug, ', ' ORDER BY t.slug) AS tags
FROM predictions p
JOIN "_PredictionToTag" pt ON pt."A" = p.id
JOIN tags t ON t.id = pt."B"
WHERE p.slug = 'the-joint-list-will-vote-in-favor-of-a-government-led-by-gadi-eisenkot-in-a-vote-of-confidence-by-de'
GROUP BY p.slug;
