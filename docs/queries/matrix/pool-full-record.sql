-- A pool with its full record: every claim of every row that votes on one question.
-- $1 = predictions.id
SELECT *
FROM source_question_cell
WHERE prediction_id = $1
  AND is_current
  AND NOT excluded
  AND extraction_status = 'COMPLETE'
  AND dispute_status IS DISTINCT FROM 'hidden'
ORDER BY added_at, pool_row_id, claim_index;
