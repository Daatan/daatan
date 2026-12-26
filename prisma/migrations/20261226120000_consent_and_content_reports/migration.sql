-- Consent at sign-up and content reports (daatan#1934). Additive only: two nullable columns
-- and one new table, so the previous app version keeps running against this schema.
ALTER TABLE "users" ADD COLUMN "terms_accepted_at" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "terms_version" VARCHAR(10);

CREATE TABLE "content_reports" (
    "id" TEXT NOT NULL,
    "reporter_id" TEXT NOT NULL,
    "prediction_id" TEXT,
    "comment_id" TEXT,
    "reason" VARCHAR(20) NOT NULL,
    "details" VARCHAR(1000),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMP(3),
    "closed_by_id" TEXT,

    CONSTRAINT "content_reports_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "content_reports_one_target" CHECK (("prediction_id" IS NULL) <> ("comment_id" IS NULL))
);

CREATE INDEX "content_reports_closed_at_created_at_idx" ON "content_reports"("closed_at", "created_at");
CREATE INDEX "content_reports_prediction_id_idx" ON "content_reports"("prediction_id");
CREATE INDEX "content_reports_comment_id_idx" ON "content_reports"("comment_id");

-- One open report per person and item.
CREATE UNIQUE INDEX "content_reports_open_prediction_key" ON "content_reports"("reporter_id", "prediction_id") WHERE "closed_at" IS NULL AND "prediction_id" IS NOT NULL;
CREATE UNIQUE INDEX "content_reports_open_comment_key" ON "content_reports"("reporter_id", "comment_id") WHERE "closed_at" IS NULL AND "comment_id" IS NOT NULL;

ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_prediction_id_fkey" FOREIGN KEY ("prediction_id") REFERENCES "predictions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "content_reports" ADD CONSTRAINT "content_reports_comment_id_fkey" FOREIGN KEY ("comment_id") REFERENCES "comments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
