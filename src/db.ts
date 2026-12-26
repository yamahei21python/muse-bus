import type {
  AckRow,
  AgentEventRow,
  AgentRow,
  AgentStatusRow,
  ArtifactRow,
  ChannelRow,
  CursorRow,
  MessageRow,
} from './types';
import type { AckState, MessageType, TaskStatus } from './validate';

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

export function parseMeta(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // ignore malformed meta
  }
  return {};
}

export function serializeAck(a: AckRow) {
  return {
    agent_id: a.agent_id,
    state: a.state,
    note: a.note,
    created_at: a.created_at,
    updated_at: a.updated_at,
  };
}

export function serializeMessage(row: MessageRow, acks: AckRow[] = []) {
  const meta = parseMeta(row.meta);
  return {
    id: row.id,
    seq: row.seq,
    channel_id: row.channel_id,
    sender_id: row.sender_id,
    type: row.type,
    priority: row.priority,
    thread_id: row.thread_id,
    body: row.body,
    assignee_id: row.assignee_id,
    task_status: row.task_status,
    approval_status: row.approval_status,
    approval_decided_by: row.approval_decided_by,
    approval_decided_at: row.approval_decided_at,
    approval_note: row.approval_note,
    pointer: typeof meta.pointer === 'string' ? meta.pointer : null,
    meta,
    idempotency_key: row.idempotency_key,
    created_at: row.created_at,
    deleted_at: row.deleted_at,
    acks: acks.map(serializeAck),
  };
}

export function serializeArtifact(row: ArtifactRow) {
  return {
    id: row.id,
    channel_id: row.channel_id,
    name: row.name,
    version: row.version,
    filename: row.filename,
    sha256: row.sha256,
    size: row.size,
    uploaded_by: row.uploaded_by,
    created_at: row.created_at,
    path: `/api/artifacts/${row.channel_id}/${row.name}/v${row.version}/${row.filename}`,
  };
}

// --- agents ---

export async function getAgent(db: D1Database, id: string): Promise<AgentRow | null> {
  return db.prepare('SELECT * FROM agents WHERE id = ?').bind(id).first<AgentRow>();
}

export async function listAgents(db: D1Database): Promise<AgentRow[]> {
  const res = await db.prepare('SELECT * FROM agents ORDER BY role DESC, id ASC').all<AgentRow>();
  return res.results;
}

export async function createAgent(
  db: D1Database,
  input: { id: string; name: string; role: 'muse' | 'owner'; tokenHash: string; createdAt: string },
): Promise<void> {
  await db
    .prepare('INSERT INTO agents (id, name, role, token_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(input.id, input.name, input.role, input.tokenHash, input.createdAt)
    .run();
}

export async function updateAgentTokenHash(db: D1Database, id: string, tokenHash: string): Promise<void> {
  await db.prepare('UPDATE agents SET token_hash = ? WHERE id = ?').bind(tokenHash, id).run();
}

export async function revokeAgent(db: D1Database, id: string, now: string): Promise<void> {
  await db.prepare('UPDATE agents SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').bind(now, id).run();
}

// --- channels ---

export async function getChannel(db: D1Database, id: string): Promise<ChannelRow | null> {
  return db.prepare('SELECT * FROM channels WHERE id = ?').bind(id).first<ChannelRow>();
}

export async function listChannels(db: D1Database): Promise<ChannelRow[]> {
  const res = await db.prepare('SELECT * FROM channels ORDER BY id ASC').all<ChannelRow>();
  return res.results;
}

export async function createChannel(
  db: D1Database,
  input: { id: string; name: string; topic: string; now: string },
): Promise<void> {
  await db
    .prepare('INSERT INTO channels (id, name, topic, created_at) VALUES (?, ?, ?, ?)')
    .bind(input.id, input.name, input.topic, input.now)
    .run();
}

// --- settings ---

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>();
  return row ? row.value : null;
}

export async function setSetting(db: D1Database, key: string, value: string, now: string): Promise<void> {
  await db
    .prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    )
    .bind(key, value, now)
    .run();
}

export async function isPaused(db: D1Database): Promise<boolean> {
  return (await getSetting(db, 'agents_paused')) === '1';
}

