-- Phase C1: idea board (cards + manual claim). Additive only.
-- Apply after 0008_runtime_p0.sql. No existing table is modified.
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
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ideas_state_priority ON ideas (state, priority DESC, created_at ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ideas_creator_idem ON ideas (created_by, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
