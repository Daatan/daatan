-- Oracle 1.5 Phase 2 (daatan#1644 items 2.1 and 2.6): two read-only views, so the stored
-- evidence can be queried. Plain views: no data is written or copied, no existing table or
-- column changes, and creating them takes only the lock an ordinary SELECT takes. Nothing in
-- the app reads them.
--
-- A column type change or drop on a column named here now fails until the view is dropped
-- and re-created in the same migration.

-- One row per claim of one extraction (one evidence_pool_articles row). A row with no
-- claims_detail appears once, with claim_index null. Every extraction version is kept:
-- filter on is_current / excluded to get the pool as it votes.
CREATE VIEW "source_question_cell" AS
SELECT
  e."id"                AS pool_row_id,
  c.claim_index,
  e."predictionId"      AS prediction_id,

  -- Column identity: the wire for wire copy, else the resolved outlet, else the raw source.
  CASE
    WHEN w.wire IS NOT NULL THEN 'wire'
    WHEN e."outlet_id" IS NOT NULL THEN 'outlet'
    WHEN e."source" IS NOT NULL THEN 'source'
  END                   AS column_kind,
  CASE
    WHEN w.wire IS NOT NULL THEN 'wire:' || w.wire
    WHEN e."outlet_id" IS NOT NULL THEN 'outlet:' || e."outlet_id"
    WHEN e."source" IS NOT NULL THEN 'source:' || lower(e."source")
  END                   AS column_key,

  e."outlet_id",
  e."outlet_name",
  e."source",
  e."author",
  e."person_id",
  e."url",
  e."url_hash",
  e."title",
  e."published_date",
  e."added_at",
  e."version",
  e."superseded_at",
  (e."superseded_at" IS NULL) AS is_current,
  e."status"::text      AS extraction_status,
  e."excluded",
  d."status"            AS dispute_status,
  e."origin",

  p."claimText"         AS question,
  p."status"::text      AS question_status,
  CASE p."status"::text
    WHEN 'RESOLVED_CORRECT' THEN 'correct'
    WHEN 'RESOLVED_WRONG' THEN 'wrong'
  END                   AS outcome,
  p."resolvedAt"        AS resolved_at,
  p."claim_archetype"::text AS claim_archetype,
  p."claim_direction"::text AS claim_direction,
  p."claim_deadline",
  p."resolveByDatetime" AS resolve_by,
  ARRAY(
    SELECT t."slug"
    FROM "_PredictionToTag" pt
    JOIN "tags" t ON t."id" = pt."B"
    WHERE pt."A" = p."id"
    ORDER BY t."slug"
  )                     AS tags,
  EXISTS (SELECT 1 FROM "retro_simulations" rs WHERE rs."prediction_id" = p."id") AS is_simulation,

  -- Rater: what produced this extraction.
  e."extractor_model",
  e."extractor_prompt_version",
  e."oracle_version",

  -- Row-level (article) signal.
  e."stance"            AS row_stance,
  e."certainty"         AS row_certainty,
  e."credibility_weight",
  e."relevance_score",
  e."evidence_weight",
  e."evidence_class"    AS row_evidence_class,
  e."settled"           AS row_settled,
  e."settlement_event_date",
  e."author_lean",
  e."consensus_view",

  -- Claim-level. `claim_detail` is the stored element, so nothing is lost by the columns
  -- below; a value of an unexpected JSON type reads as null instead of failing the query.
  c.claim_detail,
  c.claim_detail ->> 'claim'          AS claim,
  c.claim_detail ->> 'quote'          AS quote,
  CASE WHEN jsonb_typeof(c.claim_detail -> 'stance') = 'number'
       THEN (c.claim_detail ->> 'stance')::double precision END AS claim_stance,
  CASE
    WHEN jsonb_typeof(c.claim_detail -> 'claim_strength') = 'number'
      THEN (c.claim_detail ->> 'claim_strength')::double precision
    WHEN jsonb_typeof(c.claim_detail -> 'certainty') = 'number'
      THEN (c.claim_detail ->> 'certainty')::double precision
  END                                 AS claim_strength,
  c.claim_detail ->> 'evidence_class' AS claim_evidence_class,
  CASE WHEN jsonb_typeof(c.claim_detail -> 'settled') = 'boolean'
       THEN (c.claim_detail ->> 'settled')::boolean END AS claim_settled,
  c.claim_detail ->> 'event_date'     AS event_date,
  CASE WHEN jsonb_typeof(c.claim_detail -> 'fact_signal') = 'number'
       THEN (c.claim_detail ->> 'fact_signal')::double precision END AS fact_signal,
  c.claim_detail #>> '{reader_confidence,level}' AS reader_confidence_level,
  c.claim_detail #>> '{reader_confidence,trap}'  AS reader_confidence_trap,
  NULLIF(c.claim_detail -> 'quantity', 'null'::jsonb) AS quantity,
  c.claim_detail ->> 'tone'           AS tone,
  c.claim_detail #>> '{voice,kind}'   AS voice_kind,
  c.claim_detail #>> '{voice,attributed_to}' AS voice_attributed_to,
  c.claim_detail ->> 'report_kind'    AS report_kind
FROM "evidence_pool_articles" e
JOIN "predictions" p ON p."id" = e."predictionId"
LEFT JOIN "evidence_disputes" d ON d."url_hash" = e."url_hash"
LEFT JOIN LATERAL (
  SELECT (a.ordinality - 1)::integer AS claim_index, a.value AS claim_detail
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(e."claims_detail") = 'array' THEN e."claims_detail" ELSE '[]'::jsonb END
  ) WITH ORDINALITY AS a
) c ON true
LEFT JOIN LATERAL (
  SELECT NULLIF(lower(btrim(c.claim_detail #>> '{voice,attributed_to}')), '') AS wire
  WHERE c.claim_detail #>> '{voice,kind}' = 'wire'
) w ON true;

-- Share of resolved yes/no questions that came true, per claim archetype and tag. tag_id and
-- tag_slug are null on the all-tags row of an archetype. Raw counts, no shrinkage: the reader
-- decides what sample is enough. A question with several tags counts once under each.
-- Left out: void and unresolvable, private questions, retro simulations, questions with no
-- archetype, and pairs a resolver marked disputed in calibration_records.
CREATE VIEW "archetype_tag_base_rates" AS
WITH resolved AS (
  SELECT
    p."id",
    p."claim_archetype"::text AS claim_archetype,
    (p."status" = 'RESOLVED_CORRECT') AS came_true
  FROM "predictions" p
  WHERE p."status" IN ('RESOLVED_CORRECT', 'RESOLVED_WRONG')
    AND p."outcomeType" = 'BINARY'
    AND p."isPublic"
    AND p."claim_archetype" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "retro_simulations" rs WHERE rs."prediction_id" = p."id")
    AND NOT EXISTS (
      SELECT 1 FROM "calibration_records" cr WHERE cr."predictionId" = p."id" AND cr."disputed"
    )
),
cells AS (
  SELECT r.claim_archetype, NULL::text AS tag_id, NULL::text AS tag_slug, r.came_true
  FROM resolved r
  UNION ALL
  SELECT r.claim_archetype, t."id", t."slug"::text, r.came_true
  FROM resolved r
  JOIN "_PredictionToTag" pt ON pt."A" = r."id"
  JOIN "tags" t ON t."id" = pt."B"
)
SELECT
  claim_archetype,
  tag_id,
  tag_slug,
  count(*) FILTER (WHERE came_true)::integer AS resolved_yes,
  count(*)::integer AS resolved_total,
  (count(*) FILTER (WHERE came_true))::double precision / count(*) AS base_rate
FROM cells
GROUP BY claim_archetype, tag_id, tag_slug;
