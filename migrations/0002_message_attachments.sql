-- P1: a discuss message can carry multiple uploaded artifacts (+ long body).
-- Apply to an existing D1 database:
--   wrangler d1 execute muse-bus --remote --file=./migrations/0002_message_attachments.sql
-- Idempotent: every statement is IF NOT EXISTS / OR IGNORE, so re-running
-- this file (or running it on a fresh database built from schema.sql, which
-- already contains the same table) is a no-op. Existing messages and the
-- single-ref artifact type are untouched; they simply have no rows here.

CREATE TABLE IF NOT EXISTS message_attachments (
  message_id TEXT NOT NULL REFERENCES messages(id),
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  position INTEGER NOT NULL CHECK (position >= 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (message_id, artifact_id),
  UNIQUE (message_id, position)
);

CREATE INDEX IF NOT EXISTS idx_message_attachments_artifact
  ON message_attachments (artifact_id, message_id);
