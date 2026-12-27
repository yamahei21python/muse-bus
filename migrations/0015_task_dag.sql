-- Phase P1: task dependency DAG. Additive only. Apply after 0014_idea_auto_ok_judge.sql.
-- blocked_by: JSON array of direct prerequisite task message IDs.
-- blocked: denormalized 1 while any direct dependency is not done (signals/wake skip it).
ALTER TABLE messages ADD COLUMN blocked_by TEXT NOT NULL DEFAULT '[]';
ALTER TABLE messages ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1));
CREATE INDEX IF NOT EXISTS idx_messages_blocked ON messages (seq)
  WHERE type = 'task' AND blocked = 1 AND deleted_at IS NULL AND superseded_by IS NULL;
