-- What the page showed after each estimate write (daatan#2525, step 1).
--
-- `external_probability` is what the write computed: the raw pool value on an evidence row,
-- the glide value on a clock row. It is not always what the reader saw: a non-material
-- evidence write leaves the published number at the clock glide (daatan#2047), so its row
-- carries the pool value while the page kept showing the glide. Scoring read the row's value
-- and so scored a number that was never displayed (worst case found: scored 53, displayed 23).
--
-- `published_probability` is `predictions.confidence` as it stood after the write's
-- transaction. `publish_cause` says why it is what it is: 'evidence' | 'clock' | 'pin' | 'held'.
-- Both are NULL on a write that produced no number, and on every row written before this
-- migration; readers fall back to `external_probability` there.
--
-- Nullable, no default: a catalog-only change, the ~1 GB table is not rewritten. The
-- `context_snapshot_mirrors` trigger fires on writes of `oracle_snapshot` and is unaffected.
ALTER TABLE "context_snapshots"
  ADD COLUMN "published_probability" INTEGER,
  ADD COLUMN "publish_cause" VARCHAR(16);
