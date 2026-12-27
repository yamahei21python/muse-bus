// Phase C1: idea board (manual claim). Pure validation + D1 CRUD.
// Owner-only fields (auto_ok / priority / assignment) are enforced in routes.
import type { Env } from './types';

export const IDEA_STATES = ['idea', 'ready', 'claimed', 'done', 'dropped'] as const;
export type IdeaState = (typeof IDEA_STATES)[number];
export const IDEA_RISKS = ['low', 'medium', 'high'] as const;
export type IdeaRisk = (typeof IDEA_RISKS)[number];
export const IDEA_PRIORITIES = [0, 1, 2] as const;
export const DEFAULT_CLAIM_TTL_HOURS = 24;

export interface IdeaRow {
  id: string;
  title: string;
  background: string;
  minimal_deliverable: string;
  priority: number;
  expected_usage_pct: number;
  risk: string;
  state: string;
  external_irreversible: number;
  auto_ok: number;
  assignee_id: string | null;
  created_by: string;
  progress_link: string;
  actual_usage_pct: number | null;
  failure_reason: string;
  cooldown_until: string | null;
  claimed_at: string | null;
  claim_expires_at: string | null;
  claimed_via?: string | null;
  auto_ok_judge_choice?: string | null;
  auto_ok_judge_confidence?: number | null;
  auto_ok_judge_reason?: string | null;
  auto_ok_judge_at?: string | null;
  auto_ok_judge_model?: string | null;
  auto_ok_judge_applied?: number | null;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
}

export function serializeIdea(row: IdeaRow) {
  return {
    id: row.id,
    title: row.title,
    background: row.background,
    minimal_deliverable: row.minimal_deliverable,
    priority: row.priority,
    expected_usage_pct: row.expected_usage_pct,
    risk: row.risk,
    state: row.state,
    external_irreversible: !!row.external_irreversible,
    auto_ok: !!row.auto_ok,
    assignee_id: row.assignee_id,
    created_by: row.created_by,
    progress_link: row.progress_link,
    actual_usage_pct: row.actual_usage_pct,
    failure_reason: row.failure_reason,
    cooldown_until: row.cooldown_until,
    claimed_at: row.claimed_at,
    claim_expires_at: row.claim_expires_at,
    claimed_via: row.claimed_via ?? 'manual',
    auto_ok_judge: row.auto_ok_judge_at ? {
      choice: row.auto_ok_judge_choice ?? null,
      confidence: typeof row.auto_ok_judge_confidence === 'number' ? row.auto_ok_judge_confidence : null,
      reason: row.auto_ok_judge_reason ?? '',
      at: row.auto_ok_judge_at,
      model: row.auto_ok_judge_model ?? null,
      applied: !!row.auto_ok_judge_applied,
    } : null,
    idempotency_key: row.idempotency_key,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

type Err = { ok: false; errors: string[] };
export type Res<T> = { ok: true; value: T } | Err;
function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function has(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
function str(raw: unknown, field: string, max: number, errors: string[], opts: { required?: boolean; min?: number } = {}): string {
  if (raw === undefined || raw === null) {
    if (opts.required) errors.push(`${field}_required`);
    return '';
  }
  if (typeof raw !== 'string') {
    errors.push(`invalid_${field}`);
    return '';
  }
  const s = raw.trim();
  if (opts.required && s.length < (opts.min ?? 1)) errors.push(`${field}_required`);
  if (Array.from(s).length > max) errors.push(`${field}_too_long`);
  return s;
}
function bool(raw: unknown, field: string, errors: string[]): boolean {
  if (typeof raw === 'boolean') return raw;
  if (raw === 0 || raw === 1) return raw === 1;
  errors.push(`invalid_${field}`);
  return false;
}
function num(raw: unknown, field: string, errors: string[], min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    errors.push(`invalid_${field}`);
    return 0;
  }
  if (raw < min || raw > max) errors.push(`invalid_${field}`);
  return raw;
}
function isoDateOrNull(raw: unknown, field: string, errors: string[]): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !Number.isFinite(Date.parse(raw))) {
    errors.push(`invalid_${field}`);
    return null;
  }
  return new Date(Date.parse(raw)).toISOString();
}
const IDEMPOTENCY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;