// --- messages ---

export async function getMessage(db: D1Database, id: string): Promise<MessageRow | null> {
  return db.prepare('SELECT * FROM messages WHERE id = ?').bind(id).first<MessageRow>();
}

export async function getMessageBySenderKey(
  db: D1Database,
  senderId: string,
  idempotencyKey: string,
): Promise<MessageRow | null> {
  return db
    .prepare('SELECT * FROM messages WHERE sender_id = ? AND idempotency_key = ?')
    .bind(senderId, idempotencyKey)
    .first<MessageRow>();
}

export interface InsertMessageInput {
  id: string;
  channel_id: string;
  sender_id: string;
  type: MessageType;
  priority: number;
  thread_id: string | null;
  body: string;
  assignee_id: string | null;
  task_status: TaskStatus | null;
  approval_status: string | null;
  idempotency_key: string;
  meta: string;
  created_at: string;
}

export async function insertMessageIfNew(
  db: D1Database,
  input: InsertMessageInput,
): Promise<{ inserted: boolean; row: MessageRow }> {
  const res = await db
    .prepare(
      `INSERT INTO messages (id, channel_id, sender_id, type, priority, thread_id, body, assignee_id, task_status, approval_status, idempotency_key, meta, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sender_id, idempotency_key) DO NOTHING`,
    )
    .bind(
      input.id,
      input.channel_id,
      input.sender_id,
      input.type,
      input.priority,
      input.thread_id,
      input.body,
      input.assignee_id,
      input.task_status,
      input.approval_status,
      input.idempotency_key,
      input.meta,
      input.created_at,
    )
    .run();
  const changed = Number(res.meta?.changes ?? 0) > 0;
  if (changed) {
    const row = await getMessage(db, input.id);
    if (!row) throw new Error('inserted message not found');
    return { inserted: true, row };
  }
  const existing = await getMessageBySenderKey(db, input.sender_id, input.idempotency_key);
  if (!existing) throw new Error('idempotency conflict without existing row');
  return { inserted: false, row: existing };
}

export interface ListMessagesOpts {
  channelId?: string;
  afterSeq?: number;
  limit: number;
  type?: string;
  threadRoot?: string;
  tail?: boolean;
}

