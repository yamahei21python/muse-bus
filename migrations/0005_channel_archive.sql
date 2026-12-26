-- Channel archive: keep all data, reject new posts/uploads, drop out of
-- signal/unread. Apply once to an existing D1 database after checking the
-- columns are absent (PRAGMA table_info(channels)); SQLite ALTER TABLE
-- ADD COLUMN is not idempotent. Fresh databases get the same shape from
-- schema.sql; do not run this there.

ALTER TABLE channels ADD COLUMN archived_at TEXT;
ALTER TABLE channels ADD COLUMN archived_by TEXT;
