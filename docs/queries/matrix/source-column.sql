-- One source's column across questions over time. $1 = column_key, e.g. 'outlet:<outlet_id>',
-- 'source:reuters.com' or 'wire:associated press'. Keeps superseded extractions out; the
-- extraction history of one URL is the same query without is_current.
SELECT added_at, published_date, prediction_id, question, outcome, pool_row_id, claim_index,
       claim_stance, claim_strength, row_stance, extractor_model, extractor_prompt_version
FROM source_question_cell
WHERE column_key = $1
  AND is_current
  AND NOT excluded
  AND extraction_status = 'COMPLETE'
  AND dispute_status IS DISTINCT FROM 'hidden'
ORDER BY added_at, pool_row_id, claim_index;