export async function listMessages(db: D1Database, opts: ListMessagesOpts): Promise<MessageRow[]> {
  const limit = Math.max(1, Math.min(200, opts.limit));

  if (opts.threadRoot) {
    const res = await db
      .prepare('SELECT * FROM messages WHERE (id = ? OR thread_id = ?) AND deleted_at IS NULL ORDER BY seq ASC LIMIT ?')
      .bind(opts.threadRoot, opts.threadRoot, limit)
      .all<MessageRow>();
    return res.results;
  }

  const where: string[] = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (opts.channelId) {
    where.push('channel_id = ?');
    params.push(opts.channelId);
  }
  if (opts.type) {
    where.push('type = ?');
    params.push(opts.type);
  }

  if (opts.tail) {
    const res = await db
      .prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
      .bind(...params, limit)
      .all<MessageRow>();
    return res.results.reverse();
  }

  where.push('seq > ?');
  params.push(opts.afterSeq ?? 0);
  const res = await db
    .prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY seq ASC LIMIT ?`)
    .bind(...params, limit)
    .all<MessageRow>();
  return res.results;
}

export async function listUnreadMessages(
  db: D1Database,
  agentId: string,
  opts: { channelId?: string; limit: number },
): Promise<MessageRow[]> {
  const limit = Math.max(1, Math.min(200, opts.limit));
  const extra = opts.channelId ? 'AND m.channel_id = ?' : '';
  const binds: unknown[] = [agentId, agentId];
  if (opts.channelId) binds.push(opts.channelId);
  binds.push(limit);
  const res = await db
    .prepare(
      `SELECT m.* FROM messages m
       LEFT JOIN cursors cu ON cu.agent_id = ? AND cu.channel_id = m.channel_id
       WHERE m.deleted_at IS NULL AND m.sender_id != ? AND m.seq > COALESCE(cu.last_seq, 0) ${extra}
       ORDER BY m.seq ASC LIMIT ?`,
    )
    .bind(...binds)
    .all<MessageRow>();
  return res.results;
}

export async function updateTaskStatus(db: D1Database, id: string, status: TaskStatus): Promise<void> {
  await db.prepare('UPDATE messages SET task_status = ? WHERE id = ?').bind(status, id).run();
}

export async function updateMessageMeta(db: D1Database, id: string, meta: Record<string, unknown>): Promise<void> {
  await db.prepare('UPDATE messages SET meta = ? WHERE id = ?').bind(JSON.stringify(meta), id).run();
}

export async function decideApproval(
  db: D1Database,
  input: { id: string; status: 'approved' | 'denied'; by: string; at: string; note: string },
): Promise<void> {
  await db
    .prepare(
      'UPDATE messages SET approval_status = ?, approval_decided_by = ?, approval_decided_at = ?, approval_note = ? WHERE id = ?',
    )
    .bind(input.status, input.by, input.at, input.note, input.id)
    .run();
}

// tombstone: body を空にし deleted_at を立てる（FTS トリガーが同期）
export async function tombstoneMessage(db: D1Database, id: string, now: string): Promise<void> {
  await db.prepare("UPDATE messages SET deleted_at = ?, body = '' WHERE id = ?").bind(now, id).run();
}

// thread 内の「最後の owner 発言以降」の agent 発言数（discuss/notify/task のみ）
export async function countAgentTurnsSinceOwner(db: D1Database, threadRoot: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages m
       WHERE COALESCE(m.thread_id, m.id) = ?
         AND m.deleted_at IS NULL
         AND m.type IN ('discuss', 'notify', 'task')
         AND m.sender_id IN (SELECT id FROM agents WHERE role = 'muse')
         AND m.seq > COALESCE((
           SELECT MAX(m2.seq) FROM messages m2
           WHERE COALESCE(m2.thread_id, m2.id) = ?
             AND m2.sender_id = 'owner'
             AND m2.deleted_at IS NULL
         ), 0)`,
    )
    .bind(threadRoot, threadRoot)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

// --- acks ---

export async function getMessagesByIds(db: D1Database, ids: string[]): Promise<MessageRow[]> {
  if (ids.length === 0) return [];
  const unique = [...new Set(ids)];
  const placeholders = unique.map(() => '?').join(',');
  const res = await db
    .prepare(`SELECT * FROM messages WHERE id IN (${placeholders})`)
    .bind(...unique)
    .all<MessageRow>();
  return res.results;
}

export async function getAcksForMessages(db: D1Database, messageIds: string[]): Promise<AckRow[]> {
  if (messageIds.length === 0) return [];
  const placeholders = messageIds.map(() => '?').join(',');
  const res = await db
    .prepare(`SELECT * FROM acks WHERE message_id IN (${placeholders}) ORDER BY message_id ASC, agent_id ASC`)
    .bind(...messageIds)
    .all<AckRow>();
  return res.results;
}

export async function listAcks(db: D1Database, messageId: string): Promise<AckRow[]> {
  return getAcksForMessages(db, [messageId]);
}

export async function getAck(db: D1Database, messageId: string, agentId: string): Promise<AckRow | null> {
  return db
    .prepare('SELECT * FROM acks WHERE message_id = ? AND agent_id = ?')
    .bind(messageId, agentId)
    .first<AckRow>();
}

