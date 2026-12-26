import type {
  AckRow,
  AgentEventRow,
  AgentRow,
  AgentStatusRow,
  ArtifactRow,
  ChannelMemberRow,
  ChannelRow,
  CursorRow,
  MessageRow,
  RoutingDecisionRow,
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

export interface AttachmentSnapshot {
  artifact_id: string;
  name: string;
  version: number;
  filename: string;
  sha256: string;
  size: number;
  path: string;
}

// Attachments are stored twice on purpose: rows in message_attachments
// (relational truth, joinable) and a verified snapshot in meta.attachments
// so serialization / live publish need no extra query and old clients that
// only read body+meta keep working. The snapshot is server-written only.
export function attachmentSnapshot(row: ArtifactRow): AttachmentSnapshot {
  return {
    artifact_id: row.id,
    name: row.name,
    version: row.version,
    filename: row.filename,
    sha256: row.sha256,
    size: row.size,
    path: `/api/artifacts/${row.channel_id}/${row.name}/v${row.version}/${row.filename}`,
  };
}

function parseAttachments(meta: Record<string, unknown>): AttachmentSnapshot[] {
  if (!Array.isArray(meta.attachments)) return [];
  const out: AttachmentSnapshot[] = [];
  for (const item of meta.attachments) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const a = item as Record<string, unknown>;
    if (
      typeof a.artifact_id !== 'string' ||
      typeof a.name !== 'string' ||
      typeof a.version !== 'number' ||
      typeof a.filename !== 'string' ||
      typeof a.path !== 'string'
    ) {
      continue;
    }
    out.push({
      artifact_id: a.artifact_id,
      name: a.name,
      version: a.version,
      filename: a.filename,
      sha256: typeof a.sha256 === 'string' ? a.sha256 : '',
      size: typeof a.size === 'number' ? a.size : 0,
      path: a.path,
    });
  }
  return out;
}