export interface IdeaCreateInput {
  title: string;
  background: string;
  minimal_deliverable: string;
  priority: number;
  expected_usage_pct: number;
  risk: IdeaRisk;
  state: IdeaState;
  external_irreversible: boolean;
  auto_ok: boolean;
  assignee_id: string | null;
  progress_link: string;
  actual_usage_pct: number | null;
  failure_reason: string;
  cooldown_until: string | null;
  idempotency_key: string | null;
}

export function validateIdeaCreate(raw: unknown): Res<IdeaCreateInput> {
  if (!isObj(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];
  const title = str(raw.title, 'title', 120, errors, { required: true });
  const background = str(raw.background, 'background', 4000, errors);
  const minimal_deliverable = str(raw.minimal_deliverable, 'minimal_deliverable', 1000, errors);
  let priority = 1;
  if (raw.priority !== undefined && raw.priority !== null) {
    if (typeof raw.priority !== 'number' || !Number.isInteger(raw.priority) || raw.priority < 0 || raw.priority > 2) {
      errors.push('invalid_priority');
    } else priority = raw.priority;
  }
  let expected_usage_pct = 0;
  if (raw.expected_usage_pct !== undefined && raw.expected_usage_pct !== null) {
    expected_usage_pct = num(raw.expected_usage_pct, 'expected_usage_pct', errors, 0, 100);
  }
  let risk: IdeaRisk = 'low';
  if (raw.risk !== undefined && raw.risk !== null && raw.risk !== '') {
    if (typeof raw.risk !== 'string' || !(IDEA_RISKS as readonly string[]).includes(raw.risk)) errors.push('invalid_risk');
    else risk = raw.risk as IdeaRisk;
  }
  let state: IdeaState = 'idea';
  if (raw.state !== undefined && raw.state !== null && raw.state !== '') {
    if (typeof raw.state !== 'string' || !(IDEA_STATES as readonly string[]).includes(raw.state)) errors.push('invalid_state');
    else state = raw.state as IdeaState;
  }
  const external_irreversible = raw.external_irreversible === undefined || raw.external_irreversible === null
    ? false : bool(raw.external_irreversible, 'external_irreversible', errors);
  const auto_ok = raw.auto_ok === undefined || raw.auto_ok === null ? false : bool(raw.auto_ok, 'auto_ok', errors);
  let assignee_id: string | null = null;
  if (raw.assignee_id !== undefined && raw.assignee_id !== null && raw.assignee_id !== '') {
    if (typeof raw.assignee_id !== 'string' || !AGENT_ID_RE.test(raw.assignee_id)) errors.push('invalid_assignee_id');
    else assignee_id = raw.assignee_id;
  }
  const progress_link = str(raw.progress_link, 'progress_link', 1000, errors);
  let actual_usage_pct: number | null = null;
  if (raw.actual_usage_pct !== undefined && raw.actual_usage_pct !== null) {
    actual_usage_pct = num(raw.actual_usage_pct, 'actual_usage_pct', errors, 0, 10000);
  }
  const failure_reason = str(raw.failure_reason, 'failure_reason', 1000, errors);
  const cooldown_until = isoDateOrNull(raw.cooldown_until, 'cooldown_until', errors);
  let idempotency_key: string | null = null;
  if (raw.idempotency_key !== undefined && raw.idempotency_key !== null && raw.idempotency_key !== '') {
    if (typeof raw.idempotency_key !== 'string' || !IDEMPOTENCY_RE.test(raw.idempotency_key)) errors.push('invalid_idempotency_key');
    else idempotency_key = raw.idempotency_key;
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      title, background, minimal_deliverable, priority, expected_usage_pct, risk, state,
      external_irreversible, auto_ok, assignee_id, progress_link, actual_usage_pct,
      failure_reason, cooldown_until, idempotency_key,
    },
  };
}

export type IdeaPatch = Partial<Omit<IdeaCreateInput, 'idempotency_key'>>;