export async function upsertAck(
  db: D1Database,
  input: { messageId: string; agentId: string; state: AckState; note: string; createdAt: string; now: string },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO acks (message_id, agent_id, state, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id, agent_id) DO UPDATE SET
         state = excluded.state,
         note = excluded.note,
         updated_at = excluded.updated_at`,
    )
    .bind(input.messageId, input.agentId, input.state, input.note, input.createdAt, input.now)
    .run();
}

// --- cursors ---

export async function getCursors(db: D1Database, agentId: string): Promise<CursorRow[]> {
  const res = await db.prepare('SELECT * FROM cursors WHERE agent_id = ? ORDER BY channel_id ASC').bind(agentId).all<CursorRow>();
  return res.results;
}

// Owner read-receipt view: every agent's cursor, so the UI can show who has
// read up to which seq per channel. Owner-only route exposes this.
export async function listAllCursors(db: D1Database): Promise<CursorRow[]> {
  const res = await db
    .prepare('SELECT * FROM cursors ORDER BY agent_id ASC, channel_id ASC')
    .all<CursorRow>();
  return res.results;
}

export async function getCursor(db: D1Database, agentId: string, channelId: string): Promise<CursorRow | null> {
  return db
    .prepare('SELECT * FROM cursors WHERE agent_id = ? AND channel_id = ?')
    .bind(agentId, channelId)
    .first<CursorRow>();
}

export async function advanceCursorRow(
  db: D1Database,
  input: { agentId: string; channelId: string; lastSeq: number; now: string },
): Promise<CursorRow> {
  await db
    .prepare(
      `INSERT INTO cursors (agent_id, channel_id, last_seq, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(agent_id, channel_id) DO UPDATE SET
         last_seq = CASE WHEN excluded.last_seq > cursors.last_seq THEN excluded.last_seq ELSE cursors.last_seq END,
         updated_at = excluded.updated_at`,
    )
    .bind(input.agentId, input.channelId, input.lastSeq, input.now)
    .run();
  const row = await getCursor(db, input.agentId, input.channelId);
  if (!row) throw new Error('cursor upsert failed');
  return row;
}

export async function latestSeqInChannel(db: D1Database, channelId: string): Promise<number> {
  const row = await db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE channel_id = ?')
    .bind(channelId)
    .first<{ max_seq: number }>();
  return Number(row?.max_seq ?? 0);
}

// --- artifacts ---

export async function findArtifact(
  db: D1Database,
  channelId: string,
  name: string,
  version: number,
): Promise<ArtifactRow | null> {
  return db
    .prepare('SELECT * FROM artifacts WHERE channel_id = ? AND name = ? AND version = ?')
    .bind(channelId, name, version)
    .first<ArtifactRow>();
}

export async function insertArtifactIfNew(db: D1Database, row: ArtifactRow): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO artifacts (id, channel_id, name, version, filename, r2_key, sha256, size, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(channel_id, name, version) DO NOTHING`,
    )
    .bind(row.id, row.channel_id, row.name, row.version, row.filename, row.r2_key, row.sha256, row.size, row.uploaded_by, row.created_at)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

// --- agent status ---

export async function getAgentStatus(db: D1Database, agentId: string): Promise<AgentStatusRow | null> {
  return db.prepare('SELECT * FROM agent_status WHERE agent_id = ?').bind(agentId).first<AgentStatusRow>();
}

export async function listAgentStatuses(db: D1Database): Promise<AgentStatusRow[]> {
  const res = await db.prepare('SELECT * FROM agent_status').all<AgentStatusRow>();
  return res.results;
}

export async function upsertAgentStatus(
  db: D1Database,
  input: {
    agentId: string;
    lastSuccessAt: string;
    nextPlannedAt: string;
    intervalMs: number;
    maxLagMs: number;
    now: string;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO agent_status (agent_id, last_success_at, next_planned_at, interval_ms, max_lag_ms, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         last_success_at = excluded.last_success_at,
         next_planned_at = excluded.next_planned_at,
         interval_ms = excluded.interval_ms,
         max_lag_ms = excluded.max_lag_ms,
         updated_at = excluded.updated_at`,
    )
    .bind(input.agentId, input.lastSuccessAt, input.nextPlannedAt, input.intervalMs, input.maxLagMs, input.now)
    .run();
}

// --- agent events (ack / task / promote wake-ups for the message sender) ---

export async function addAgentEvent(
  db: D1Database,
  targetAgentId: string,
  messageId: string,
  reason: string,
  now: string,
): Promise<void> {
  if (!targetAgentId || targetAgentId === 'owner') return;
  await db
    .prepare('INSERT INTO agent_events (agent_id, message_id, reason, created_at) VALUES (?, ?, ?, ?)')
    .bind(targetAgentId, messageId, reason, now)
    .run();
}

export async function getUnreadEvents(
  db: D1Database,
  agentId: string,
  limit: number,
): Promise<AgentEventRow[]> {
  const capped = Math.max(1, Math.min(100, limit));
  const res = await db
    .prepare(
      `SELECT e.seq, e.agent_id, e.message_id, e.reason, e.created_at
       FROM agent_events e
       LEFT JOIN event_cursors ec ON ec.agent_id = e.agent_id
       WHERE e.agent_id = ? AND e.seq > COALESCE(ec.last_seq, 0)
       ORDER BY e.seq ASC LIMIT ?`,
    )
    .bind(agentId, capped)
    .all<AgentEventRow>();
  return res.results;
}

export async function maxEventSeqForAgent(db: D1Database, agentId: string): Promise<number> {
  const row = await db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM agent_events WHERE agent_id = ?')
    .bind(agentId)
    .first<{ max_seq: number }>();
  return Number(row?.max_seq ?? 0);
}

export async function advanceEventCursor(
  db: D1Database,
  input: { agentId: string; lastSeq: number; now: string },
): Promise<number> {
  await db
    .prepare(
      `INSERT INTO event_cursors (agent_id, last_seq, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         last_seq = CASE WHEN excluded.last_seq > event_cursors.last_seq THEN excluded.last_seq ELSE event_cursors.last_seq END,
         updated_at = excluded.updated_at`,
    )
    .bind(input.agentId, input.lastSeq, input.now)
    .run();
  const row = await db
    .prepare('SELECT last_seq FROM event_cursors WHERE agent_id = ?')
    .bind(input.agentId)
    .first<{ last_seq: number }>();
  return Number(row?.last_seq ?? 0);
}

export async function getEventCursor(db: D1Database, agentId: string): Promise<number> {
  const row = await db
    .prepare('SELECT last_seq FROM event_cursors WHERE agent_id = ?')
    .bind(agentId)
    .first<{ last_seq: number }>();
  return Number(row?.last_seq ?? 0);
}

// --- signal ---

export interface SignalSnapshot {
  channels: Array<{ channel_id: string; unread: number; latest_seq: number; cursor: number }>;
  unread: number;
  highest_priority: number | null;
  required_ack_ids: string[];
  pending_tasks: number;
  items: Array<Record<string, unknown>>;
  updates: number;
  update_items: Array<{ seq: number; message_id: string; reason: string }>;
}

export async function getSignalSnapshot(db: D1Database, agentId: string): Promise<SignalSnapshot> {
  const channelRows = await db
    .prepare(
      `SELECT c.id AS channel_id,
         COALESCE(SUM(CASE WHEN m.seq > COALESCE(cu.last_seq, 0) AND m.sender_id != ? AND m.deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS unread,
         COALESCE(MAX(CASE WHEN m.sender_id != ? AND m.deleted_at IS NULL THEN m.seq END), 0) AS latest_seq,
         COALESCE(MAX(cu.last_seq), 0) AS cursor
       FROM channels c
       LEFT JOIN messages m ON m.channel_id = c.id
       LEFT JOIN cursors cu ON cu.agent_id = ? AND cu.channel_id = c.id
       GROUP BY c.id ORDER BY c.id ASC`,
    )
    .bind(agentId, agentId, agentId)
    .all<{ channel_id: string; unread: number; latest_seq: number; cursor: number }>();

  const totals = await db
    .prepare(
      `SELECT COUNT(*) AS unread, MAX(m.priority) AS highest_priority
       FROM messages m
       LEFT JOIN cursors cu ON cu.agent_id = ? AND cu.channel_id = m.channel_id
       WHERE m.deleted_at IS NULL AND m.sender_id != ? AND m.seq > COALESCE(cu.last_seq, 0)`,
    )
    .bind(agentId, agentId)
    .first<{ unread: number; highest_priority: number | null }>();

  const required = await db
    .prepare(
      `SELECT m.id FROM messages m
       LEFT JOIN acks a ON a.message_id = m.id AND a.agent_id = ?
       WHERE m.assignee_id = ? AND m.deleted_at IS NULL AND m.sender_id != ?
         AND m.type IN ('task', 'notify', 'approval_request')
         AND a.message_id IS NULL
       ORDER BY m.seq ASC LIMIT 100`,
    )
    .bind(agentId, agentId, agentId)
    .all<{ id: string }>();

  const pending = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages
       WHERE assignee_id = ? AND type = 'task' AND deleted_at IS NULL AND COALESCE(task_status, 'todo') != 'done'`,
    )
    .bind(agentId)
    .first<{ n: number }>();

  const items = await db
    .prepare(
      `SELECT m.id, m.seq, m.channel_id, m.type, m.priority, m.sender_id, m.thread_id, m.assignee_id, m.created_at
       FROM messages m
       LEFT JOIN cursors cu ON cu.agent_id = ? AND cu.channel_id = m.channel_id
       WHERE m.deleted_at IS NULL AND m.sender_id != ? AND m.seq > COALESCE(cu.last_seq, 0)
       ORDER BY m.priority DESC, m.seq ASC LIMIT 20`,
    )
    .bind(agentId, agentId)
    .all<Record<string, unknown>>();

  const updateTotal = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM agent_events e
       LEFT JOIN event_cursors ec ON ec.agent_id = e.agent_id
       WHERE e.agent_id = ? AND e.seq > COALESCE(ec.last_seq, 0)`,
    )
    .bind(agentId)
    .first<{ n: number }>();

  const updateItems = await db
    .prepare(
      `SELECT e.seq, e.message_id, e.reason FROM agent_events e
       LEFT JOIN event_cursors ec ON ec.agent_id = e.agent_id
       WHERE e.agent_id = ? AND e.seq > COALESCE(ec.last_seq, 0)
       ORDER BY e.seq ASC LIMIT 20`,
    )
    .bind(agentId)
    .all<{ seq: number; message_id: string; reason: string }>();

  const highest = totals?.highest_priority;
  return {
    channels: channelRows.results.map((r) => ({
      channel_id: r.channel_id,
      unread: Number(r.unread ?? 0),
      latest_seq: Number(r.latest_seq ?? 0),
      cursor: Number(r.cursor ?? 0),
    })),
    unread: Number(totals?.unread ?? 0),
    highest_priority: highest === null || highest === undefined ? null : Number(highest),
    required_ack_ids: required.results.map((r) => r.id),
    pending_tasks: Number(pending?.n ?? 0),
    items: items.results,
    updates: Number(updateTotal?.n ?? 0),
    update_items: updateItems.results.map((r) => ({
      seq: Number(r.seq),
      message_id: r.message_id,
      reason: r.reason,
    })),
  };
}

// --- search ---

export async function searchMessages(
  db: D1Database,
  ftsQuery: string,
  channelId: string | null,
  limit: number,
): Promise<Array<MessageRow & { snippet: string }>> {
  const capped = Math.max(1, Math.min(100, limit));
  const rows = channelId
    ? await db
        .prepare(
          `SELECT m.*, snippet(messages_fts, 1, '<<', '>>', '...', 12) AS snippet
           FROM messages_fts JOIN messages m ON m.seq = messages_fts.rowid
           WHERE messages_fts MATCH ? AND m.deleted_at IS NULL AND m.channel_id = ?
           ORDER BY bm25(messages_fts) ASC LIMIT ?`,
        )
        .bind(ftsQuery, channelId, capped)
        .all<MessageRow & { snippet: string }>()
    : await db
        .prepare(
          `SELECT m.*, snippet(messages_fts, 1, '<<', '>>', '...', 12) AS snippet
           FROM messages_fts JOIN messages m ON m.seq = messages_fts.rowid
           WHERE messages_fts MATCH ? AND m.deleted_at IS NULL
           ORDER BY bm25(messages_fts) ASC LIMIT ?`,
        )
        .bind(ftsQuery, capped)
        .all<MessageRow & { snippet: string }>();
  return rows.results;
}

// --- audit ---

export async function audit(
  db: D1Database,
  actor: string,
  action: string,
  detail: Record<string, unknown>,
  now: string,
): Promise<void> {
  await db
    .prepare('INSERT INTO audit_log (at, actor, action, detail) VALUES (?, ?, ?, ?)')
    .bind(now, actor, action, JSON.stringify(detail))
    .run();
}
