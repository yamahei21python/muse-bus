-- Phase D: live routing + agent-facing state APIs. Additive only.
-- Apply after 0010_idea_autostart.sql. No existing column is modified or dropped.
-- messages: per-message wake routing state (NULL = legacy broadcast).
--   routing_mode: 'single' | 'none' | 'broadcast' | NULL
--   routing_target: agent id when routing_mode = 'single'
--   routing_escalate_at: when set and reached, everyone wakes (escalation)
ALTER TABLE messages ADD COLUMN routing_mode TEXT;
ALTER TABLE messages ADD COLUMN routing_target TEXT;
ALTER TABLE messages ADD COLUMN routing_escalate_at TEXT;

-- routing_decisions: server-side live routing fields (kept alongside the
-- original shadow columns so shadow and live logs stay comparable).
ALTER TABLE routing_decisions ADD COLUMN source TEXT NOT NULL DEFAULT 'agent';
ALTER TABLE routing_decisions ADD COLUMN mode TEXT NOT NULL DEFAULT 'shadow';
ALTER TABLE routing_decisions ADD COLUMN fallback_reason TEXT;
ALTER TABLE routing_decisions ADD COLUMN adjusted_scores TEXT;
ALTER TABLE routing_decisions ADD COLUMN adjusted_choice TEXT;
ALTER TABLE routing_decisions ADD COLUMN adjusted_margin REAL;
ALTER TABLE routing_decisions ADD COLUMN routed_to TEXT;
ALTER TABLE routing_decisions ADD COLUMN escalation_due_at TEXT;
ALTER TABLE routing_decisions ADD COLUMN latency_ms INTEGER;
