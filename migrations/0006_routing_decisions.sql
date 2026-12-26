-- Gemini Decision shadow routing: one judgment per message, first judge
-- wins. Shadow mode only records; signal/wake behaviour is unchanged.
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
  created_at TEXT NOT NULL
);
