-- Dedup state for the daily requote summary (daatan#2596): when a forecast was last listed
-- because its settled votes are too old or too weak to pin. Listed again only when a settled
-- vote added after this moment shows up.
ALTER TABLE "predictions" ADD COLUMN "aged_pin_alert_at" TIMESTAMP(3);
