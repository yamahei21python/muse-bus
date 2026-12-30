import type {
  AckRow,
  AgentEventRow,
  AgentRow,
  AgentStatusRow,
  AgentResolutionRow,
  ArtifactRow,
  ChannelMemberRow,
  ChannelRow,
  CursorRow,
  MessageClaimRow,
  MessageResolutionRow,
  MessageRow,
  RoutingDecisionRow,
  OwnerNotificationStateRow,
  PushSubscriptionRow,
  TaskDispatchRow,
  WakeLogRow,
} from './types';
import type { AckState, MessageType, ReplyPolicy, TaskStatus, WorkerDoneOutcome } from './validate';
import { computeSilentDeath } from './validate';
import { routingWakeEligible } from './routing';
import {
  computeChannelStates,
  evaluateStaleWorking,
  messageLink,
  STALE_WORKING_MS,
  type ChannelStateView,
  type NeedsItem,
  type WaitingItem,
} from './controlTower';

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

export function parseBlockedBy(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0);
  } catch {
    return [];
  }
}

export function serializeAck(a: AckRow) {
  return {
    agent_id: a.agent_id,
    state: a.state,
    note: a.note,
    dispatch_id: a.dispatch_id ?? null,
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

export function isAskRow(row: { type: string; ask_status?: string | null }): boolean {
  // Stored as type='discuss' + ask_status for additive migration compatibility; API exposes type='ask'.
  return row.type === 'ask' || (row.ask_status !== null && row.ask_status !== undefined);
}

export function serializeMessage(row: MessageRow, acks: AckRow[] = []) {
  const meta = parseMeta(row.meta);
  return {
    id: row.id,
    seq: row.seq,
    channel_seq: row.channel_seq ?? null,
    channel_id: row.channel_id,
    sender_id: row.sender_id,
    type: isAskRow(row) ? 'ask' : row.type,
    priority: row.priority,
    thread_id: row.thread_id,
    body: row.body,
    assignee_id: row.assignee_id,
    task_status: row.task_status,
    approval_status: row.approval_status,
    approval_decided_by: row.approval_decided_by,
    approval_decided_at: row.approval_decided_at,
    approval_note: row.approval_note,
    ask_status: row.ask_status ?? null,
    ask_answer: row.ask_answer ?? null,
    ask_answered_by: row.ask_answered_by ?? null,
    ask_answered_at: row.ask_answered_at ?? null,
    dispatch_id: typeof meta.dispatch_id === 'string' ? meta.dispatch_id : null,
    dispatch_status: typeof meta.dispatch_status === 'string' ? meta.dispatch_status : null,
    worker_done: meta.worker_done !== undefined ? meta.worker_done : null,
    pointer: typeof meta.pointer === 'string' ? meta.pointer : null,
    // [] for every pre-P1 message and for artifact-type messages.
    attachments: parseAttachments(meta),
    reply_policy: row.reply_policy ?? null,
    superseded_by: row.superseded_by ?? null,
    pinned_at: row.pinned_at ?? null,
    pinned_by: row.pinned_by ?? null,
    pinned: !!row.pinned_at,
    routing: row.routing_mode
      ? {
          mode: row.routing_mode,
          target: row.routing_target ?? null,
          escalate_at: row.routing_escalate_at ?? null,
          fallback_reason: row.routing_fallback_reason ?? null,
        }
      : null,
    gate: row.gate_status
      ? {
          status: row.gate_status,
          reason: row.gate_reason ?? '',
          decision_id: row.gate_decision_id ?? null,
          updated_at: row.gate_updated_at ?? null,
        }
      : null,
    blocked_by: parseBlockedBy(row.blocked_by),
    blocked: !!row.blocked,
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

export async function canAccessChannel(
  db: D1Database,
  channel: ChannelRow,
  opts: { isOwner: boolean; agentId: string | null },
): Promise<boolean> {
  if (opts.isOwner) return true;
  if ((channel.access ?? 'open') !== 'invite') return true;
  if (!opts.agentId) return false;
  return isChannelMember(db, channel.id, opts.agentId);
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

// Signal / receive path control read: one query for both flags. Default DB
// has only agents_paused (1 row, same as isPaused); the routing_enabled row
// only exists after the owner toggle has been used (1 extra row).
export async function getControlSettings(
  db: D1Database,
): Promise<{ paused: boolean; routingEnabledSetting: string | null }> {
  const res = await db
    .prepare("SELECT key, value FROM settings WHERE key IN ('agents_paused', 'routing_enabled')")
    .all<{ key: string; value: string }>();
  let paused = false;
  let routingEnabledSetting: string | null = null;
  for (const row of res.results) {
    if (row.key === 'agents_paused') paused = row.value === '1';
    else if (row.key === 'routing_enabled') routingEnabledSetting = row.value;
  }
  return { paused, routingEnabledSetting };
}

export async function listAgentStates(db: D1Database): Promise<AgentStateRow[]> {
  const res = await db.prepare('SELECT * FROM agent_state').all<AgentStateRow>();
  return res.results;
}

// Peer unread summary (Phase D, /api/peers on-demand): caller-visible active
// channels only, latest message seq per channel (no bodies/cursors).
export async function getVisibleChannelLatestSeqs(
  db: D1Database,
  agentId: string,
): Promise<Array<{ channel_id: string; latest_seq: number }>> {
  const res = await db
    .prepare(
      `SELECT c.id AS channel_id,
         (SELECT COALESCE(MAX(m.seq), 0) FROM messages m
           WHERE m.channel_id = c.id AND m.deleted_at IS NULL) AS latest_seq
       FROM channels c
       WHERE ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL}
       ORDER BY c.id ASC`,
    )
    .bind(agentId)
    .all<{ channel_id: string; latest_seq: number }>();
  return res.results.map((r) => ({ channel_id: r.channel_id, latest_seq: Number(r.latest_seq ?? 0) }));
}

export async function listVisibleChannelCursors(
  db: D1Database,
  agentId: string,
): Promise<Array<{ agent_id: string; channel_id: string; last_seq: number }>> {
  const res = await db
    .prepare(
      `SELECT cu.agent_id, cu.channel_id, cu.last_seq
       FROM cursors cu
       JOIN channels c ON c.id = cu.channel_id
       WHERE ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL}`,
    )
    .bind(agentId)
    .all<{ agent_id: string; channel_id: string; last_seq: number }>();
  return res.results.map((r) => ({
    agent_id: r.agent_id,
    channel_id: r.channel_id,
    last_seq: Number(r.last_seq ?? 0),
  }));
}

export async function updateMessageRoutingEscalation(
  db: D1Database,
  messageId: string,
  escalateAt: string | null,
): Promise<void> {
  await db
    .prepare('UPDATE messages SET routing_escalate_at = ? WHERE id = ?')
    .bind(escalateAt, messageId)
    .run();
}

export async function listRecentChannelMessages(
  db: D1Database,
  channelId: string,
  limit = 10,
): Promise<MessageRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM messages
        WHERE channel_id = ? AND deleted_at IS NULL
        ORDER BY seq DESC LIMIT ?`,
    )
    .bind(channelId, Math.max(1, Math.min(50, limit)))
    .all<MessageRow>();
  return res.results.reverse();
}

// --- messages ---

export async function getMessage(db: D1Database, id: string): Promise<MessageRow | null> {
  return db
    .prepare(
      'SELECT m.*, rd.fallback_reason AS routing_fallback_reason FROM messages m LEFT JOIN routing_decisions rd ON rd.message_id = m.id WHERE m.id = ?',
    )
    .bind(id)
    .first<MessageRow>();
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
  ask_status?: string | null;
  reply_policy?: ReplyPolicy | null;
  routing_mode?: string | null;
  routing_target?: string | null;
  routing_escalate_at?: string | null;
  blocked_by?: string;
  blocked?: number;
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
      `INSERT INTO messages (id, channel_id, sender_id, type, priority, thread_id, body, assignee_id, task_status, approval_status, ask_status, reply_policy, routing_mode, routing_target, routing_escalate_at, blocked_by, blocked, idempotency_key, meta, created_at, channel_seq)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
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
      input.ask_status ?? null,
      input.reply_policy ?? null,
      input.routing_mode ?? null,
      input.routing_target ?? null,
      input.routing_escalate_at ?? null,
      input.blocked_by ?? '[]',
      input.blocked ?? 0,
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
  beforeSeq?: number;
  limit: number;
  type?: string;
  threadRoot?: string;
  tail?: boolean;
  pinnedOnly?: boolean;
  excludeSuperseded?: boolean;
}

export async function listMessages(db: D1Database, opts: ListMessagesOpts): Promise<MessageRow[]> {
  const limit = Math.max(1, Math.min(200, opts.limit));

  if (opts.threadRoot) {
    if (opts.afterSeq !== undefined && opts.afterSeq > 0) {
      // Incremental thread safety poll: only replies newer than the last seq.
      const res = await db
        .prepare(
          'SELECT m.*, rd.fallback_reason AS routing_fallback_reason FROM messages m LEFT JOIN routing_decisions rd ON rd.message_id = m.id WHERE m.thread_id = ? AND m.seq > ? AND m.deleted_at IS NULL ORDER BY m.seq ASC LIMIT ?',
        )
        .bind(opts.threadRoot, opts.afterSeq, limit)
        .all<MessageRow>();
      return res.results;
    }
    const res = await db
      .prepare(
        'SELECT m.*, rd.fallback_reason AS routing_fallback_reason FROM messages m LEFT JOIN routing_decisions rd ON rd.message_id = m.id WHERE (m.id = ? OR m.thread_id = ?) AND m.deleted_at IS NULL ORDER BY m.seq ASC LIMIT ?',
      )
      .bind(opts.threadRoot, opts.threadRoot, limit)
      .all<MessageRow>();
    return res.results;
  }

  const where: string[] = ['m.deleted_at IS NULL'];
  const params: unknown[] = [];
  if (opts.channelId) {
    where.push('m.channel_id = ?');
    params.push(opts.channelId);
  }
  if (opts.type) {
    if (opts.type === 'ask') {
      where.push('m.ask_status IS NOT NULL');
    } else if (opts.type === 'discuss') {
      where.push("m.type = 'discuss' AND m.ask_status IS NULL");
    } else if (opts.type === 'task') {
      where.push("m.type = 'task'");
    } else {
      where.push('m.type = ?');
      params.push(opts.type);
    }
  }
  if (opts.pinnedOnly) where.push('m.pinned_at IS NOT NULL');
  if (opts.excludeSuperseded) where.push('m.superseded_by IS NULL');

  if (opts.tail) {
    const res = await db
      .prepare(`SELECT m.*, rd.fallback_reason AS routing_fallback_reason FROM messages m LEFT JOIN routing_decisions rd ON rd.message_id = m.id WHERE ${where.join(' AND ')} ORDER BY m.seq DESC LIMIT ?`)
      .bind(...params, limit)
      .all<MessageRow>();
    return res.results.reverse();
  }

  if (opts.beforeSeq !== undefined && opts.beforeSeq > 0) {
    where.push('m.seq < ?');
    params.push(opts.beforeSeq);
    const res = await db
      .prepare(`SELECT m.*, rd.fallback_reason AS routing_fallback_reason FROM messages m LEFT JOIN routing_decisions rd ON rd.message_id = m.id WHERE ${where.join(' AND ')} ORDER BY m.seq DESC LIMIT ?`)
      .bind(...params, limit)
      .all<MessageRow>();
    return res.results.reverse();
  }

  where.push('m.seq > ?');
  params.push(opts.afterSeq ?? 0);
  const res = await db
    .prepare(`SELECT m.*, rd.fallback_reason AS routing_fallback_reason FROM messages m LEFT JOIN routing_decisions rd ON rd.message_id = m.id WHERE ${where.join(' AND ')} ORDER BY m.seq ASC LIMIT ?`)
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

export async function getMessageByChannelSeq(
  db: D1Database,
  channelId: string,
  seq: number,
): Promise<MessageRow | null> {
  return db
    .prepare('SELECT * FROM messages WHERE channel_id = ? AND seq = ? AND deleted_at IS NULL')
    .bind(channelId, seq)
    .first<MessageRow>();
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
       WHERE m.deleted_at IS NULL AND m.blocked = 0 AND m.sender_id != ? AND m.seq > COALESCE(cu.last_seq, 0)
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
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE messages SET approval_status = ?, approval_decided_by = ?, approval_decided_at = ?, approval_note = ?
       WHERE id = ? AND type = 'approval_request' AND approval_status = 'pending' AND deleted_at IS NULL`,
    )
    .bind(input.status, input.by, input.at, input.note, input.id)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

// --- ask answers (first resolution kept) ---

export async function answerAsk(
  db: D1Database,
  input: { id: string; answer: string; by: string; at: string; idempotencyKey: string | null },
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE messages SET ask_status = 'answered', ask_answer = ?, ask_answer_key = ?, ask_answered_by = ?, ask_answered_at = ?
       WHERE id = ? AND (ask_status IS NOT NULL OR type = 'ask') AND COALESCE(ask_status, 'pending') = 'pending' AND deleted_at IS NULL`,
    )
    .bind(input.answer, input.idempotencyKey, input.by, input.at, input.id)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

// --- task dispatches (fencing) ---

export async function getDispatch(db: D1Database, dispatchId: string): Promise<TaskDispatchRow | null> {
  return db.prepare('SELECT * FROM task_dispatches WHERE dispatch_id = ?').bind(dispatchId).first<TaskDispatchRow>();
}

export async function getActiveDispatch(db: D1Database, messageId: string): Promise<TaskDispatchRow | null> {
  return db
    .prepare("SELECT * FROM task_dispatches WHERE message_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1")
    .bind(messageId)
    .first<TaskDispatchRow>();
}

export async function findDispatchByMessageKey(
  db: D1Database,
  messageId: string,
  idempotencyKey: string,
): Promise<TaskDispatchRow | null> {
  return db
    .prepare('SELECT * FROM task_dispatches WHERE message_id = ? AND idempotency_key = ?')
    .bind(messageId, idempotencyKey)
    .first<TaskDispatchRow>();
}

export async function insertInitialDispatch(
  db: D1Database,
  input: { dispatchId: string; messageId: string; agentId: string; now: string },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO task_dispatches (dispatch_id, message_id, agent_id, status, termination, outcome, created_at, updated_at, ended_at, idempotency_key)
       VALUES (?, ?, ?, 'active', NULL, NULL, ?, ?, NULL, NULL)
       ON CONFLICT(dispatch_id) DO NOTHING`,
    )
    .bind(input.dispatchId, input.messageId, input.agentId, input.now, input.now)
    .run();
}

export async function rotateDispatch(
  db: D1Database,
  input: { messageId: string; agentId: string; newDispatchId: string; idempotencyKey: string; now: string },
): Promise<{ inserted: boolean; superseded: string | null }> {
  const active = await getActiveDispatch(db, input.messageId);
  const stmtOld = db
    .prepare(
      `UPDATE task_dispatches SET status = 'stale', updated_at = ?
       WHERE message_id = ? AND status = 'active'`,
    )
    .bind(input.now, input.messageId);
  const stmtNew = db
    .prepare(
      `INSERT INTO task_dispatches (dispatch_id, message_id, agent_id, status, termination, outcome, created_at, updated_at, ended_at, idempotency_key)
       VALUES (?, ?, ?, 'active', NULL, NULL, ?, ?, NULL, ?)`,
    )
    .bind(input.newDispatchId, input.messageId, input.agentId, input.now, input.now, input.idempotencyKey);
  try {
    await db.batch([stmtOld, stmtNew]);
    return { inserted: true, superseded: active?.dispatch_id ?? null };
  } catch (err) {
    const existing = await findDispatchByMessageKey(db, input.messageId, input.idempotencyKey);
    if (existing) return { inserted: false, superseded: null };
    throw err;
  }
}

export async function completeTaskWithWorkerDone(
  db: D1Database,
  input: {
    messageId: string;
    dispatchId: string;
    idempotencyKey: string;
    outcome: WorkerDoneOutcome;
    meta: Record<string, unknown>;
    now: string;
  },
): Promise<boolean> {
  const stmtDispatch = db
    .prepare(
      `UPDATE task_dispatches
       SET status = 'settled', termination = 'settled', outcome = ?, idempotency_key = ?, updated_at = ?, ended_at = ?
       WHERE dispatch_id = ? AND message_id = ? AND status = 'active'`,
    )
    .bind(input.outcome, input.idempotencyKey, input.now, input.now, input.dispatchId, input.messageId);
  const stmtMessage = db
    .prepare(
      `UPDATE messages SET task_status = 'done', meta = ?
       WHERE id = ? AND type = 'task' AND deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM task_dispatches WHERE dispatch_id = ? AND status = 'settled')`,
    )
    .bind(JSON.stringify(input.meta), input.messageId, input.dispatchId);
  const results = await db.batch([stmtDispatch, stmtMessage]);
  return Number(results[0]?.meta?.changes ?? 0) > 0;
}

export async function terminateDispatch(
  db: D1Database,
  input: {
    messageId: string;
    dispatchId: string;
    termination: 'ended' | 'destroyed';
    idempotencyKey: string;
    now: string;
  },
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE task_dispatches
       SET status = ?, termination = ?, idempotency_key = ?, updated_at = ?, ended_at = ?
       WHERE dispatch_id = ? AND message_id = ? AND status = 'active'`,
    )
    .bind(input.termination, input.termination, input.idempotencyKey, input.now, input.now, input.dispatchId, input.messageId)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}


// --- owner resolutions for needs-you items ---

export async function getResolution(db: D1Database, itemKey: string): Promise<MessageResolutionRow | null> {
  return db.prepare('SELECT * FROM message_resolutions WHERE item_key = ?').bind(itemKey).first<MessageResolutionRow>();
}

export async function listResolutionKeys(db: D1Database): Promise<Set<string>> {
  const res = await db.prepare('SELECT item_key FROM message_resolutions').all<{ item_key: string }>();
  return new Set(res.results.map((r) => r.item_key));
}

export async function insertResolutionIfNew(
  db: D1Database,
  input: {
    itemKey: string;
    messageId: string;
    kind: string;
    resolvedBy: string;
    note: string;
    resolvedAt: string;
    idempotencyKey: string | null;
  },
): Promise<{ inserted: boolean; row: MessageResolutionRow }> {
  const res = await db
    .prepare(
      `INSERT INTO message_resolutions (item_key, message_id, kind, resolved_by, note, resolved_at, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_key) DO NOTHING`,
    )
    .bind(input.itemKey, input.messageId, input.kind, input.resolvedBy, input.note, input.resolvedAt, input.idempotencyKey)
    .run();
  const inserted = Number(res.meta?.changes ?? 0) > 0;
  const row = await getResolution(db, input.itemKey);
  if (!row) throw new Error('resolution insert failed');
  return { inserted, row };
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
         AND NOT (m.type = 'discuss' AND m.ask_status IS NOT NULL)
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
  input: {
    messageId: string;
    agentId: string;
    state: AckState;
    note: string;
    dispatchId?: string | null;
    createdAt: string;
    now: string;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO acks (message_id, agent_id, state, note, dispatch_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id, agent_id) DO UPDATE SET
         state = excluded.state,
         note = excluded.note,
         dispatch_id = COALESCE(excluded.dispatch_id, acks.dispatch_id),
         updated_at = excluded.updated_at`,
    )
    .bind(input.messageId, input.agentId, input.state, input.note, input.dispatchId ?? null, input.createdAt, input.now)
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
  importance: 'high' | 'normal' | 'low' = 'normal',
): Promise<void> {
  if (!targetAgentId || targetAgentId === 'owner') return;
  await db
    .prepare('INSERT INTO agent_events (agent_id, message_id, reason, importance, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(targetAgentId, messageId, reason, importance, now)
    .run();
}

export async function getUnreadEvents(
  db: D1Database,
  agentId: string,
  limit: number,
): Promise<Array<AgentEventRow & { message_seq?: number | null }>> {
  const capped = Math.max(1, Math.min(100, limit));
  const res = await db
    .prepare(
      `SELECT e.seq, e.agent_id, e.message_id, e.reason, COALESCE(e.importance, 'normal') AS importance, e.created_at, m.seq AS message_seq
       FROM agent_events e
       JOIN messages m ON m.id = e.message_id
       JOIN channels c ON c.id = m.channel_id
       LEFT JOIN event_cursors ec ON ec.agent_id = e.agent_id
       WHERE e.agent_id = ? AND e.seq > COALESCE(ec.last_seq, 0)
         AND ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL}
       ORDER BY e.seq ASC LIMIT ?`,
    )
    .bind(agentId, agentId, capped)
    .all<AgentEventRow & { message_seq?: number | null }>();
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
  wake_updates: number;
  update_items: Array<{ seq: number; message_id: string; reason: string; importance: string; message_seq: number | null }>;
  next_escalation_at: string | null;
}

export async function getSignalSnapshot(
  db: D1Database,
  agentId: string,
  opts: { nowMs?: number; routingEnabled?: boolean } = {},
): Promise<SignalSnapshot> {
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
             AND m.sender_id != ? AND m.deleted_at IS NULL AND m.superseded_by IS NULL
             AND m.blocked = 0) AS unread,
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
       WHERE m.assignee_id = ? AND m.deleted_at IS NULL AND m.blocked = 0 AND m.sender_id != ?
         AND m.type IN ('task', 'notify', 'approval_request')
         AND (m.type != 'task' OR COALESCE(m.task_status, 'todo') != 'done')
         AND COALESCE(m.reply_policy, CASE m.type WHEN 'notify' THEN 'required' WHEN 'discuss' THEN 'optional' ELSE 'required' END) = 'required'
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
       WHERE m.assignee_id = ? AND m.type = 'task' AND m.deleted_at IS NULL AND m.blocked = 0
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
  const routingEnabled = opts.routingEnabled ?? true;
  const routingNowMs = opts.nowMs ?? Date.now();
  let nextEscalationMs: number | null = null;
  if (unreadChannels.length > 0) {
    for (const r of unreadChannels) {
      const res = await db
        .prepare(
          `SELECT m.id, m.seq, m.channel_id,
              CASE WHEN m.ask_status IS NOT NULL THEN 'ask' ELSE m.type END AS type,
              m.priority, m.sender_id, m.thread_id, m.assignee_id, m.created_at,
              COALESCE(m.reply_policy, CASE m.type WHEN 'notify' THEN 'required' WHEN 'discuss' THEN 'optional' ELSE 'required' END) AS reply_policy,
              m.routing_mode, m.routing_target, m.routing_escalate_at
           FROM messages m
           WHERE m.channel_id = ? AND m.seq > ? AND m.deleted_at IS NULL AND m.blocked = 0
             AND m.sender_id != ? AND m.superseded_by IS NULL
           ORDER BY m.seq ASC`,
        )
        .bind(r.channel_id, Number(r.cursor ?? 0), agentId)
        .all<Record<string, unknown>>();
      for (const row of res.results) {
        // Phase D: routed messages only wake the target; others stay unread
        // (no extra query, no extra rows — routing columns ride this SELECT).
        if (
          !routingWakeEligible(
            {
              routing_mode: row.routing_mode as string | null | undefined,
              routing_target: row.routing_target as string | null | undefined,
              routing_escalate_at: row.routing_escalate_at as string | null | undefined,
            },
            agentId,
            routingNowMs,
            routingEnabled,
          )
        ) {
          // Non-target agent waiting on a routed message: remember the next
          // escalation deadline so the hook can re-fetch signal at that time
          // even though the version row does not change with wall clock.
          if (row.routing_mode === 'single' && typeof row.routing_escalate_at === 'string') {
            const t = Date.parse(row.routing_escalate_at);
            if (Number.isFinite(t) && t > routingNowMs && (nextEscalationMs === null || t < nextEscalationMs)) {
              nextEscalationMs = t;
            }
          }
          continue;
        }
        const { routing_mode: _rm, routing_target: _rt, routing_escalate_at: _re, ...clean } = row;
        itemRows.push(clean);
      }
    }
    itemRows.sort(
      (a, b) => Number(b.priority ?? 0) - Number(a.priority ?? 0) || Number(a.seq ?? 0) - Number(b.seq ?? 0),
    );
  }
  const items = { results: itemRows.slice(0, 20) };

  const updateTotal = await db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN COALESCE(e.importance, 'normal') != 'low' THEN 1 ELSE 0 END), 0) AS wake_n FROM agent_events e
       JOIN messages m ON m.id = e.message_id
       JOIN channels c ON c.id = m.channel_id
       LEFT JOIN event_cursors ec ON ec.agent_id = e.agent_id
       WHERE e.agent_id = ? AND e.seq > COALESCE(ec.last_seq, 0)
         AND ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL}`,
    )
    .bind(agentId, agentId)
    .first<{ n: number; wake_n: number }>();

  const updateItems = await db
    .prepare(
      `SELECT e.seq, e.message_id, e.reason, COALESCE(e.importance, 'normal') AS importance, m.seq AS message_seq FROM agent_events e
       JOIN messages m ON m.id = e.message_id
       JOIN channels c ON c.id = m.channel_id
       LEFT JOIN event_cursors ec ON ec.agent_id = e.agent_id
       WHERE e.agent_id = ? AND e.seq > COALESCE(ec.last_seq, 0)
         AND ${CHANNEL_VISIBLE_SQL} AND ${CHANNEL_ACTIVE_SQL}
       ORDER BY e.seq ASC LIMIT 20`,
    )
    .bind(agentId, agentId)
    .all<{ seq: number; message_id: string; reason: string; importance: string; message_seq: number | null }>();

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
    wake_updates: Number(updateTotal?.wake_n ?? 0),
    update_items: updateItems.results.map((r) => ({
      seq: Number(r.seq),
      message_id: r.message_id,
      reason: r.reason,
      importance: r.importance || 'normal',
      message_seq: r.message_seq === null || r.message_seq === undefined ? null : Number(r.message_seq),
    })),
    next_escalation_at: nextEscalationMs === null ? null : new Date(nextEscalationMs).toISOString(),
  };
}

// --- message claims / atomic inbox ---

export async function getClaim(db: D1Database, messageId: string): Promise<MessageClaimRow | null> {
  return db.prepare('SELECT * FROM message_claims WHERE message_id = ?').bind(messageId).first<MessageClaimRow>();
}

export async function claimMessage(
  db: D1Database,
  input: { messageId: string; agentId: string; claimToken: string; ttlSeconds: number; idempotencyKey: string | null; nowMs: number },
): Promise<
  | { ok: true; claim: MessageClaimRow; deduplicated: boolean }
  | { ok: false; conflict: true; claim: MessageClaimRow }
> {
  const now = new Date(input.nowMs).toISOString();
  const expiresAt = new Date(input.nowMs + input.ttlSeconds * 1000).toISOString();
  const res = await db
    .prepare(
      `INSERT INTO message_claims (message_id, agent_id, claim_token, claimed_at, expires_at, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET
         agent_id = excluded.agent_id,
         claim_token = excluded.claim_token,
         claimed_at = excluded.claimed_at,
         expires_at = excluded.expires_at,
         idempotency_key = excluded.idempotency_key
       WHERE message_claims.expires_at <= ?`,
    )
    .bind(input.messageId, input.agentId, input.claimToken, now, expiresAt, input.idempotencyKey, now)
    .run();
  const changed = Number(res.meta?.changes ?? 0) > 0;
  const row = await getClaim(db, input.messageId);
  if (!row) throw new Error('claim upsert failed');
  if (changed) return { ok: true, claim: row, deduplicated: false };
  if (row.agent_id === input.agentId && row.claim_token === input.claimToken) {
    return { ok: true, claim: row, deduplicated: true };
  }
  return { ok: false, conflict: true, claim: row };
}

export async function releaseClaim(
  db: D1Database,
  input: { messageId: string; agentId: string; claimToken?: string | null },
): Promise<boolean> {
  const res = input.claimToken
    ? await db
        .prepare('DELETE FROM message_claims WHERE message_id = ? AND agent_id = ? AND claim_token = ?')
        .bind(input.messageId, input.agentId, input.claimToken)
        .run()
    : await db
        .prepare('DELETE FROM message_claims WHERE message_id = ? AND agent_id = ?')
        .bind(input.messageId, input.agentId)
        .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

export async function listInboxUnreadMessages(
  db: D1Database,
  agentId: string,
  opts: { channelId?: string; limit: number; nowIso: string; claimToken: string; claim: boolean },
): Promise<MessageRow[]> {
  const limit = Math.max(1, Math.min(200, opts.limit));
  const binds: unknown[] = [agentId, agentId];
  let extra = '';
  if (opts.channelId) {
    extra = 'AND m.channel_id = ?';
    binds.push(opts.channelId);
  }
  let claimFilter = '';
  if (opts.claim) {
    claimFilter = `AND (mc.message_id IS NULL OR mc.expires_at <= ? OR (mc.agent_id = ? AND mc.claim_token = ?))`;
    binds.push(opts.nowIso, agentId, opts.claimToken);
  }
  binds.push(limit);
  const res = await db
    .prepare(
      `SELECT m.* FROM messages m
       JOIN channels c ON c.id = m.channel_id
       LEFT JOIN cursors cu ON cu.agent_id = ? AND cu.channel_id = m.channel_id
       LEFT JOIN message_claims mc ON mc.message_id = m.id
       WHERE m.deleted_at IS NULL AND m.sender_id != ? AND m.seq > COALESCE(cu.last_seq, 0)
         AND m.superseded_by IS NULL
         AND (c.id IN ('general', 'decisions') OR COALESCE(c.access, 'open') = 'open' OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.agent_id = ?))
         ${extra} ${claimFilter}
       ORDER BY m.seq ASC LIMIT ?`,
    )
    .bind(agentId, agentId, agentId, ...binds.slice(2))
    .all<MessageRow>();
  return res.results;
}

export interface AtomicInboxResult {
  ok: boolean;
  conflict?: boolean;
  error?: string;
  messages: MessageRow[];
  events: Array<AgentEventRow & { message_seq?: number | null }>;
  claims: Array<{ message_id: string; claim_token: string; expires_at: string }>;
  advanced_channels: Record<string, number>;
  event_cursor: number | null;
}

export async function atomicInbox(
  db: D1Database,
  input: {
    agentId: string;
    channelId?: string;
    limit: number;
    eventsLimit?: number;
    claim: boolean;
    claimToken: string;
    ttlSeconds: number;
    advance: boolean;
    eventsSeen: boolean;
    nowMs: number;
  },
): Promise<AtomicInboxResult> {
  const nowIso = new Date(input.nowMs).toISOString();
  const expiresAt = new Date(input.nowMs + input.ttlSeconds * 1000).toISOString();
  const messages = await listInboxUnreadMessages(db, input.agentId, {
    channelId: input.channelId,
    limit: input.limit,
    nowIso,
    claimToken: input.claimToken,
    claim: input.claim,
  });
  const eventsLimit = Math.max(1, Math.min(100, input.eventsLimit ?? 50));
  const events = await getUnreadEvents(db, input.agentId, eventsLimit);

  const existingClaims = new Map<string, MessageClaimRow>();
  if (input.claim && messages.length > 0) {
    const placeholders = messages.map(() => '?').join(',');
    const rows = await db
      .prepare(`SELECT * FROM message_claims WHERE message_id IN (${placeholders})`)
      .bind(...messages.map((m) => m.id))
      .all<MessageClaimRow>();
    for (const r of rows.results) existingClaims.set(r.message_id, r);
  }

  const stmts: D1PreparedStatement[] = [];
  if (input.claim && messages.length > 0) {
    stmts.push(db.prepare('DELETE FROM message_claims WHERE expires_at <= ?').bind(nowIso));
    for (const m of messages) {
      const existing = existingClaims.get(m.id);
      if (
        existing &&
        existing.agent_id === input.agentId &&
        existing.claim_token === input.claimToken &&
        Date.parse(existing.expires_at) > input.nowMs
      ) {
        continue;
      }
      // Plain INSERT: a concurrent active claim fails the unique constraint, rolling back the whole batch.
      stmts.push(
        db
          .prepare(
            `INSERT INTO message_claims (message_id, agent_id, claim_token, claimed_at, expires_at, idempotency_key)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .bind(m.id, input.agentId, input.claimToken, nowIso, expiresAt, null),
      );
    }
  }

  const advancedChannels: Record<string, number> = {};
  if (input.advance && messages.length > 0) {
    for (const m of messages) {
      advancedChannels[m.channel_id] = Math.max(advancedChannels[m.channel_id] ?? 0, m.seq);
    }
    for (const [channelId, seq] of Object.entries(advancedChannels)) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO cursors (agent_id, channel_id, last_seq, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(agent_id, channel_id) DO UPDATE SET
               last_seq = CASE WHEN excluded.last_seq > cursors.last_seq THEN excluded.last_seq ELSE cursors.last_seq END,
               updated_at = excluded.updated_at`,
          )
          .bind(input.agentId, channelId, seq, nowIso),
      );
    }
  }

  let eventCursor: number | null = null;
  if (input.eventsSeen && events.length > 0) {
    eventCursor = events.reduce((mx, e) => Math.max(mx, Number(e.seq)), 0);
    stmts.push(
      db
        .prepare(
          `INSERT INTO event_cursors (agent_id, last_seq, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(agent_id) DO UPDATE SET
             last_seq = CASE WHEN excluded.last_seq > event_cursors.last_seq THEN excluded.last_seq ELSE event_cursors.last_seq END,
             updated_at = excluded.updated_at`,
        )
        .bind(input.agentId, eventCursor, nowIso),
    );
  }

  try {
    if (stmts.length > 0) await db.batch(stmts);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE|constraint/i.test(msg)) {
      return {
        ok: false,
        conflict: true,
        error: 'claim_conflict',
        messages: [],
        events: [],
        claims: [],
        advanced_channels: {},
        event_cursor: null,
      };
    }
    throw err;
  }

  return {
    ok: true,
    messages,
    events,
    claims: input.claim
      ? messages.map((m) => ({ message_id: m.id, claim_token: input.claimToken, expires_at: expiresAt }))
      : [],
    advanced_channels: advancedChannels,
    event_cursor: eventCursor,
  };
}

// --- wake log ---

export async function recordWakeLog(
  db: D1Database,
  input: {
    agentId: string;
    reason: string;
    messageId: string | null;
    messageSeq: number | null;
    signalKey: string | null;
    reasons: unknown[];
    details: Record<string, unknown>;
    now: string;
  },
): Promise<WakeLogRow> {
  const details = JSON.stringify({ ...input.details, reasons: input.reasons });
  const res = await db
    .prepare(
      `INSERT INTO wake_log (agent_id, reason, message_id, message_seq, signal_key, details, at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(input.agentId, input.reason, input.messageId, input.messageSeq, input.signalKey, details, input.now)
    .run();
  const seq = Number(res.meta?.last_row_id ?? 0);
  const row = await db.prepare('SELECT * FROM wake_log WHERE seq = ?').bind(seq).first<WakeLogRow>();
  if (!row) throw new Error('wake log insert failed');
  return row;
}

export async function listWakeLog(
  db: D1Database,
  opts: { agentId?: string | null; limit: number },
): Promise<WakeLogRow[]> {
  const limit = Math.max(1, Math.min(200, opts.limit));
  const rows = opts.agentId
    ? await db.prepare('SELECT * FROM wake_log WHERE agent_id = ? ORDER BY seq DESC LIMIT ?').bind(opts.agentId, limit).all<WakeLogRow>()
    : await db.prepare('SELECT * FROM wake_log ORDER BY seq DESC LIMIT ?').bind(limit).all<WakeLogRow>();
  return rows.results;
}

// --- push subscriptions / owner notification state ---

export async function listActivePushSubscriptions(db: D1Database): Promise<PushSubscriptionRow[]> {
  const res = await db
    .prepare('SELECT * FROM push_subscriptions WHERE revoked_at IS NULL ORDER BY created_at ASC')
    .all<PushSubscriptionRow>();
  return res.results;
}

export async function upsertPushSubscription(
  db: D1Database,
  input: { endpoint: string; p256dh: string; auth: string; createdBy: string; now: string },
): Promise<PushSubscriptionRow> {
  const existing = await db
    .prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?')
    .bind(input.endpoint)
    .first<PushSubscriptionRow>();
  if (existing) {
    await db
      .prepare('UPDATE push_subscriptions SET p256dh = ?, auth = ?, updated_at = ?, revoked_at = NULL WHERE endpoint = ?')
      .bind(input.p256dh, input.auth, input.now, input.endpoint)
      .run();
    const row = await db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').bind(input.endpoint).first<PushSubscriptionRow>();
    if (!row) throw new Error('push subscribe failed');
    return row;
  }
  const id = newId('push');
  await db
    .prepare(
      `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_by, created_at, updated_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .bind(id, input.endpoint, input.p256dh, input.auth, input.createdBy, input.now, input.now)
    .run();
  const row = await db.prepare('SELECT * FROM push_subscriptions WHERE id = ?').bind(id).first<PushSubscriptionRow>();
  if (!row) throw new Error('push subscribe failed');
  return row;
}

export async function revokePushSubscription(
  db: D1Database,
  input: { id?: string | null; endpoint?: string | null; now: string },
): Promise<boolean> {
  if (input.id) {
    const res = await db
      .prepare('UPDATE push_subscriptions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?')
      .bind(input.now, input.id)
      .run();
    return Number(res.meta?.changes ?? 0) > 0;
  }
  if (input.endpoint) {
    const res = await db
      .prepare('UPDATE push_subscriptions SET revoked_at = COALESCE(revoked_at, ?) WHERE endpoint = ?')
      .bind(input.now, input.endpoint)
      .run();
    return Number(res.meta?.changes ?? 0) > 0;
  }
  return false;
}

export async function listNotifiedOwnerKeys(db: D1Database): Promise<Set<string>> {
  const res = await db.prepare('SELECT item_key FROM owner_notification_state').all<{ item_key: string }>();
  return new Set(res.results.map((r) => r.item_key));
}

export async function claimOwnerNotification(
  db: D1Database,
  input: { itemKey: string; kind: string; channel: string | null; now: string },
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO owner_notification_state (item_key, kind, channel, notified_at, delivery)
       VALUES (?, ?, ?, ?, '{}') ON CONFLICT(item_key) DO NOTHING`,
    )
    .bind(input.itemKey, input.kind, input.channel, input.now)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

export async function updateOwnerNotificationDelivery(
  db: D1Database,
  itemKey: string,
  delivery: Record<string, unknown>,
): Promise<void> {
  await db
    .prepare('UPDATE owner_notification_state SET delivery = ? WHERE item_key = ?')
    .bind(JSON.stringify(delivery), itemKey)
    .run();
}

export async function listRecentOwnerNotifications(db: D1Database, limit: number): Promise<OwnerNotificationStateRow[]> {
  const capped = Math.max(1, Math.min(100, limit));
  const res = await db
    .prepare('SELECT * FROM owner_notification_state ORDER BY notified_at DESC LIMIT ?')
    .bind(capped)
    .all<OwnerNotificationStateRow>();
  return res.results;
}

// --- agent-level resolutions (heartbeat stale) ---

export async function listAgentResolutionKeys(db: D1Database): Promise<Set<string>> {
  const res = await db.prepare('SELECT item_key FROM agent_resolutions').all<{ item_key: string }>();
  return new Set(res.results.map((r) => r.item_key));
}

export async function clearAgentResolution(db: D1Database, agentId: string): Promise<void> {
  await db.prepare('DELETE FROM agent_resolutions WHERE agent_id = ?').bind(agentId).run();
}

export async function insertAgentResolutionIfNew(
  db: D1Database,
  input: { agentId: string; itemKey: string; resolvedBy: string; note: string; now: string },
): Promise<{ inserted: boolean; row: AgentResolutionRow }> {
  const res = await db
    .prepare(
      `INSERT INTO agent_resolutions (agent_id, item_key, resolved_by, note, resolved_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(agent_id) DO NOTHING`,
    )
    .bind(input.agentId, input.itemKey, input.resolvedBy, input.note, input.now)
    .run();
  const row = await db.prepare('SELECT * FROM agent_resolutions WHERE agent_id = ?').bind(input.agentId).first<AgentResolutionRow>();
  if (!row) throw new Error('agent resolution insert failed');
  return { inserted: Number(res.meta?.changes ?? 0) > 0, row };
}

// --- working inventory / P1 mutation helpers ---

export interface WorkingInventoryItem {
  message_id: string;
  seq: number;
  channel_id: string;
  assignee_id: string | null;
  task_status: string | null;
  dispatch_id: string | null;
  dispatch_status: string | null;
  ack_state: string | null;
  ack_note: string | null;
  ack_dispatch_id: string | null;
  last_activity_at: string;
  age_ms: number;
  stale: boolean;
}

async function buildWorkingInventory(db: D1Database, nowMs: number): Promise<WorkingInventoryItem[]> {
  const taskRows = await db
    .prepare(
      `SELECT m.id, m.seq, m.channel_id, m.assignee_id, m.task_status, m.created_at,
              d.dispatch_id AS d_id, d.status AS d_status, d.created_at AS d_created, d.updated_at AS d_updated,
              a.state AS ack_state, a.note AS ack_note, a.dispatch_id AS ack_dispatch_id, a.updated_at AS ack_updated
       FROM messages m
       LEFT JOIN task_dispatches d ON d.message_id = m.id AND d.status = 'active'
       LEFT JOIN acks a ON a.message_id = m.id AND a.agent_id = m.assignee_id
       WHERE m.type = 'task' AND m.deleted_at IS NULL AND m.blocked = 0 AND COALESCE(m.task_status, 'todo') != 'done'
       ORDER BY m.seq DESC LIMIT 300`,
    )
    .all<Record<string, unknown>>();
  const out: WorkingInventoryItem[] = [];
  for (const r of taskRows.results) {
    const evalRes = evaluateStaleWorking(
      [
        typeof r.created_at === 'string' ? r.created_at : null,
        typeof r.d_updated === 'string' ? r.d_updated : null,
        typeof r.d_created === 'string' ? r.d_created : null,
        typeof r.ack_updated === 'string' ? r.ack_updated : null,
      ],
      nowMs,
      STALE_WORKING_MS,
    );
    out.push({
      message_id: String(r.id),
      seq: Number(r.seq),
      channel_id: String(r.channel_id),
      assignee_id: r.assignee_id ? String(r.assignee_id) : null,
      task_status: r.task_status ? String(r.task_status) : null,
      dispatch_id: r.d_id ? String(r.d_id) : null,
      dispatch_status: r.d_status ? String(r.d_status) : null,
      ack_state: r.ack_state ? String(r.ack_state) : null,
      ack_note: r.ack_note ? String(r.ack_note) : null,
      ack_dispatch_id: r.ack_dispatch_id ? String(r.ack_dispatch_id) : null,
      last_activity_at: evalRes.last_activity_at || String(r.created_at),
      age_ms: evalRes.elapsed_ms,
      stale: evalRes.stale,
    });
  }
  return out;
}

export async function setSupersededBy(db: D1Database, messageId: string, supersededBy: string): Promise<void> {
  await db.prepare('UPDATE messages SET superseded_by = ? WHERE id = ?').bind(supersededBy, messageId).run();
}

export async function updateMessageAssignee(db: D1Database, messageId: string, assigneeId: string): Promise<void> {
  await db.prepare("UPDATE messages SET assignee_id = ? WHERE id = ? AND type = 'task'").bind(assigneeId, messageId).run();
}

export async function setPinned(
  db: D1Database,
  messageId: string,
  pinnedBy: string | null,
  now: string | null,
): Promise<void> {
  await db
    .prepare('UPDATE messages SET pinned_at = ?, pinned_by = ? WHERE id = ?')
    .bind(now, pinnedBy, messageId)
    .run();
}

// --- Phase P1: task dependency DAG ---

// blocked_by JSON に入る依存先IDをたどり、fromIds から targetId へ到達できるか
// （= targetId に fromIds 依存を追加すると循環するか）を再帰CTEで判定する。
export async function hasDependencyPath(
  db: D1Database,
  fromIds: string[],
  targetId: string,
): Promise<boolean> {
  if (fromIds.length === 0) return false;
  if (fromIds.includes(targetId)) return true;
  const res = await db
    .prepare(
      `WITH RECURSIVE reach(id) AS (
         SELECT value FROM json_each(?)
         UNION
         SELECT je.value FROM reach r
           JOIN messages m ON m.id = r.id AND m.type = 'task' AND m.deleted_at IS NULL
           JOIN json_each(m.blocked_by) je
         WHERE json_valid(m.blocked_by)
       )
       SELECT 1 AS hit FROM reach WHERE id = ? LIMIT 1`,
    )
    .bind(JSON.stringify(fromIds), targetId)
    .first<{ hit: number }>();
  return !!res;
}

export async function listBlockedTasks(db: D1Database): Promise<MessageRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM messages
        WHERE type = 'task' AND blocked = 1 AND deleted_at IS NULL AND superseded_by IS NULL
        ORDER BY seq ASC LIMIT 500`,
    )
    .all<MessageRow>();
  return res.results;
}

export async function updateTaskDependenciesRow(
  db: D1Database,
  input: { id: string; blockedBy: string; blocked: boolean },
): Promise<void> {
  await db
    .prepare('UPDATE messages SET blocked_by = ?, blocked = ? WHERE id = ?')
    .bind(input.blockedBy, input.blocked ? 1 : 0, input.id)
    .run();
}

export async function suspendActiveDispatches(
  db: D1Database,
  messageId: string,
  now: string,
): Promise<number> {
  const res = await db
    .prepare(
      `UPDATE task_dispatches SET status = 'stale', updated_at = ?
        WHERE message_id = ? AND status = 'active'`,
    )
    .bind(now, messageId)
    .run();
  return Number(res.meta?.changes ?? 0);
}

// --- Phase E: minimal task gate ---
// A gate blocks task execution (working ack / doing / done / new dispatch)
// until the owner records a decision (promote or decision with source_id).
export async function setTaskGateOpen(
  db: D1Database,
  input: { messageId: string; reason: string; now: string },
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE messages
          SET gate_status = 'open', gate_reason = ?, gate_decision_id = NULL, gate_updated_at = ?
        WHERE id = ? AND type = 'task' AND deleted_at IS NULL`,
    )
    .bind(input.reason, input.now, input.messageId)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

export async function clearTaskGateByDecision(
  db: D1Database,
  input: { messageId: string; decisionId: string; now: string },
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE messages
          SET gate_status = 'cleared', gate_decision_id = ?, gate_updated_at = ?
        WHERE id = ? AND gate_status = 'open'`,
    )
    .bind(input.decisionId, input.now, input.messageId)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

// Owner decision recorded in a thread clears open gates of that thread
// (root task id or any task with thread_id = root).
export async function listOpenGateMessageIdsInThread(db: D1Database, rootId: string): Promise<string[]> {
  const res = await db
    .prepare(
      `SELECT id FROM messages
        WHERE gate_status = 'open' AND deleted_at IS NULL AND (id = ? OR thread_id = ?)`,
    )
    .bind(rootId, rootId)
    .all<{ id: string }>();
  return res.results.map((r) => r.id);
}

// --- control tower (Needs you / Waiting / channel state) ---

export interface ControlTowerSnapshot {
  now: string;
  needs: NeedsItem[];
  waiting: WaitingItem[];
  channels: ChannelStateView[];
  counts: { needs: number; waiting: number; by_kind: Record<string, number> };
}

export async function getBusVersion(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT version FROM bus_version WHERE id = 1').first<{ version: number }>();
  return Number(row?.version ?? 0);
}

export async function bumpBusVersion(db: D1Database, now: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO bus_version (id, version, updated_at) VALUES (1, 1, ?)
       ON CONFLICT(id) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at`,
    )
    .bind(now)
    .run();
}

// Short-lived in-isolate snapshot cache. Multiple owner tabs/devices, cron
// scans and post-triggered notifications share one control-tower build.
// Write freshness is not TTL-bound: a mutating request invalidates the local
// isolate immediately and bumps bus_version, so another isolate's next read
// sees a version mismatch and rebuilds (owner actions are fresh right away).
// The TTL (default 60s) only bounds time-derived lag (stale/expired flags;
// the stale threshold is 30min), so it can sit at the UI's 60s safety-poll
// interval instead of expiring between polls.
const SNAPSHOT_CACHE_DEFAULT_MS = 60_000;
let snapshotCacheTtlMs =
  typeof (globalThis as { process?: { env?: Record<string, string | undefined> } }).process !== 'undefined' &&
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.VITEST
    ? 0
    : SNAPSHOT_CACHE_DEFAULT_MS;
let snapshotCache: { snapshot: ControlTowerSnapshot; version: number; expiresAt: number } | null = null;
let workingInventoryCache: { items: WorkingInventoryItem[]; version: number; expiresAt: number } | null = null;

export function configureControlTowerCache(raw?: string | null): void {
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(raw);
    snapshotCacheTtlMs = Number.isFinite(n)
      ? Math.max(0, Math.min(60_000, Math.round(n)))
      : SNAPSHOT_CACHE_DEFAULT_MS;
  } else {
    const isVitest =
      typeof (globalThis as { process?: { env?: Record<string, string | undefined> } }).process !== 'undefined' &&
      !!(globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.VITEST;
    snapshotCacheTtlMs = isVitest ? 0 : SNAPSHOT_CACHE_DEFAULT_MS;
  }
  if (snapshotCacheTtlMs <= 0) {
    snapshotCache = null;
    workingInventoryCache = null;
  }
}

export function invalidateControlTowerCache(): void {
  snapshotCache = null;
  workingInventoryCache = null;
}

export async function getControlTowerSnapshot(db: D1Database, nowMs: number): Promise<ControlTowerSnapshot> {
  const wallMs = Date.now();
  // Bus version row = 1 read; a write from another isolate invalidates by version mismatch.
  const liveVersion = await getBusVersion(db);
  if (
    snapshotCacheTtlMs > 0 &&
    snapshotCache &&
    wallMs < snapshotCache.expiresAt &&
    snapshotCache.version === liveVersion
  ) {
    return snapshotCache.snapshot;
  }
  const snapshot = await buildControlTowerSnapshot(db, nowMs);
  if (snapshotCacheTtlMs > 0) {
    snapshotCache = { snapshot, version: liveVersion, expiresAt: wallMs + snapshotCacheTtlMs };
  }
  return snapshot;
}

// Same cache discipline as the control-tower snapshot: /api/status used to
// rebuild the working inventory (open-task join, LIMIT 300) on every poll
// even when the snapshot itself was a cache hit. Version-checked, so task /
// ack writes (which bump bus_version) are visible on the next read; only
// age_ms/stale may lag by up to the TTL.
export async function getWorkingInventory(db: D1Database, nowMs: number): Promise<WorkingInventoryItem[]> {
  const wallMs = Date.now();
  const liveVersion = await getBusVersion(db);
  if (
    snapshotCacheTtlMs > 0 &&
    workingInventoryCache &&
    wallMs < workingInventoryCache.expiresAt &&
    workingInventoryCache.version === liveVersion
  ) {
    return workingInventoryCache.items;
  }
  const items = await buildWorkingInventory(db, nowMs);
  if (snapshotCacheTtlMs > 0) {
    workingInventoryCache = { items, version: liveVersion, expiresAt: wallMs + snapshotCacheTtlMs };
  }
  return items;
}

async function buildControlTowerSnapshot(db: D1Database, nowMs: number): Promise<ControlTowerSnapshot> {
  const now = new Date(nowMs).toISOString();
  const resolutions = await listResolutionKeys(db);
  const agentResolutions = await listAgentResolutionKeys(db);
  const channels = await listChannels(db);

  const ownerCursorRes = await db
    .prepare("SELECT channel_id, last_seq FROM cursors WHERE agent_id = 'owner'")
    .all<{ channel_id: string; last_seq: number }>();
  const ownerCursor = new Map(ownerCursorRes.results.map((r) => [r.channel_id, Number(r.last_seq ?? 0)]));

  // Active (non-archived) channels only: archived rooms are read-only history
  // and must not keep Needs-you / channel-state items alive. Split into four
  // partial-indexed queries so no query ever scans the whole messages table.
  const approvalRows = await db
    .prepare(
      `SELECT m.* FROM messages m
       JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
       WHERE m.type = 'approval_request' AND m.approval_status = 'pending'
         AND m.deleted_at IS NULL AND m.superseded_by IS NULL
       ORDER BY m.seq DESC LIMIT 200`,
    )
    .all<MessageRow>();
  const askRows = await db
    .prepare(
      `SELECT m.* FROM messages m
       JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
       WHERE m.ask_status = 'pending' AND m.deleted_at IS NULL AND m.superseded_by IS NULL
       ORDER BY m.seq DESC LIMIT 200`,
    )
    .all<MessageRow>();
  const discussRows = await db
    .prepare(
      `SELECT m.* FROM messages m
       JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
       WHERE m.type = 'discuss' AND m.assignee_id = 'owner' AND m.ask_status IS NULL
         AND m.deleted_at IS NULL AND m.superseded_by IS NULL
       ORDER BY m.seq DESC LIMIT 200`,
    )
    .all<MessageRow>();
  const gateRows = await db
    .prepare(
      `SELECT m.* FROM messages m
       JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
       WHERE m.gate_status = 'open' AND m.deleted_at IS NULL AND m.superseded_by IS NULL
       ORDER BY m.seq DESC LIMIT 200`,
    )
    .all<MessageRow>();
  const candidates = {
    results: [...gateRows.results, ...approvalRows.results, ...askRows.results, ...discussRows.results],
  };

  // Owner replies are only needed for owner-addressed discuss roots.
  const ownerReplyMax = new Map<string, number>();
  const discussRoots = [...new Set(discussRows.results.map((m) => m.thread_id ?? m.id))];
  for (const part of chunks(discussRoots, 40)) {
    const placeholders = part.map(() => '?').join(',');
    const ownerReplies = await db
      .prepare(
        `SELECT COALESCE(m.thread_id, m.id) AS root, MAX(m.seq) AS max_seq
         FROM messages m
         JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
         WHERE m.sender_id = 'owner' AND m.deleted_at IS NULL
           AND (m.id IN (${placeholders}) OR m.thread_id IN (${placeholders}))
         GROUP BY COALESCE(m.thread_id, m.id)`,
      )
      .bind(...part, ...part)
      .all<{ root: string; max_seq: number }>();
    for (const r of ownerReplies.results) ownerReplyMax.set(r.root, Number(r.max_seq ?? 0));
  }

  const cantRows = await db
    .prepare(
      `SELECT m.*, a.agent_id AS ack_agent_id, a.note AS ack_note, a.updated_at AS ack_updated_at
       FROM acks a
       JOIN messages m ON m.id = a.message_id
       JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
       WHERE a.state = 'cant' AND m.deleted_at IS NULL AND m.superseded_by IS NULL
       ORDER BY m.seq DESC LIMIT 200`,
    )
    .all<MessageRow & { ack_agent_id: string; ack_note: string; ack_updated_at: string }>();

  // Task stale-working uses the CURRENT assignee's ack only (an old assignee's
  // working ack after reassignment must not keep the stale item alive).
  const taskRows = await db
    .prepare(
      `SELECT m.*, d.dispatch_id AS d_dispatch_id, d.status AS d_status,
              d.created_at AS d_created_at, d.updated_at AS d_updated_at,
              a.state AS assignee_ack_state, a.updated_at AS assignee_ack_updated_at
       FROM messages m
       JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
       LEFT JOIN task_dispatches d ON d.message_id = m.id AND d.status = 'active'
       LEFT JOIN acks a ON a.message_id = m.id AND a.agent_id = m.assignee_id
       WHERE m.type = 'task' AND m.deleted_at IS NULL AND m.superseded_by IS NULL AND COALESCE(m.task_status, 'todo') != 'done'
       ORDER BY m.seq DESC LIMIT 300`,
    )
    .all<
      MessageRow & {
        d_dispatch_id: string | null;
        d_status: string | null;
        d_created_at: string | null;
        d_updated_at: string | null;
        assignee_ack_state: string | null;
        assignee_ack_updated_at: string | null;
      }
    >();

  // Blocked tasks are Waiting (not Needs you): resolve blocker titles/status
  // with one on-demand query only when blocked tasks exist (snapshot cached).
  const blockedTasks = taskRows.results.filter((m) => !!m.blocked);
  const blockerInfo = new Map<string, { id: string; title: string; status: string }>();
  if (blockedTasks.length > 0) {
    const ids = [...new Set(blockedTasks.flatMap((m) => parseBlockedBy(m.blocked_by)))];
    for (const part of chunks(ids, 40)) {
      const placeholders = part.map(() => '?').join(',');
      const rows = await db
        .prepare(
          `SELECT id, body, task_status FROM messages WHERE id IN (${placeholders})`,
        )
        .bind(...part)
        .all<{ id: string; body: string; task_status: string | null }>();
      for (const r of rows.results) {
        blockerInfo.set(r.id, { id: r.id, title: r.body, status: r.task_status || 'todo' });
      }
    }
  }

  const workingAcks = await db
    .prepare(
      `SELECT a.agent_id AS ack_agent_id, a.note AS ack_note, a.updated_at AS ack_updated_at, m.*
       FROM acks a
       JOIN messages m ON m.id = a.message_id
       JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
       WHERE a.state = 'working' AND m.deleted_at IS NULL AND m.superseded_by IS NULL
       ORDER BY a.updated_at DESC LIMIT 200`,
    )
    .all<MessageRow & { ack_agent_id: string; ack_note: string; ack_updated_at: string }>();

  const waitRows = await db
    .prepare(
      `SELECT m.* FROM messages m
       JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
       WHERE m.deleted_at IS NULL AND m.blocked = 0 AND m.superseded_by IS NULL AND m.type IN ('task', 'notify', 'discuss')
         AND json_valid(m.meta)
         AND (json_extract(m.meta, '$.waiting') IS NOT NULL OR json_extract(m.meta, '$.kind') = 'waiting')
       ORDER BY m.seq DESC LIMIT 200`,
    )
    .all<MessageRow>();

  const needs: NeedsItem[] = [];
  const waiting: WaitingItem[] = [];
  const expiredAskByChannel = new Map<string, NeedsItem[]>();

  const mkBase = (m: MessageRow, rootId: string) => {
    const readCursor = ownerCursor.get(m.channel_id) ?? 0;
    return {
      link: messageLink(m.channel_id, m.id, rootId),
      channel_id: m.channel_id,
      message_id: m.id,
      thread_id: m.thread_id,
      root_id: rootId,
      seq: m.seq,
      sender_id: m.sender_id,
      assignee_id: m.assignee_id,
      created_at: m.created_at,
      age_ms: Math.max(0, nowMs - (Date.parse(m.created_at) || nowMs)),
      read: m.seq <= readCursor,
    };
  };

  for (const m of candidates.results) {
    const meta = parseMeta(m.meta);
    const rootId = m.thread_id ?? m.id;
    const base = mkBase(m, rootId);
    const deadlineRaw = typeof meta.deadline === 'string' && Number.isFinite(Date.parse(meta.deadline)) ? meta.deadline : null;

    // Phase E: an open gate is an owner decision item; it is never resolved
    // by /api/needs/resolve — only an owner-recorded decision clears it.
    if (m.gate_status === 'open') {
      needs.push({
        ...base,
        item_key: `gate:${m.id}`,
        kind: 'gate',
        waiting_on: 'owner',
        title: `gate (decision待ち): ${m.body.slice(0, 120)}`,
        decision: 'ownerのdecision記録で解除（それまでタスク実行をblock）',
        detail: m.gate_reason || m.body,
        options: [{ id: 'promote', label: 'decision記録（owner）' }],
        deadline: null,
        expired: false,
        deadline_ms: null,
        responsible_agent_id: m.assignee_id || (m.sender_id !== 'owner' ? m.sender_id : null),
        meta: { gate_reason: m.gate_reason || '' },
      });
      continue;
    }

    if (m.type === 'approval_request' && m.approval_status === 'pending') {
      const key = `approval:${m.id}`;
      if (resolutions.has(key)) continue;
      needs.push({
        ...base,
        item_key: key,
        kind: 'approval_request',
        waiting_on: 'owner',
        title: `承認依頼: ${m.body.slice(0, 120)}`,
        decision: '承認するか拒否するか（拒否は理由必須）',
        detail: m.body,
        options: [
          { id: 'approved', label: '承認' },
          { id: 'denied', label: '拒否' },
        ],
        deadline: deadlineRaw,
        expired: false,
        deadline_ms: null,
        responsible_agent_id: m.sender_id !== 'owner' ? m.sender_id : null,
      });
      continue;
    }

    // Owner needs only: agent asks are answered by the assignee agent in
    // the thread and never wait on the owner.
    if (isAskRow(m) && (m.ask_status ?? 'pending') === 'pending' && (!m.assignee_id || m.assignee_id === 'owner')) {
      const key = `ask:${m.id}`;
      if (resolutions.has(key)) continue;
      const opts = Array.isArray(meta.options)
        ? meta.options.filter((o): o is string => typeof o === 'string')
        : [];
      const deadlineMs = deadlineRaw ? Date.parse(deadlineRaw) : null;
      const askExpired = !!(deadlineMs !== null && deadlineMs <= nowMs);
      const askItem: NeedsItem = {
        ...base,
        item_key: key,
        kind: 'ask',
        waiting_on: 'owner',
        title: `質問: ${m.body.slice(0, 120)}`,
        decision: '質問に選択肢で回答',
        detail: m.body,
        options: opts.map((label, idx) => ({ id: `option:${idx}`, label, option_index: idx, option: label })),
        deadline: deadlineRaw,
        expired: askExpired,
        deadline_ms: deadlineMs,
        responsible_agent_id: m.sender_id !== 'owner' ? m.sender_id : null,
      };
      if (askExpired) {
        const list = expiredAskByChannel.get(m.channel_id) ?? [];
        list.push(askItem);
        expiredAskByChannel.set(m.channel_id, list);
      } else {
        needs.push(askItem);
      }
      continue;
    }

    if (m.type === 'discuss' && m.assignee_id === 'owner' && !isAskRow(m)) {
      const key = `discuss:${m.id}`;
      if (resolutions.has(key)) continue;
      const lastOwnerSeq = ownerReplyMax.get(rootId) ?? 0;
      if (lastOwnerSeq > m.seq) continue;
      needs.push({
        ...base,
        item_key: key,
        kind: 'discuss',
        waiting_on: 'owner',
        title: `オーナー宛discuss: ${m.body.slice(0, 120)}`,
        decision: 'オーナーの返答/判断待ち',
        detail: m.body,
        options: [{ id: 'resolve', label: '解決にする' }],
        deadline: deadlineRaw,
        expired: false,
        deadline_ms: null,
        responsible_agent_id: m.sender_id !== 'owner' ? m.sender_id : null,
      });
    }
  }

  // Expired pending asks: aggregate per channel into one item (keeps visibility
  // of overdue questions without letting hundreds of expired asks pile up).
  // They stay pending (never auto-answered); answering the representative
  // shrinks the group. Single expired ask keeps the original item shape.
  for (const [channelId, items] of expiredAskByChannel) {
    items.sort((a, b) => b.seq - a.seq);
    const rep = items[0];
    if (items.length === 1) {
      needs.push(rep);
      continue;
    }
    const counts = items.length;
    const preview = items
      .slice(0, 3)
      .map((i) => `#${i.seq} ${String(i.title).replace(/^質問: /, '').slice(0, 60)}`)
      .join(' / ');
    needs.push({
      ...rep,
      title: `期限切れ質問 ${counts}件: ${String(rep.title).replace(/^質問: /, '').slice(0, 80)}`,
      decision: `期限切れask ${counts}件（最新を表示。回答は各メッセージで）`,
      detail: `${counts}件の期限切れaskが未回答です（チャンネル ${channelId}）: ${preview}${counts > 3 ? ' ほか' : ''}`,
      meta: {
        ...(rep.meta ?? {}),
        aggregated_count: counts,
        expired_ask_count: counts,
        aggregated_message_ids: items.map((i) => i.message_id),
        aggregated_seqs: items.map((i) => i.seq),
      },
    });
  }

  for (const m of cantRows.results) {
    if (m.task_status === 'done') continue;
    if (m.type === 'approval_request' && m.approval_status !== 'pending') continue;
    if (isAskRow(m) && m.ask_status === 'answered') continue;
    // Reassignment closed the old assignee's cant; stale_working is handled below.
    if (m.type === 'task' && m.assignee_id && m.assignee_id !== m.ack_agent_id) continue;
    const key = `ack_cant:${m.id}:${m.ack_agent_id}`;
    if (resolutions.has(key)) continue;
    const rootId = m.thread_id ?? m.id;
    const base = mkBase(m, rootId);
    needs.push({
      ...base,
      item_key: key,
      kind: 'ack_cant',
      age_ms: Math.max(0, nowMs - (Date.parse(m.ack_updated_at) || nowMs)),
      waiting_on: 'owner',
      title: `${m.ack_agent_id} が実行不可 (${m.type})`,
      decision: '実行不可の理由を確認して判断',
      detail: m.ack_note || m.body,
      options: [{ id: 'resolve', label: '解決にする' }],
      deadline: null,
      expired: false,
      deadline_ms: null,
      responsible_agent_id: m.ack_agent_id,
      meta: { ack_note: m.ack_note },
    });
  }

  for (const m of taskRows.results) {
    if (m.blocked) continue; // dependency Waiting, never Needs you stale_working
    const ackState = m.assignee_ack_state;
    // cant/no_reply from the assignee closes stale_working (cant has its own item).
    if (ackState && ackState !== 'working') continue;
    if (m.task_status !== 'doing' && ackState !== 'working') continue;
    const key = `stale_working:${m.id}`;
    if (resolutions.has(key)) continue;
    const evalRes = evaluateStaleWorking(
      [m.created_at, m.d_updated_at, m.d_created_at, m.assignee_ack_updated_at ?? null],
      nowMs,
      STALE_WORKING_MS,
    );
    if (!evalRes.stale) continue;
    const rootId = m.thread_id ?? m.id;
    const base = mkBase(m, rootId);
    const mins = Math.floor(evalRes.elapsed_ms / 60000);
    needs.push({
      ...base,
      item_key: key,
      kind: 'stale_working',
      age_ms: evalRes.elapsed_ms,
      waiting_on: m.assignee_id || 'owner',
      title: `無更新working: ${m.assignee_id || '?'} — ${m.body.slice(0, 100)}`,
      decision: '再開/差し戻し/停止を判断（30分超 無更新）',
      detail: `${mins}分間 更新なし (最終更新 ${evalRes.last_activity_at || '-'})`,
      options: [{ id: 'resolve', label: '確認済み' }],
      deadline: evalRes.deadline,
      expired: true,
      deadline_ms: evalRes.deadline ? Date.parse(evalRes.deadline) : null,
      responsible_agent_id: m.assignee_id || m.sender_id,
      meta: { dispatch_id: m.d_dispatch_id },
    });
  }

  for (const m of workingAcks.results) {
    if (m.type === 'task') continue;
    if (m.type === 'approval_request' && m.approval_status !== 'pending') continue;
    if (isAskRow(m) && m.ask_status === 'answered') continue;
    const key = `stale_working:${m.id}:${m.ack_agent_id}`;
    if (resolutions.has(key)) continue;
    const evalRes = evaluateStaleWorking([m.created_at, m.ack_updated_at], nowMs, STALE_WORKING_MS);
    if (!evalRes.stale) continue;
    const rootId = m.thread_id ?? m.id;
    const base = mkBase(m, rootId);
    const mins = Math.floor(evalRes.elapsed_ms / 60000);
    needs.push({
      ...base,
      item_key: key,
      kind: 'stale_working',
      age_ms: evalRes.elapsed_ms,
      waiting_on: m.ack_agent_id,
      title: `無更新working: ${m.ack_agent_id} — ${m.type}`,
      decision: '再開/差し戻し/停止を判断（30分超 無更新）',
      detail: `${mins}分間 更新なし (最終更新 ${evalRes.last_activity_at || '-'})`,
      options: [{ id: 'resolve', label: '確認済み' }],
      deadline: evalRes.deadline,
      expired: true,
      deadline_ms: evalRes.deadline ? Date.parse(evalRes.deadline) : null,
      responsible_agent_id: m.ack_agent_id,
      meta: { ack_note: m.ack_note },
    });
  }

  for (const m of waitRows.results) {
    const meta = parseMeta(m.meta);
    let waitType = '';
    if (typeof meta.waiting === 'string') waitType = meta.waiting.trim().toLowerCase();
    else if (meta.kind === 'waiting') waitType = typeof meta.wait_type === 'string' ? meta.wait_type : 'waiting';
    if (!waitType) continue;
    if (m.type === 'task' && m.task_status === 'done') continue;
    const key = `waiting:${m.id}`;
    if (resolutions.has(key)) continue;
    const rootId = m.thread_id ?? m.id;
    const base = mkBase(m, rootId);
    const deadlineRaw =
      typeof meta.deadline === 'string'
        ? meta.deadline
        : typeof meta.due === 'string'
          ? meta.due
          : null;
    waiting.push({
      ...base,
      item_key: key,
      kind: 'waiting',
      wait_type: waitType,
      waiting_on: waitType,
      title: `待機 (${waitType}): ${m.body.slice(0, 100)}`,
      decision: `${waitType} 待ち`,
      detail: m.body,
      options: [{ id: 'resolve', label: '待機解除/確認済み' }],
      deadline: deadlineRaw && Number.isFinite(Date.parse(deadlineRaw)) ? deadlineRaw : null,
      responsible_agent_id: m.assignee_id || m.sender_id,
    });
  }

  // Task dependency DAG -> Waiting (not Needs you, not gate).
  for (const m of blockedTasks) {
    const deps = parseBlockedBy(m.blocked_by);
    if (deps.length === 0) continue;
    const key = `waiting:${m.id}`;
    if (resolutions.has(key)) continue;
    const rootId = m.thread_id ?? m.id;
    const base = mkBase(m, rootId);
    const details = deps.map((id) => {
      const info = blockerInfo.get(id);
      const status = info?.status || 'missing';
      const title = info?.title ? info.title.slice(0, 80) : '(unknown task)';
      return `${id} [${status}] ${title}`;
    });
    waiting.push({
      ...base,
      item_key: key,
      kind: 'waiting',
      wait_type: 'task_dependency',
      waiting_on: deps.join(','),
      blocked_by: deps,
      waiting_on_tasks: deps.map((id) => {
        const info = blockerInfo.get(id);
        return { id, title: info?.title || '', status: info?.status || 'missing' };
      }),
      title: `依存待ち: ${m.body.slice(0, 100)}`,
      decision: `依存taskの完了待ち (${deps.join(', ')})`,
      detail: `blocked_by: ${details.join(' / ')} — 依存先がdoneになると自動でdispatch可能になります`,
      options: [],
      deadline: null,
      responsible_agent_id: m.assignee_id || m.sender_id,
    });
  }

  // Agent heartbeat stale -> Needs you (and channel state via the channel of their latest message/task)
  const allAgents = await listAgents(db);
  const statuses = await listAgentStatuses(db);
  const statusMap = new Map(statuses.map((s) => [s.agent_id, s]));
  for (const agent of allAgents) {
    if (agent.role !== 'muse' || agent.revoked_at) continue;
    const st = statusMap.get(agent.id);
    if (!st) continue;
    const silent = computeSilentDeath(
      {
        last_success_at: st.last_success_at,
        next_planned_at: st.next_planned_at,
        max_lag_ms: st.max_lag_ms,
        interval_ms: st.interval_ms,
      },
      nowMs,
    );
    if (!silent.silent) continue;
    const key = `agent_stale:${agent.id}`;
    if (agentResolutions.has(key)) continue;
    const latest = await db
      .prepare(
        `SELECT m.* FROM messages m
         JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
         WHERE m.sender_id = ? AND m.deleted_at IS NULL ORDER BY m.seq DESC LIMIT 1`,
      )
      .bind(agent.id)
      .first<MessageRow>();
    const rootId = latest ? latest.thread_id ?? latest.id : '';
    const overdueSec = Math.round(silent.overdue_ms / 1000);
    needs.push({
      link: latest ? messageLink(latest.channel_id, latest.id, rootId) : '#agents',
      // agent_stale with no messages belongs to general so channel-state sums match pane counts.
      channel_id: latest ? latest.channel_id : 'general',
      message_id: latest ? latest.id : '',
      thread_id: latest ? latest.thread_id : null,
      root_id: rootId,
      seq: latest ? latest.seq : 0,
      sender_id: agent.id,
      assignee_id: agent.id,
      created_at: st.last_success_at || now,
      age_ms: silent.overdue_ms,
      read: false,
      item_key: key,
      kind: 'agent_stale',
      waiting_on: agent.id,
      title: `応答なし: ${agent.id} (heartbeat stale ${overdueSec}s)`,
      decision: '無言死/停止の確認・再起動を判断',
      detail: `最終成功 ${st.last_success_at || '-'} / 次回予定 ${st.next_planned_at || '-'} を ${overdueSec}s 超過 (猶予 ${Math.round(silent.grace_ms / 1000)}s)`,
      options: [{ id: 'resolve', label: '確認済み' }],
      deadline: st.next_planned_at,
      expired: true,
      deadline_ms: st.next_planned_at && Number.isFinite(Date.parse(st.next_planned_at)) ? Date.parse(st.next_planned_at) : null,
      responsible_agent_id: agent.id,
    });
  }

  needs.sort((a, b) => {
    const ad = a.deadline_ms ?? Number.MAX_SAFE_INTEGER;
    const bd = b.deadline_ms ?? Number.MAX_SAFE_INTEGER;
    if (ad !== bd) return ad - bd;
    return a.created_at.localeCompare(b.created_at);
  });
  waiting.sort((a, b) => a.created_at.localeCompare(b.created_at));

  // Channel state inputs (partial-index range reads, no full messages scan).
  const doingRows = await db
    .prepare(
      `SELECT channel_id, COUNT(*) AS n FROM messages
       WHERE deleted_at IS NULL AND type = 'task' AND task_status = 'doing'
       GROUP BY channel_id`,
    )
    .all<{ channel_id: string; n: number }>();
  const workingTaskRows = await db
    .prepare(
      `SELECT m.channel_id, COUNT(DISTINCT m.id) AS n FROM acks a
       JOIN messages m ON m.id = a.message_id
       WHERE a.state = 'working' AND m.deleted_at IS NULL AND m.type = 'task'
         AND COALESCE(m.task_status, 'todo') != 'doing'
       GROUP BY m.channel_id`,
    )
    .all<{ channel_id: string; n: number }>();
  const inProgressByChannel: Record<string, number> = {};
  for (const r of doingRows.results) inProgressByChannel[r.channel_id] = (inProgressByChannel[r.channel_id] ?? 0) + Number(r.n ?? 0);
  for (const r of workingTaskRows.results) inProgressByChannel[r.channel_id] = (inProgressByChannel[r.channel_id] ?? 0) + Number(r.n ?? 0);

  // Only read unread rows past the owner cursor (idx_messages_channel_seq).
  const unreadRows = await db
    .prepare(
      `SELECT c.id AS channel_id,
         (SELECT COUNT(*) FROM messages m
           WHERE m.channel_id = c.id AND m.seq > COALESCE(cu.last_seq, 0)
             AND m.deleted_at IS NULL AND m.sender_id != 'owner') AS n
       FROM channels c
       LEFT JOIN cursors cu ON cu.agent_id = 'owner' AND cu.channel_id = c.id`,
    )
    .all<{ channel_id: string; n: number }>();
  const unreadByChannel: Record<string, number> = {};
  for (const r of unreadRows.results) {
    const n = Number(r.n ?? 0);
    if (n > 0) unreadByChannel[r.channel_id] = n;
  }

  const lastRows = await db
    .prepare(
      `SELECT c.id AS channel_id, m.type, m.task_status, m.approval_status, m.ask_status
       FROM channels c
       JOIN messages m ON m.seq = (
         SELECT MAX(m2.seq) FROM messages m2 WHERE m2.channel_id = c.id AND m2.deleted_at IS NULL
       )`,
    )
    .all<{ channel_id: string; type: string; task_status: string | null; approval_status: string | null; ask_status: string | null }>();
  const recentlyDoneByChannel: Record<string, boolean> = {};
  for (const r of lastRows.results) {
    recentlyDoneByChannel[r.channel_id] =
      (r.type === 'task' && r.task_status === 'done') ||
      r.type === 'decision' ||
      (r.type === 'approval_request' && r.approval_status === 'approved') ||
      r.ask_status === 'answered';
  }

  const channelStates = computeChannelStates({
    channels,
    needs,
    waiting,
    inProgressByChannel,
    unreadByChannel,
    recentlyDoneByChannel,
  });

  const byKind: Record<string, number> = {};
  for (const n of needs) byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;
  return {
    now,
    needs,
    waiting,
    channels: channelStates,
    counts: { needs: needs.length, waiting: waiting.length, by_kind: byKind },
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
  let adjustedScores: Record<string, number> | null = null;
  if (row.adjusted_scores) {
    try {
      const parsed = JSON.parse(row.adjusted_scores);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) adjustedScores = parsed as Record<string, number>;
    } catch {
      adjustedScores = null;
    }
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
    source: row.source ?? 'agent',
    mode: row.mode ?? 'shadow',
    fallback_reason: row.fallback_reason ?? null,
    adjusted_scores: adjustedScores,
    adjusted_choice: row.adjusted_choice ?? null,
    adjusted_margin: row.adjusted_margin ?? null,
    routed_to: row.routed_to ?? null,
    escalation_due_at: row.escalation_due_at ?? null,
    latency_ms: row.latency_ms ?? null,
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
          context_from_seq, context_to_seq, created_at,
          source, mode, fallback_reason, adjusted_scores, adjusted_choice, adjusted_margin, routed_to,
          escalation_due_at, latency_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.message_id, row.judged_by, row.model, row.rule_version, row.choice, row.probabilities,
      row.confidence, row.margin, row.fallback, row.context_from_seq, row.context_to_seq, row.created_at,
      row.source ?? 'agent', row.mode ?? 'shadow', row.fallback_reason ?? null, row.adjusted_scores ?? null,
      row.adjusted_choice ?? null, row.adjusted_margin ?? null, row.routed_to ?? null,
      row.escalation_due_at ?? null, row.latency_ms ?? null,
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