export function validateIdeaPatch(raw: unknown): Res<IdeaPatch> {
  if (!isObj(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];
  const out: IdeaPatch = {};
  if (has(raw, 'title')) out.title = str(raw.title, 'title', 120, errors, { required: true });
  if (has(raw, 'background')) out.background = str(raw.background, 'background', 4000, errors);
  if (has(raw, 'minimal_deliverable')) out.minimal_deliverable = str(raw.minimal_deliverable, 'minimal_deliverable', 1000, errors);
  if (has(raw, 'priority')) {
    if (typeof raw.priority !== 'number' || !Number.isInteger(raw.priority) || raw.priority < 0 || raw.priority > 2) errors.push('invalid_priority');
    else out.priority = raw.priority;
  }
  if (has(raw, 'expected_usage_pct')) out.expected_usage_pct = num(raw.expected_usage_pct, 'expected_usage_pct', errors, 0, 100);
  if (has(raw, 'risk')) {
    if (typeof raw.risk !== 'string' || !(IDEA_RISKS as readonly string[]).includes(raw.risk)) errors.push('invalid_risk');
    else out.risk = raw.risk as IdeaRisk;
  }
  if (has(raw, 'state')) {
    if (typeof raw.state !== 'string' || !(IDEA_STATES as readonly string[]).includes(raw.state)) errors.push('invalid_state');
    else {
      if (raw.state === 'claimed') errors.push('use_claim_endpoint');
      else out.state = raw.state as IdeaState;
    }
  }
  if (has(raw, 'external_irreversible')) out.external_irreversible = bool(raw.external_irreversible, 'external_irreversible', errors);
  if (has(raw, 'auto_ok')) out.auto_ok = bool(raw.auto_ok, 'auto_ok', errors);
  if (has(raw, 'assignee_id')) {
    if (raw.assignee_id === null || raw.assignee_id === '') out.assignee_id = null;
    else if (typeof raw.assignee_id !== 'string' || !AGENT_ID_RE.test(raw.assignee_id)) errors.push('invalid_assignee_id');
    else out.assignee_id = raw.assignee_id;
  }
  if (has(raw, 'progress_link')) out.progress_link = str(raw.progress_link, 'progress_link', 1000, errors);
  if (has(raw, 'actual_usage_pct')) {
    out.actual_usage_pct = raw.actual_usage_pct === null ? null : num(raw.actual_usage_pct, 'actual_usage_pct', errors, 0, 10000);
  }
  if (has(raw, 'failure_reason')) out.failure_reason = str(raw.failure_reason, 'failure_reason', 1000, errors);
  if (has(raw, 'cooldown_until')) out.cooldown_until = isoDateOrNull(raw.cooldown_until, 'cooldown_until', errors);
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: out };
}

