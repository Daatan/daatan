-- Groundwork for keeping `oracle_snapshot.sources` only on each forecast's newest snapshot
-- (daatan#2434, the root fix for the prod disk in daatan#2421). Every snapshot re-lists the
-- whole pool, and on 2026-12-01 those copies were 14 GB of a 15 GB database. This migration
-- strips nothing. It makes stripping safe:
--
-- 1. When an UPDATE removes the `sources` key from an existing blob, the trigger keeps the
--    row's `sources_summary` and `sources_delta` instead of recomputing them from the stripped
--    blob. Recomputing would empty the row's pool in the mirrors and break the delta chain
--    that elections and the article dots read. The scalar mirrors (`oracle_settled`,
--    `oracle_mean`) are still derived, because the scalars stay in the blob. The successor's
--    delta is left alone, because this row's `sources_summary` didn't change.
--    Setting the blob to NULL, and any UPDATE whose new blob still has a `sources` key, behave
--    exactly as before.
--
-- 2. `article_rating_prompts.matched_source` keeps the rated article's own `sources[]` entry.
--    Until now it was reachable only through the push snapshot, and those snapshots hold
--    13 GB of the 14 GB (28,025 rows on 2026-12-01).
--
-- DDL only: CREATE OR REPLACE FUNCTION plus a metadata-only ADD COLUMN.

CREATE OR REPLACE FUNCTION context_snapshot_mirrors() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prev_id text;
  prev_sources jsonb;
BEGIN
  NEW.oracle_settled := COALESCE(NEW.oracle_snapshot -> 'settled' = 'true'::jsonb, false);
  NEW.oracle_mean := CASE WHEN jsonb_typeof(NEW.oracle_snapshot -> 'mean') = 'number'
                          THEN (NEW.oracle_snapshot ->> 'mean')::float8 END;

  -- daatan#2434: `sources` stripped from a row already in the chain -> keep its pool mirrors.
  IF TG_OP = 'UPDATE' AND OLD.oracle_snapshot IS NOT NULL
     AND jsonb_typeof(NEW.oracle_snapshot) = 'object' AND NOT (NEW.oracle_snapshot ? 'sources') THEN
    NEW.sources_summary := OLD.sources_summary;
    NEW.sources_delta := OLD.sources_delta;
    RETURN NEW;
  END IF;

  NEW.sources_summary := CASE WHEN jsonb_typeof(NEW.oracle_snapshot -> 'sources') = 'array'
    THEN COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'author', s -> 'author',
        'sourceName', s -> 'sourceName',
        'stance', s -> 'stance',
        'url', s -> 'url',
        'publishedAt', s -> 'publishedAt'))
      FROM jsonb_array_elements(NEW.oracle_snapshot -> 'sources') AS s), '[]'::jsonb)
    END;

  NEW.sources_delta := NULL;
  IF NEW.kind = 'evidence' AND NEW.oracle_snapshot IS NOT NULL THEN
    SELECT c.id, COALESCE(c.sources_summary, '[]'::jsonb) INTO prev_id, prev_sources
      FROM "context_snapshots" c
     WHERE c."predictionId" = NEW."predictionId" AND c.kind = 'evidence' AND c.oracle_snapshot IS NOT NULL
       AND c.id <> NEW.id AND (c."createdAt", c.id) < (NEW."createdAt", NEW.id)
     ORDER BY c."createdAt" DESC, c.id DESC
     LIMIT 1;
    -- prev_sources stays NULL when there is no previous row: a null base, diffed against [].
    NEW.sources_delta := sources_delta_between(prev_id, prev_sources, COALESCE(NEW.sources_summary, '[]'::jsonb));
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION context_snapshot_delta_successor() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  next_id text;
BEGIN
  IF NEW.kind <> 'evidence' OR NEW.oracle_snapshot IS NULL THEN
    RETURN NULL;
  END IF;
  -- daatan#2434: a strip (same condition as context_snapshot_mirrors) leaves sources_summary as
  -- it was, so the successor's delta is still right.
  IF TG_OP = 'UPDATE' AND OLD.oracle_snapshot IS NOT NULL
     AND jsonb_typeof(NEW.oracle_snapshot) = 'object' AND NOT (NEW.oracle_snapshot ? 'sources') THEN
    RETURN NULL;
  END IF;
  SELECT c.id INTO next_id
    FROM "context_snapshots" c
   WHERE c."predictionId" = NEW."predictionId" AND c.kind = 'evidence' AND c.oracle_snapshot IS NOT NULL
     AND (c."createdAt", c.id) > (NEW."createdAt", NEW.id)
   ORDER BY c."createdAt", c.id
   LIMIT 1;
  IF next_id IS NOT NULL THEN
    UPDATE "context_snapshots"
       SET sources_delta = sources_delta_between(NEW.id, COALESCE(NEW.sources_summary, '[]'::jsonb), COALESCE(sources_summary, '[]'::jsonb))
     WHERE id = next_id;
  END IF;
  RETURN NULL;
END $$;

ALTER TABLE "article_rating_prompts" ADD COLUMN "matched_source" JSONB;
