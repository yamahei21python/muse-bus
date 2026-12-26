-- Two-stage poll: one version row per agent. Write paths bump the version of
-- every affected agent; hooks read only this row (GET /api/poll) and fetch
-- the full signal only when the version changed. 2026-12-27: full-signal
-- polling every 15s exhausted the D1 free-tier daily row-read limit.
CREATE TABLE IF NOT EXISTS agent_state (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  version INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT,
  updated_at TEXT
);