export function validateIdeaClaim(raw: unknown): Res<{ ttlSeconds: number }> {
  if (raw === undefined || raw === null) raw = {};
  if (!isObj(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];
  let ttlSeconds = DEFAULT_CLAIM_TTL_HOURS * 3600;
  if (has(raw, 'ttl_hours') && raw.ttl_hours !== null && raw.ttl_hours !== undefined) {
    if (typeof raw.ttl_hours !== 'number' || !Number.isFinite(raw.ttl_hours) || raw.ttl_hours <= 0 || raw.ttl_hours > 720) {
      errors.push('invalid_ttl_hours');
    } else ttlSeconds = Math.round(raw.ttl_hours * 3600);
  } else if (has(raw, 'ttl_seconds') && raw.ttl_seconds !== null && raw.ttl_seconds !== undefined) {
    if (typeof raw.ttl_seconds !== 'number' || !Number.isFinite(raw.ttl_seconds) || raw.ttl_seconds < 60 || raw.ttl_seconds > 720 * 3600) {
      errors.push('invalid_ttl_seconds');
    } else ttlSeconds = Math.round(raw.ttl_seconds);
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { ttlSeconds } };
}

export interface IdeaCompleteInput {
  state: 'done' | 'dropped';
  progress_link?: string;
  actual_usage_pct?: number | null;
  failure_reason?: string;
  cooldown_until?: string | null;
}

export function validateIdeaComplete(raw: unknown): Res<IdeaCompleteInput> {
  if (!isObj(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];
  let state: 'done' | 'dropped' = 'done';
  if (raw.state !== undefined && raw.state !== null && raw.state !== '') {
    if (raw.state !== 'done' && raw.state !== 'dropped') errors.push('invalid_state');
    else state = raw.state;
  }
  const out: IdeaCompleteInput = { state };
  if (has(raw, 'progress_link')) out.progress_link = str(raw.progress_link, 'progress_link', 1000, errors);
  if (has(raw, 'actual_usage_pct')) {
    out.actual_usage_pct = raw.actual_usage_pct === null ? null : num(raw.actual_usage_pct, 'actual_usage_pct', errors, 0, 10000);
  }
  if (has(raw, 'failure_reason')) out.failure_reason = str(raw.failure_reason, 'failure_reason', 1000, errors);
  if (has(raw, 'cooldown_until')) out.cooldown_until = isoDateOrNull(raw.cooldown_until, 'cooldown_until', errors);
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: out };
}

export function validateIdempotencyKey(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  return typeof raw === 'string' && IDEMPOTENCY_RE.test(raw) ? raw : '';
}

export async function revertExpiredIdeas(db: D1Database, nowIso: string): Promise<number> {
  const res = await db
    .prepare(
      `UPDATE ideas SET state = 'ready', assignee_id = NULL, claimed_at = NULL, claim_expires_at = NULL, updated_at = ?
       WHERE state = 'claimed' AND claim_expires_at IS NOT NULL AND claim_expires_at <= ?`,
    )
    .bind(nowIso, nowIso)
    .run();
  return Number(res.meta?.changes ?? 0);
}

export async function listIdeas(
  db: D1Database,
  opts: { state?: string | null; limit: number; nowIso: string },
): Promise<IdeaRow[]> {
  await revertExpiredIdeas(db, opts.nowIso);
  const limit = Math.max(1, Math.min(200, opts.limit));
  if (opts.state) {
    const res = await db
      .prepare('SELECT * FROM ideas WHERE state = ? ORDER BY priority DESC, created_at ASC LIMIT ?')
      .bind(opts.state, limit)
      .all<IdeaRow>();
    return res.results;
  }
  const res = await db
    .prepare('SELECT * FROM ideas ORDER BY priority DESC, created_at ASC LIMIT ?')
    .bind(limit)
    .all<IdeaRow>();
  return res.results;
}

export async function getIdea(db: D1Database, id: string): Promise<IdeaRow | null> {
  return db.prepare('SELECT * FROM ideas WHERE id = ?').bind(id).first<IdeaRow>();
}

export async function getIdeaByCreatorKey(
  db: D1Database,
  createdBy: string,
  idempotencyKey: string,
): Promise<IdeaRow | null> {
  return db
    .prepare('SELECT * FROM ideas WHERE created_by = ? AND idempotency_key = ?')
    .bind(createdBy, idempotencyKey)
    .first<IdeaRow>();
}

export async function insertIdea(db: D1Database, row: IdeaRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO ideas (
         id, title, background, minimal_deliverable, priority, expected_usage_pct, risk, state,
         external_irreversible, auto_ok, assignee_id, created_by, progress_link, actual_usage_pct,
         failure_reason, cooldown_until, claimed_at, claim_expires_at, idempotency_key, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id, row.title, row.background, row.minimal_deliverable, row.priority, row.expected_usage_pct,
      row.risk, row.state, row.external_irreversible, row.auto_ok, row.assignee_id, row.created_by,
      row.progress_link, row.actual_usage_pct, row.failure_reason, row.cooldown_until, row.claimed_at,
      row.claim_expires_at, row.idempotency_key, row.created_at, row.updated_at,
    )
    .run();
}

const PATCH_COLUMNS = [
  'title', 'background', 'minimal_deliverable', 'priority', 'expected_usage_pct', 'risk', 'state',
  'external_irreversible', 'auto_ok', 'assignee_id', 'progress_link', 'actual_usage_pct',
  'failure_reason', 'cooldown_until', 'claimed_at', 'claim_expires_at', 'claimed_via',
] as const;

export async function updateIdeaFields(
  db: D1Database,
  id: string,
  fields: Record<string, unknown>,
  nowIso: string,
): Promise<void> {
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const col of PATCH_COLUMNS) {
    if (!has(fields, col)) continue;
    const v = fields[col];
    sets.push(`${col} = ?`);
    binds.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
  }
  sets.push('updated_at = ?');
  binds.push(nowIso);
  binds.push(id);
  await db.prepare(`UPDATE ideas SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run();
}

export async function recordIdeaAutoOkJudge(
  db: D1Database,
  input: {
    id: string;
    choice: string | null;
    confidence: number | null;
    reason: string;
    at: string;
    model: string | null;
    applied: boolean;
  },
): Promise<void> {
  await db
    .prepare(
      `UPDATE ideas
          SET auto_ok_judge_choice = ?, auto_ok_judge_confidence = ?, auto_ok_judge_reason = ?,
              auto_ok_judge_at = ?, auto_ok_judge_model = ?, auto_ok_judge_applied = ?,
              auto_ok = CASE WHEN ? = 1 THEN 1 ELSE auto_ok END,
              updated_at = ?
        WHERE id = ?`,
    )
    .bind(
      input.choice, input.confidence, input.reason, input.at, input.model,
      input.applied ? 1 : 0, input.applied ? 1 : 0, input.at, input.id,
    )
    .run();
}

export async function claimIdeaAtomic(
  db: D1Database,
  input: { id: string; agentId: string; nowIso: string; expiresIso: string },
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE ideas
       SET state = 'claimed', assignee_id = ?, claimed_at = ?, claim_expires_at = ?, claimed_via = 'manual', updated_at = ?
       WHERE id = ? AND (
         state = 'ready' OR
         (state = 'claimed' AND claim_expires_at IS NOT NULL AND claim_expires_at <= ?)
       )`,
    )
    .bind(input.agentId, input.nowIso, input.expiresIso, input.nowIso, input.id, input.nowIso)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

export function envForIdeas(_env: Env): void {
  // marker to keep Env type linked when used only by routes
}

export async function hasActiveClaimByAgent(db: D1Database, agentId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM ideas WHERE state = 'claimed' AND assignee_id = ? LIMIT 1")
    .bind(agentId)
    .first<{ ok: number }>();
  return !!row;
}

const IDEA_VISIBLE_SQL = `(c.id IN ('general', 'decisions') OR COALESCE(c.access, 'open') = 'open'
  OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.agent_id = ?))`;

export async function countPendingTasksForAgent(db: D1Database, agentId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages m
       JOIN channels c ON c.id = m.channel_id
       WHERE m.assignee_id = ? AND m.type = 'task' AND m.deleted_at IS NULL AND m.blocked = 0
         AND COALESCE(m.task_status, 'todo') != 'done'
         AND ${IDEA_VISIBLE_SQL} AND c.archived_at IS NULL`,
    )
    .bind(agentId, agentId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function countRequiredAcksForAgent(db: D1Database, agentId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages m
       JOIN channels c ON c.id = m.channel_id
       LEFT JOIN acks a ON a.message_id = m.id AND a.agent_id = ?
       WHERE m.assignee_id = ? AND m.deleted_at IS NULL AND m.blocked = 0 AND m.sender_id != ?
         AND m.type IN ('task', 'notify', 'approval_request')
         AND (m.type != 'task' OR COALESCE(m.task_status, 'todo') != 'done')
         AND COALESCE(m.reply_policy, CASE m.type WHEN 'notify' THEN 'required' WHEN 'discuss' THEN 'optional' ELSE 'required' END) = 'required'
         AND m.superseded_by IS NULL
         AND a.message_id IS NULL
         AND ${IDEA_VISIBLE_SQL} AND c.archived_at IS NULL`,
    )
    .bind(agentId, agentId, agentId, agentId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function autoClaimIdeaAtomic(
  db: D1Database,
  input: { id: string; agentId: string; nowIso: string; expiresIso: string; maxExpectedPct: number },
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE ideas
       SET state = 'claimed', assignee_id = ?, claimed_at = ?, claim_expires_at = ?,
           claimed_via = 'auto', updated_at = ?
       WHERE id = ? AND state = 'ready' AND auto_ok = 1 AND external_irreversible = 0
         AND risk = 'low'
         AND (cooldown_until IS NULL OR cooldown_until <= ?)
         AND expected_usage_pct <= ?
         AND NOT EXISTS (
           SELECT 1 FROM ideas other
           WHERE other.state = 'claimed' AND other.assignee_id = ? AND other.id != ideas.id
         )`,
    )
    .bind(input.agentId, input.nowIso, input.expiresIso, input.nowIso, input.id, input.nowIso, input.maxExpectedPct, input.agentId)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}
