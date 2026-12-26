-- Per-channel message numbers (display #1, #2, ... within each channel).
-- The global messages.seq stays the internal cursor/ack/thread backbone;
-- channel_seq is only the human-facing number, assigned at insert time as
-- channel max+1 (single-statement, atomic) and backfilled here in seq order.
-- Apply once to an existing D1 database after checking the column is absent
-- (PRAGMA table_info(messages)); SQLite ALTER TABLE ADD COLUMN is not
-- idempotent. Fresh databases get the same shape from schema.sql.

ALTER TABLE messages ADD COLUMN channel_seq INTEGER;

UPDATE messages
SET channel_seq = (
  SELECT rn FROM (
    SELECT seq, ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY seq) AS rn
    FROM messages
  ) WHERE seq = messages.seq
)
WHERE channel_seq IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_channel_channel_seq
  ON messages (channel_id, channel_seq);

-- Safety net for any insert path that does not set channel_seq explicitly
-- (e.g. the previous Worker version during the migration/deploy window).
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
