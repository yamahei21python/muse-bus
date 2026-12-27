-- D1 read reduction: partial indexes for control-tower queries + cheap owner
-- version row. Additive only. Apply after 0012_task_gate.sql.
CREATE TABLE IF NOT EXISTS bus_version (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);
INSERT OR IGNORE INTO bus_version (id, version, updated_at) VALUES (1, 0, NULL);

CREATE INDEX IF NOT EXISTS idx_acks_state_updated ON acks (state, updated_at DESC);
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
CREATE INDEX IF NOT EXISTS idx_messages_waiting ON messages (type, seq)
  WHERE deleted_at IS NULL AND superseded_by IS NULL AND type IN ('task', 'notify', 'discuss')
    AND json_valid(meta) AND (json_extract(meta, '$.waiting') IS NOT NULL OR json_extract(meta, '$.kind') = 'waiting');
CREATE INDEX IF NOT EXISTS idx_messages_sender_seq ON messages (sender_id, seq DESC)
  WHERE deleted_at IS NULL;
