-- Phase E: minimal task gate (block task execution until the owner records a
-- decision). Additive only. Apply after 0011_routing_live.sql.
ALTER TABLE messages ADD COLUMN gate_status TEXT;
ALTER TABLE messages ADD COLUMN gate_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE messages ADD COLUMN gate_decision_id TEXT;
ALTER TABLE messages ADD COLUMN gate_updated_at TEXT;
CREATE INDEX IF NOT EXISTS idx_messages_gate_open ON messages (gate_status) WHERE gate_status = 'open';