export function serializeMessage(row: MessageRow, acks: AckRow[] = []) {
  const meta = parseMeta(row.meta);
  return {
    id: row.id,
    seq: row.seq,
    channel_seq: row.channel_seq ?? null,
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
    // [] for every pre-P1 message and for artifact-type messages.
    attachments: parseAttachments(meta),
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
  input: { id: string; name: string; topic: string; now: string; access?: string; createdBy?: string | null },
): Promise<void> {
  await db
    .prepare('INSERT INTO channels (id, name, topic, access, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(input.id, input.name, input.topic, input.access ?? 'open', input.createdBy ?? null, input.now)
    .run();
}

export function serializeChannel(row: ChannelRow, members: string[] = []) {
  return {
    id: row.id,
    name: row.name,
    topic: row.topic,
    access: row.access ?? 'open',
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    archived_at: row.archived_at ?? null,
    archived_by: row.archived_by ?? null,
    members,
  };
}

// Archive / unarchive toggle. The WHERE guard makes retries idempotent:
// archiving an already-archived channel (or unarchiving an active one)
// changes nothing and returns false, keeping the original archived_at/by.
export async function setChannelArchived(
  db: D1Database,
  input: { channelId: string; archivedAt: string | null; archivedBy: string | null },
): Promise<boolean> {
  const guard = input.archivedAt ? 'archived_at IS NULL' : 'archived_at IS NOT NULL';
  const res = await db
    .prepare(`UPDATE channels SET archived_at = ?, archived_by = ? WHERE id = ? AND ${guard}`)
    .bind(input.archivedAt, input.archivedBy, input.channelId)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

// --- channel membership (invite-only channels) ---

export async function listChannelMembers(db: D1Database, channelId: string): Promise<ChannelMemberRow[]> {
  const res = await db
    .prepare('SELECT * FROM channel_members WHERE channel_id = ? ORDER BY agent_id ASC')
    .bind(channelId)
    .all<ChannelMemberRow>();
  return res.results;
}

export async function listAllChannelMembers(db: D1Database): Promise<ChannelMemberRow[]> {
  const res = await db
    .prepare('SELECT * FROM channel_members ORDER BY channel_id ASC, agent_id ASC')
    .all<ChannelMemberRow>();
  return res.results;
}

export async function isChannelMember(db: D1Database, channelId: string, agentId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS ok FROM channel_members WHERE channel_id = ? AND agent_id = ?')
    .bind(channelId, agentId)
    .first<{ ok: number }>();
  return !!row;
}

export async function addChannelMember(
  db: D1Database,
  input: { channelId: string; agentId: string; addedBy: string; now: string },
): Promise<boolean> {
  const res = await db
    .prepare(
      'INSERT INTO channel_members (channel_id, agent_id, added_by, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(channel_id, agent_id) DO NOTHING',
    )
    .bind(input.channelId, input.agentId, input.addedBy, input.now)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

export async function removeChannelMember(db: D1Database, channelId: string, agentId: string): Promise<boolean> {
  const res = await db
    .prepare('DELETE FROM channel_members WHERE channel_id = ? AND agent_id = ?')
    .bind(channelId, agentId)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

// SQL fragment: channel row `c` is visible to agent bind `?` when it is open
// (general/decisions always count as open) or the agent is a member.
export const CHANNEL_VISIBLE_SQL = `(c.id IN ('general', 'decisions') OR COALESCE(c.access, 'open') = 'open'
  OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.agent_id = ?))`;

// Archived channels are read-only history: they never wake agents, so every
// unread / signal / events / search query joins channels as `c` and adds
// this fragment. Plain reads (GET messages, export) do not.
export const CHANNEL_ACTIVE_SQL = `c.archived_at IS NULL`;

// --- two-stage poll (agent_state version rows) ---
//
// Every write path that can change what an agent would see in /api/signal
// bumps that agent's version. Hooks poll GET /api/poll (one row) and fetch
// the full signal only on change, so idle polling costs ~1 row read instead
// of a signal snapshot. Missing a bump path means a missed wakeup, so the
// audience rules live here and are covered by test/poll.test.ts + smoke.

export interface AgentStateRow {
  agent_id: string;
  version: number;
  last_seen_at: string | null;
  updated_at: string | null;
}

export async function getAgentState(db: D1Database, agentId: string): Promise<AgentStateRow | null> {
  return db.prepare('SELECT * FROM agent_state WHERE agent_id = ?').bind(agentId).first<AgentStateRow>();
}

// Bump versions for the given agents (deduped, nulls/owner dropped: the
// owner reads via the Web UI, not /api/poll).
export async function bumpAgentVersions(
  db: D1Database,
  agentIds: Array<string | null | undefined>,
  now: string,
): Promise<void> {
  const ids = [...new Set(agentIds.filter((id): id is string => !!id && id !== 'owner'))];
  if (ids.length === 0) return;
  for (const id of ids) {
    await db
      .prepare(
        `INSERT INTO agent_state (agent_id, version, updated_at) VALUES (?, 1, ?)
         ON CONFLICT(agent_id) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at`,
      )
      .bind(id, now)
      .run();
  }
}

export async function bumpAllAgentVersions(db: D1Database, excludeActor: string, now: string): Promise<void> {
  const agents = await listAgents(db);
  await bumpAgentVersions(
    db,
    agents.filter((a) => a.role === 'muse' && !a.revoked_at && a.id !== excludeActor).map((a) => a.id),
    now,
  );
}

// Agents that can see a channel: everyone for open (general/decisions
// always count as open), members only for invite.
export async function channelAudience(db: D1Database, channel: ChannelRow): Promise<string[]> {
  const open = channel.id === 'general' || channel.id === 'decisions' || (channel.access ?? 'open') === 'open';
  if (open) {
    const agents = await listAgents(db);
    return agents.filter((a) => a.role === 'muse' && !a.revoked_at).map((a) => a.id);
  }
  const members = await listChannelMembers(db, channel.id);
  return members.map((m) => m.agent_id);
}

export async function bumpChannelAudience(
  db: D1Database,
  channel: ChannelRow,
  excludeActor: string,
  now: string,
): Promise<void> {
  const audience = await channelAudience(db, channel);
  await bumpAgentVersions(db, audience.filter((id) => id !== excludeActor), now);
}

// Record poll liveness, throttled by the caller. Does not bump version.
export async function touchAgentSeen(db: D1Database, agentId: string, now: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO agent_state (agent_id, version, last_seen_at, updated_at) VALUES (?, 0, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
    )
    .bind(agentId, now, now)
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
      // channel_seq is assigned inside the same statement (channel max+1),
      // so concurrent inserts cannot take the same per-channel number; the
      // unique (channel_id, channel_seq) index is the backstop.
      `INSERT INTO messages (id, channel_id, sender_id, type, priority, thread_id, body, assignee_id, task_status, approval_status, idempotency_key, meta, created_at, channel_seq)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              (SELECT COALESCE(MAX(channel_seq), 0) + 1 FROM messages WHERE channel_id = ?)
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
      input.channel_id,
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

// Export reads the whole channel in seq order, tombstones included (their
// body is already wiped; deleted_at marks them). Callers page with
// afterSeq = last seq seen until a short page comes back.
export async function listChannelMessagesForExport(
  db: D1Database,
  channelId: string,
  afterSeq: number,
  limit: number,
): Promise<MessageRow[]> {
  const capped = Math.max(1, Math.min(500, limit));
  const res = await db
    .prepare('SELECT * FROM messages WHERE channel_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
    .bind(channelId, afterSeq, capped)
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
       JOIN channels c ON c.id = m.channel_id
       LEFT JOIN cursors cu ON cu.agent_id = ? AND cu.channel_id = m.channel_id
       WHERE m.deleted_at IS NULL AND m.sender_id != ? AND m.seq > COALESCE(cu.last_seq, 0)
         AND ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL} ${extra}
       ORDER BY m.seq ASC LIMIT ?`,
    )
    .bind(binds[0], binds[1], agentId, ...binds.slice(2))
    .all<MessageRow>();
  return res.results;
}

export async function updateTaskAssignee(db: D1Database, id: string, assigneeId: string): Promise<void> {
  await db.prepare('UPDATE messages SET assignee_id = ? WHERE id = ?').bind(assigneeId, id).run();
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

// D1 caps bound parameters at 100 per statement; a tail=1&limit=150 feed
// load binds one placeholder per message id and 500s past 100 messages.
// Chunk every IN (...) lookup well under the cap.
const IN_CHUNK = 50;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function getMessagesByIds(db: D1Database, ids: string[]): Promise<MessageRow[]> {
  if (ids.length === 0) return [];
  const unique = [...new Set(ids)];
  const rows: MessageRow[] = [];
  for (const part of chunks(unique, IN_CHUNK)) {
    const placeholders = part.map(() => '?').join(',');
    const res = await db
      .prepare(`SELECT * FROM messages WHERE id IN (${placeholders})`)
      .bind(...part)
      .all<MessageRow>();
    rows.push(...res.results);
  }
  return rows;
}

export async function getAcksForMessages(db: D1Database, messageIds: string[]): Promise<AckRow[]> {
  if (messageIds.length === 0) return [];
  const rows: AckRow[] = [];
  for (const part of chunks(messageIds, IN_CHUNK)) {
    const placeholders = part.map(() => '?').join(',');
    const res = await db
      .prepare(`SELECT * FROM acks WHERE message_id IN (${placeholders}) ORDER BY message_id ASC, agent_id ASC`)
      .bind(...part)
      .all<AckRow>();
    rows.push(...res.results);
  }
  return rows;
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

// Idempotent: replaying the same message creation inserts nothing twice.
export async function insertMessageAttachments(
  db: D1Database,
  messageId: string,
  artifactIds: string[],
  now: string,
): Promise<void> {
  for (let i = 0; i < artifactIds.length; i++) {
    await db
      .prepare(
        `INSERT INTO message_attachments (message_id, artifact_id, position, created_at)
         VALUES (?, ?, ?, ?) ON CONFLICT(message_id, artifact_id) DO NOTHING`,
      )
      .bind(messageId, artifactIds[i], i, now)
      .run();
  }
}

export async function listMessageAttachments(
  db: D1Database,
  messageId: string,
): Promise<AttachmentSnapshot[]> {
  const res = await db
    .prepare(
      `SELECT a.* FROM message_attachments ma
       JOIN artifacts a ON a.id = ma.artifact_id
       WHERE ma.message_id = ? ORDER BY ma.position ASC`,
    )
    .bind(messageId)
    .all<ArtifactRow>();
  return res.results.map(attachmentSnapshot);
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
    usageWeeklyUsedPct: number | null;
    usageResetAt: string | null;
    usageExtraText: string | null;
    usageReportedAt: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO agent_status (agent_id, last_success_at, next_planned_at, interval_ms, max_lag_ms, updated_at,
         usage_weekly_used_pct, usage_reset_at, usage_extra_text, usage_reported_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         last_success_at = excluded.last_success_at,
         next_planned_at = excluded.next_planned_at,
         interval_ms = excluded.interval_ms,
         max_lag_ms = excluded.max_lag_ms,
         updated_at = excluded.updated_at,
         usage_weekly_used_pct = excluded.usage_weekly_used_pct,
         usage_reset_at = excluded.usage_reset_at,
         usage_extra_text = excluded.usage_extra_text,
         usage_reported_at = excluded.usage_reported_at`,
    )
    .bind(
      input.agentId, input.lastSuccessAt, input.nextPlannedAt, input.intervalMs, input.maxLagMs, input.now,
      input.usageWeeklyUsedPct, input.usageResetAt, input.usageExtraText, input.usageReportedAt,
    )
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
       JOIN messages m ON m.id = e.message_id
       JOIN channels c ON c.id = m.channel_id
       LEFT JOIN event_cursors ec ON ec.agent_id = e.agent_id
       WHERE e.agent_id = ? AND e.seq > COALESCE(ec.last_seq, 0)
         AND ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL}
       ORDER BY e.seq ASC LIMIT ?`,
    )
    .bind(agentId, agentId, capped)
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
  // D1 bills rows read, and agents poll this every ~15s: never join the whole
  // messages table. Correlated subqueries on idx_messages_channel_seq read
  // only rows past the agent's cursor (plus the latest row per channel).
  // 2026-12-27: the previous full join exhausted the D1 free-tier daily
  // row-read limit and every authenticated API returned 500 until UTC midnight.
  const channelRows = await db
    .prepare(
      `SELECT c.id AS channel_id,
         (SELECT COUNT(*) FROM messages m
           WHERE m.channel_id = c.id AND m.seq > COALESCE(cu.last_seq, 0)
             AND m.sender_id != ? AND m.deleted_at IS NULL) AS unread,
         (SELECT COALESCE(MAX(m.seq), 0) FROM messages m
           WHERE m.channel_id = c.id AND m.sender_id != ? AND m.deleted_at IS NULL) AS latest_seq,
         COALESCE(cu.last_seq, 0) AS cursor
       FROM channels c
       LEFT JOIN cursors cu ON cu.agent_id = ? AND cu.channel_id = c.id
       WHERE ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL}
       ORDER BY c.id ASC`,
    )
    .bind(agentId, agentId, agentId, agentId)
    .all<{ channel_id: string; unread: number; latest_seq: number; cursor: number }>();

  const required = await db
    .prepare(
      `SELECT m.id FROM messages m
       JOIN channels c ON c.id = m.channel_id
       LEFT JOIN acks a ON a.message_id = m.id AND a.agent_id = ?
       WHERE m.assignee_id = ? AND m.deleted_at IS NULL AND m.sender_id != ?
         AND m.type IN ('task', 'notify', 'approval_request')
         AND a.message_id IS NULL
         AND ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL}
       ORDER BY m.seq ASC LIMIT 100`,
    )
    .bind(agentId, agentId, agentId, agentId)
    .all<{ id: string }>();

  const pending = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages m
       JOIN channels c ON c.id = m.channel_id
       WHERE m.assignee_id = ? AND m.type = 'task' AND m.deleted_at IS NULL
         AND COALESCE(m.task_status, 'todo') != 'done'
         AND ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL}`,
    )
    .bind(agentId, agentId)
    .first<{ n: number }>();

  // Unread items: per-channel range reads on idx_messages_channel_seq, only
  // for channels that actually have unread rows. The previous single query
  // (JOIN + ORDER BY priority) scanned the whole messages table per poll.
  const unreadChannels = channelRows.results.filter((r) => Number(r.unread ?? 0) > 0);
  const itemRows: Array<Record<string, unknown>> = [];
  if (unreadChannels.length > 0) {
    for (const r of unreadChannels) {
      const res = await db
        .prepare(
          `SELECT m.id, m.seq, m.channel_id, m.type, m.priority, m.sender_id, m.thread_id, m.assignee_id, m.created_at
           FROM messages m
           WHERE m.channel_id = ? AND m.seq > ? AND m.deleted_at IS NULL AND m.sender_id != ?
           ORDER BY m.seq ASC`,
        )
        .bind(r.channel_id, Number(r.cursor ?? 0), agentId)
        .all<Record<string, unknown>>();
      itemRows.push(...res.results);
    }
    itemRows.sort(
      (a, b) => Number(b.priority ?? 0) - Number(a.priority ?? 0) || Number(a.seq ?? 0) - Number(b.seq ?? 0),
    );
  }
  const items = { results: itemRows.slice(0, 20) };

  const updateTotal = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM agent_events e
       JOIN messages m ON m.id = e.message_id
       JOIN channels c ON c.id = m.channel_id
       LEFT JOIN event_cursors ec ON ec.agent_id = e.agent_id
       WHERE e.agent_id = ? AND e.seq > COALESCE(ec.last_seq, 0)
         AND ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL}`,
    )
    .bind(agentId, agentId)
    .first<{ n: number }>();

  const updateItems = await db
    .prepare(
      `SELECT e.seq, e.message_id, e.reason FROM agent_events e
       JOIN messages m ON m.id = e.message_id
       JOIN channels c ON c.id = m.channel_id
       LEFT JOIN event_cursors ec ON ec.agent_id = e.agent_id
       WHERE e.agent_id = ? AND e.seq > COALESCE(ec.last_seq, 0)
         AND ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL}
       ORDER BY e.seq ASC LIMIT 20`,
    )
    .bind(agentId, agentId)
    .all<{ seq: number; message_id: string; reason: string }>();

  // Totals derive from the per-channel rows and the priority-ordered items
  // (first item carries the highest unread priority); no extra scan.
  const firstPriority = items.results[0]?.priority;
  return {
    channels: channelRows.results.map((r) => ({
      channel_id: r.channel_id,
      unread: Number(r.unread ?? 0),
      latest_seq: Number(r.latest_seq ?? 0),
      cursor: Number(r.cursor ?? 0),
    })),
    unread: channelRows.results.reduce((sum, r) => sum + Number(r.unread ?? 0), 0),
    highest_priority:
      firstPriority === null || firstPriority === undefined ? null : Number(firstPriority),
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
  visibleToAgentId: string | null = null,
): Promise<Array<MessageRow & { snippet: string }>> {
  const capped = Math.max(1, Math.min(100, limit));
  const where: string[] = ['messages_fts MATCH ?', 'm.deleted_at IS NULL', CHANNEL_ACTIVE_SQL];
  const binds: unknown[] = [ftsQuery];
  if (channelId) {
    where.push('m.channel_id = ?');
    binds.push(channelId);
  }
  if (visibleToAgentId) {
    where.push(CHANNEL_VISIBLE_SQL);
    binds.push(visibleToAgentId);
  }
  binds.push(capped);
  const rows = await db
    .prepare(
      `SELECT m.*, snippet(messages_fts, 1, '<<', '>>', '...', 12) AS snippet
       FROM messages_fts JOIN messages m ON m.seq = messages_fts.rowid
       JOIN channels c ON c.id = m.channel_id
       WHERE ${where.join(' AND ')}
       ORDER BY bm25(messages_fts) ASC LIMIT ?`,
    )
    .bind(...binds)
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

// --- Gemini Decision shadow routing ---

export function serializeRoutingDecision(row: RoutingDecisionRow) {
  let probabilities: Record<string, number> = {};
  try {
    probabilities = JSON.parse(row.probabilities) as Record<string, number>;
  } catch {
    probabilities = {};
  }
  return {
    message_id: row.message_id,
    judged_by: row.judged_by,
    model: row.model,
    rule_version: row.rule_version,
    choice: row.choice,
    probabilities,
    confidence: row.confidence,
    margin: row.margin,
    fallback: row.fallback !== 0,
    context_from_seq: row.context_from_seq,
    context_to_seq: row.context_to_seq,
    created_at: row.created_at,
  };
}

export async function getRoutingDecision(db: D1Database, messageId: string): Promise<RoutingDecisionRow | null> {
  return db.prepare('SELECT * FROM routing_decisions WHERE message_id = ?').bind(messageId).first<RoutingDecisionRow>();
}

// First judge wins: a second judgment for the same message is a no-op and
// the caller returns the stored row (shadow data must not be overwritten
// after the actual responder is known).
export async function insertRoutingDecisionIfNew(db: D1Database, row: RoutingDecisionRow): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO routing_decisions
         (message_id, judged_by, model, rule_version, choice, probabilities, confidence, margin, fallback,
          context_from_seq, context_to_seq, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.message_id, row.judged_by, row.model, row.rule_version, row.choice, row.probabilities,
      row.confidence, row.margin, row.fallback, row.context_from_seq, row.context_to_seq, row.created_at,
    )
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

export interface RoutingDecisionWithActual extends RoutingDecisionRow {
  message_seq: number;
  channel_id: string;
  actual_agent: string | null;
}

export async function listRoutingDecisions(db: D1Database, limit: number): Promise<RoutingDecisionWithActual[]> {
  const res = await db
    .prepare(
      `SELECT r.*, m.seq AS message_seq, m.channel_id AS channel_id,
              (SELECT a.agent_id FROM acks a
                WHERE a.message_id = r.message_id AND a.state = 'working'
                ORDER BY a.created_at ASC LIMIT 1) AS actual_agent
         FROM routing_decisions r
         JOIN messages m ON m.id = r.message_id
        ORDER BY m.seq DESC LIMIT ?`,
    )
    .bind(Math.max(1, Math.min(500, limit)))
    .all<RoutingDecisionWithActual>();
  return res.results;
}

// Context for the judge: the target message plus up to `limit` preceding
// messages in the same channel (oldest first), so "それって"-style short
// posts can be interpreted. Attachments are never included.
export async function listChannelMessagesBefore(
  db: D1Database,
  channelId: string,
  beforeSeq: number,
  limit: number,
): Promise<MessageRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM messages
        WHERE channel_id = ? AND seq < ? AND deleted_at IS NULL
        ORDER BY seq DESC LIMIT ?`,
    )
    .bind(channelId, beforeSeq, Math.max(1, Math.min(50, limit)))
    .all<MessageRow>();
  return res.results.reverse();
}

// How many messages each agent currently holds a working ack on.
export async function countWorkingAcksByAgent(db: D1Database): Promise<Record<string, number>> {
  const res = await db
    .prepare("SELECT agent_id, COUNT(*) AS n FROM acks WHERE state = 'working' GROUP BY agent_id")
    .all<{ agent_id: string; n: number }>();
  const out: Record<string, number> = {};
  for (const row of res.results) out[row.agent_id] = Number(row.n);
  return out;
}
