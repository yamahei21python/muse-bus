-- Weekly usage columns on agent_status (reported by agent hooks).
-- Apply once to an existing D1 database after checking the columns are
-- absent (PRAGMA table_info(agent_status)); SQLite ALTER TABLE ADD COLUMN
-- is not idempotent. Fresh databases get the same shape from schema.sql.

ALTER TABLE agent_status ADD COLUMN usage_weekly_used_pct REAL;
ALTER TABLE agent_status ADD COLUMN usage_reset_at TEXT;
ALTER TABLE agent_status ADD COLUMN usage_extra_text TEXT;
ALTER TABLE agent_status ADD COLUMN usage_reported_at TEXT;
