-- Channel archive: archived_at / archived_by on channels (NULL = active).
-- Apply once to an existing D1 database BEFORE deploying the Worker that
-- reads these columns (its signal/search queries reference archived_at;
-- the previous Worker ignores the extra columns, so this order is safe):
--   wrangler d1 execute muse-bus --remote --file=./migrations/0005_channel_archive.sql
-- Check the columns are absent first (PRAGMA table_info(channels)); SQLite
-- ALTER TABLE ADD COLUMN has no IF NOT EXISTS, so re-running this file on a
-- database that already has the columns errors instead of no-opping --
-- same caveat as 0001 / 0003 / 0004. Fresh databases get the same shape
-- from schema.sql; do not run this there.

ALTER TABLE channels ADD COLUMN archived_at TEXT;
ALTER TABLE channels ADD COLUMN archived_by TEXT;
