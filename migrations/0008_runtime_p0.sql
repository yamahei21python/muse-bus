-- Runtime P0 / control tower additive migration (current main 096b89c base).
-- Apply after 0007_agent_state.sql. Existing membership/channel_members/archive/
-- channel_seq/poll/routing/attachments are untouched. Rollback = restore backup.
ALTER TABLE messages ADD COLUMN ask_status TEXT CHECK (ask_status IS NULL OR ask_status IN ('pending', 'answered'));
ALTER TABLE messages ADD COLUMN ask_answer TEXT;
ALTER TABLE messages ADD COLUMN ask_answer_key TEXT;
ALTER TABLE messages ADD COLUMN ask_answered_by TEXT;
ALTER TABLE messages ADD COLUMN ask_answered_at TEXT;
ALTER TABLE messages ADD COLUMN reply_policy TEXT CHECK (reply_policy IS NULL OR reply_policy IN ('required', 'optional', 'none'));
ALTER TABLE messages ADD COLUMN superseded_by TEXT;
ALTER TABLE messages ADD COLUMN pinned_at TEXT;
ALTER TABLE messages ADD COLUMN pinned_by TEXT;

ALTER TABLE acks ADD COLUMN dispatch_id TEXT;
ALTER TABLE agent_events ADD COLUMN importance TEXT NOT NULL DEFAULT 'normal';

CREATE TABLE IF NOT EXISTS task_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'settled', 'ended', 'destroyed', 'stale')),
  termination TEXT CHECK (termination IS NULL OR termination IN ('settled', 'ended', 'destroyed')),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('succeeded', 'failed', 'blocked')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  idempotency_key TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_dispatches_message ON task_dispatches (message_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_dispatches_active ON task_dispatches (message_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_dispatches_idem ON task_dispatches (message_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

INSERT OR IGNORE INTO task_dispatches (dispatch_id, message_id, agent_id, status, termination, outcome, created_at, updated_at, ended_at, idempotency_key)
SELECT 'dsp_' || lower(hex(randomblob(12))), m.id, COALESCE(m.assignee_id, 'owner'),
  CASE WHEN m.task_status = 'done' THEN 'ended' ELSE 'active' END,
  CASE WHEN m.task_status = 'done' THEN 'ended' ELSE NULL END,
  NULL, m.created_at,
  COALESCE((SELECT MAX(a.updated_at) FROM acks a WHERE a.message_id = m.id), m.created_at),
  CASE WHEN m.task_status = 'done' THEN m.created_at ELSE NULL END, NULL
FROM messages m WHERE m.type = 'task' AND m.deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS message_resolutions (
  item_key TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id),
  kind TEXT NOT NULL,
  resolved_by TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  resolved_at TEXT NOT NULL,
  idempotency_key TEXT
);
CREATE INDEX IF NOT EXISTS idx_message_resolutions_message ON message_resolutions (message_id);

CREATE TABLE IF NOT EXISTS message_claims (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  claim_token TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  idempotency_key TEXT
);
CREATE INDEX IF NOT EXISTS idx_message_claims_expires ON message_claims (expires_at);

CREATE TABLE IF NOT EXISTS wake_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  reason TEXT NOT NULL,
  message_id TEXT,
  message_seq INTEGER,
  signal_key TEXT,
  details TEXT NOT NULL DEFAULT '{}',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wake_log_agent_seq ON wake_log (agent_id, seq);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS owner_notification_state (
  item_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  channel TEXT,
  notified_at TEXT NOT NULL,
  delivery TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS agent_resolutions (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  item_key TEXT NOT NULL,
  resolved_by TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  resolved_at TEXT NOT NULL
);
