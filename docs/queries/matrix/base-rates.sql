-- Resolved base rates for one claim archetype. $1 = 'DIFFUSE' | 'SCHEDULED' | 'THRESHOLD' | 'NONE'.
-- The row with a null tag_slug covers every tag.
SELECT tag_slug, resolved_yes, resolved_total, base_rate
FROM archetype_tag_base_rates
WHERE claim_archetype = $1
ORDER BY tag_slug NULLS FIRST;
