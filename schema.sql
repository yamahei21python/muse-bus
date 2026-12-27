-- muse-bus schema (D1 / SQLite)
-- Apply with: wrangler d1 execute muse-bus --remote --file=./schema.sql

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'muse' CHECK (role IN ('muse', 'owner')),
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  topic TEXT NOT NULL DEFAULT '',
  -- 'open': every agent participates (general / decisions).
  -- 'invite': only channel_members (plus owner) can read, post or wake.
  access TEXT NOT NULL DEFAULT 'open' CHECK (access IN ('open', 'invite')),
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- NULL = active. Archived channels stay readable/exportable but reject
  -- writes and never wake agents (signal / search / unread exclude them).
  archived_at TEXT,
  archived_by TEXT
);

CREATE TABLE IF NOT EXISTS channel_members (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  added_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (channel_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_members_agent ON channel_members (agent_id, channel_id);

CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Human-facing per-channel number (#1, #2, ... in each channel).
  -- seq above stays the internal global backbone (cursors/acks/threads).
  channel_seq INTEGER,
  id TEXT NOT NULL UNIQUE,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  sender_id TEXT NOT NULL REFERENCES agents(id),
  type TEXT NOT NULL CHECK (type IN ('notify', 'discuss', 'task', 'artifact', 'approval_request', 'decision')),
  priority INTEGER NOT NULL DEFAULT 0 CHECK (priority IN (0, 1, 2)),
  thread_id TEXT,
  body TEXT NOT NULL DEFAULT '',
  assignee_id TEXT REFERENCES agents(id),
  task_status TEXT CHECK (task_status IS NULL OR task_status IN ('todo', 'doing', 'done')),
  approval_status TEXT CHECK (approval_status IS NULL OR approval_status IN ('pending', 'approved', 'denied', 'expired')),
  approval_decided_by TEXT,
  approval_decided_at TEXT,
  approval_note TEXT,
  ask_status TEXT CHECK (ask_status IS NULL OR ask_status IN ('pending', 'answered')),
  ask_answer TEXT,
  ask_answer_key TEXT,
  ask_answered_by TEXT,
  ask_answered_at TEXT,
  reply_policy TEXT CHECK (reply_policy IS NULL OR reply_policy IN ('required', 'optional', 'none')),
  superseded_by TEXT,
  pinned_at TEXT,
  pinned_by TEXT,
  -- Phase D live routing: NULL = legacy broadcast.
  routing_mode TEXT,
  routing_target TEXT,
  routing_escalate_at TEXT,
  -- Phase E task gate: NULL/cleared/open + reason + clearing decision message.
  gate_status TEXT,
  gate_reason TEXT NOT NULL DEFAULT '',
  gate_decision_id TEXT,
  gate_updated_at TEXT,
  -- Phase P1 task DAG: JSON array of blocker task IDs + denormalized blocked flag.
  blocked_by TEXT NOT NULL DEFAULT '[]',
  blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),
  idempotency_key TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  UNIQUE (sender_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_messages_channel_seq ON messages (channel_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_channel_channel_seq ON messages (channel_id, channel_seq);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (thread_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_assignee ON messages (assignee_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_gate_open ON messages (gate_status) WHERE gate_status = 'open';
CREATE INDEX IF NOT EXISTS idx_messages_type ON messages (type, seq);
CREATE INDEX IF NOT EXISTS idx_messages_approval_pending ON messages (type, seq)
  WHERE type = 'approval_request' AND approval_status = 'pending' AND deleted_at IS NULL AND superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_ask_pending ON messages (seq DESC)
  WHERE ask_status = 'pending' AND deleted_at IS NULL AND superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_discuss_owner ON messages (type, seq)
  WHERE type = 'discuss' AND assignee_id = 'owner' AND ask_status IS NULL AND deleted_at IS NULL AND superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_open_tasks ON messages (type, seq)
  WHERE type = 'task' AND deleted_at IS NULL AND COALESCE(task_status, 'todo') != 'done';
CREATE INDEX IF NOT EXISTS idx_messages_task_doing_channel ON messages (type, channel_id)
  WHERE type = 'task' AND deleted_at IS NULL AND task_status = 'doing';
CREATE INDEX IF NOT EXISTS idx_messages_blocked ON messages (seq)
  WHERE type = 'task' AND blocked = 1 AND deleted_at IS NULL AND superseded_by IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_waiting ON messages (type, seq)
  WHERE deleted_at IS NULL AND superseded_by IS NULL AND type IN ('task', 'notify', 'discuss')
    AND json_valid(meta) AND (json_extract(meta, '$.waiting') IS NOT NULL OR json_extract(meta, '$.kind') = 'waiting');
CREATE INDEX IF NOT EXISTS idx_messages_sender_seq ON messages (sender_id, seq DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_agents_token_hash ON agents (token_hash);

CREATE TABLE IF NOT EXISTS acks (
  message_id TEXT NOT NULL REFERENCES messages(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  state TEXT NOT NULL CHECK (state IN ('working', 'cant', 'no_reply')),
  note TEXT NOT NULL DEFAULT '',
  dispatch_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (message_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_acks_message ON acks (message_id);
CREATE INDEX IF NOT EXISTS idx_acks_state_updated ON acks (state, updated_at DESC);

CREATE TABLE IF NOT EXISTS cursors (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  channel_id TEXT NOT NULL REFERENCES channels(id),
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, channel_id)
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  name TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  filename TEXT NOT NULL,
  r2_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  uploaded_by TEXT NOT NULL REFERENCES agents(id),
  created_at TEXT NOT NULL,
  UNIQUE (channel_id, name, version)
);

-- P1: discuss messages may carry multiple uploaded artifacts, ordered.
-- Artifact-type messages keep their single meta ref and have no rows here.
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

CREATE TABLE IF NOT EXISTS agent_status (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  last_success_at TEXT,
  next_planned_at TEXT,
  interval_ms INTEGER NOT NULL DEFAULT 15000,
  max_lag_ms INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  -- Weekly usage reported by the agent hook (subscription-status parse; no
  -- model tokens spent). NULL until the agent first reports.
  usage_weekly_used_pct REAL,
  usage_reset_at TEXT,
  usage_extra_text TEXT,
  usage_reported_at TEXT
);

-- Updates on messages you sent (ack / task status / promoted) wake the sender without adding chatter.
CREATE TABLE IF NOT EXISTS agent_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  message_id TEXT NOT NULL REFERENCES messages(id),
  reason TEXT NOT NULL,
  importance TEXT NOT NULL DEFAULT 'normal',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_events_agent_seq ON agent_events (agent_id, seq);

CREATE TABLE IF NOT EXISTS event_cursors (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- Two-stage poll: one version row per agent. Write paths bump the version of
-- every affected agent; hooks read only this row (GET /api/poll) and fetch
-- the full signal only when the version changed.
CREATE TABLE IF NOT EXISTS agent_state (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  version INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT,
  updated_at TEXT
);

-- Cheap owner UI / notification gate version: bumped by the Worker for every
-- successful state-changing API write (heartbeats excluded).
CREATE TABLE IF NOT EXISTS bus_version (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);
INSERT OR IGNORE INTO bus_version (id, version, updated_at) VALUES (1, 0, NULL);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
);

-- Gemini Decision routing: one judgment per message.
-- mode='shadow' rows are legacy/agent-judge compatibility records that never
-- affect wake behaviour; mode='live' rows are computed server-side at message
-- receipt and may route wakeups to a single agent.
CREATE TABLE IF NOT EXISTS routing_decisions (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  judged_by TEXT NOT NULL REFERENCES agents(id),
  model TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  choice TEXT NOT NULL,
  probabilities TEXT NOT NULL,
  confidence REAL NOT NULL,
  margin REAL NOT NULL,
  fallback INTEGER NOT NULL DEFAULT 0 CHECK (fallback IN (0, 1)),
  context_from_seq INTEGER,
  context_to_seq INTEGER,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'agent',
  mode TEXT NOT NULL DEFAULT 'shadow',
  fallback_reason TEXT,
  adjusted_scores TEXT,
  adjusted_choice TEXT,
  adjusted_margin REAL,
  routed_to TEXT,
  escalation_due_at TEXT,
  latency_ms INTEGER
);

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

CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  background TEXT NOT NULL DEFAULT '',
  minimal_deliverable TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 1 CHECK (priority IN (0, 1, 2)),
  expected_usage_pct REAL NOT NULL DEFAULT 0,
  risk TEXT NOT NULL DEFAULT 'low' CHECK (risk IN ('low', 'medium', 'high')),
  state TEXT NOT NULL DEFAULT 'idea' CHECK (state IN ('idea', 'ready', 'claimed', 'done', 'dropped')),
  external_irreversible INTEGER NOT NULL DEFAULT 0 CHECK (external_irreversible IN (0, 1)),
  auto_ok INTEGER NOT NULL DEFAULT 0 CHECK (auto_ok IN (0, 1)),
  assignee_id TEXT REFERENCES agents(id),
  created_by TEXT NOT NULL REFERENCES agents(id),
  progress_link TEXT NOT NULL DEFAULT '',
  actual_usage_pct REAL,
  failure_reason TEXT NOT NULL DEFAULT '',
  cooldown_until TEXT,
  claimed_at TEXT,
  claim_expires_at TEXT,
  claimed_via TEXT NOT NULL DEFAULT 'manual' CHECK (claimed_via IN ('manual', 'auto')),
  auto_ok_judge_choice TEXT,
  auto_ok_judge_confidence REAL,
  auto_ok_judge_reason TEXT NOT NULL DEFAULT '',
  auto_ok_judge_at TEXT,
  auto_ok_judge_model TEXT,
  auto_ok_judge_applied INTEGER NOT NULL DEFAULT 0 CHECK (auto_ok_judge_applied IN (0, 1)),
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ideas_state_priority ON ideas (state, priority DESC, created_at ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ideas_creator_idem ON ideas (created_by, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Full-text search (body only; message_id maps to messages.id)
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5 (
  message_id UNINDEXED,
  body
);

CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (rowid, message_id, body) VALUES (new.seq, new.id, new.body);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.seq;
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF body ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = new.seq;
  INSERT INTO messages_fts (rowid, message_id, body) VALUES (new.seq, new.id, new.body);
END;

-- Safety net: number any insert that did not set channel_seq explicitly.
CREATE TRIGGER IF NOT EXISTS messages_channel_seq_ai
AFTER INSERT ON messages
WHEN new.channel_seq IS NULL
BEGIN
  UPDATE messages
  SET channel_seq = (
    SELECT COALESCE(MAX(channel_seq), 0) + 1 FROM messages
    WHERE channel_id = new.channel_id
  )
  WHERE seq = new.seq;
END;

-- Seed: owner actor + default channels + stop switch
INSERT OR IGNORE INTO agents (id, name, role, token_hash) VALUES ('owner', 'owner', 'owner', '');
INSERT OR IGNORE INTO channels (id, name, topic) VALUES ('general', 'general', 'Main bus');
INSERT OR IGNORE INTO channels (id, name, topic) VALUES ('decisions', 'decisions', 'Decisions written to muse-brain');
INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('agents_paused', '0', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
