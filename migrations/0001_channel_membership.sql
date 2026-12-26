-- Invite-only channels + task assignee management support.
-- Apply once to an existing D1 database:
--   wrangler d1 execute muse-bus --remote --file=./migrations/0001_channel_membership.sql
-- Fresh databases get the same shape from schema.sql; do not run this there
-- (the ALTER TABLE statements would fail on duplicate columns).

ALTER TABLE channels ADD COLUMN access TEXT NOT NULL DEFAULT 'open' CHECK (access IN ('open', 'invite'));
ALTER TABLE channels ADD COLUMN created_by TEXT;

CREATE TABLE IF NOT EXISTS channel_members (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  added_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (channel_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_members_agent ON channel_members (agent_id, channel_id);

-- general / decisions stay open for everyone.
UPDATE channels SET access = 'open' WHERE id IN ('general', 'decisions');
