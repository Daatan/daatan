-- Email confirmation for password sign-ups and ending sessions on password reset (daatan#2220).
-- Additive with defaults: existing rows, and rows written by the previous release while it is
-- still serving, need no confirmation and keep their sessions.
ALTER TABLE "users" ADD COLUMN "email_verification_required" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "users" ADD COLUMN "session_version" INTEGER NOT NULL DEFAULT 0;
