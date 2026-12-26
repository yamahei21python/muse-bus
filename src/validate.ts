// Pure validation + status helpers. No I/O, no Cloudflare globals: unit-testable.

export const MESSAGE_TYPES = ['notify', 'discuss', 'task', 'artifact', 'approval_request', 'decision'] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

export const ACK_STATES = ['working', 'cant', 'no_reply'] as const;
export type AckState = (typeof ACK_STATES)[number];

export const TASK_STATUSES = ['todo', 'doing', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const PRIORITY_MIN = 0;
export const PRIORITY_MAX = 2;

export const BODY_LIMITS: Record<MessageType, { min: number; max: number }> = {
  notify: { min: 0, max: 200 },
  discuss: { min: 1, max: 4000 },
  task: { min: 0, max: 280 },
  artifact: { min: 0, max: 280 },
  approval_request: { min: 1, max: 2000 },
  decision: { min: 1, max: 280 },
};

// null means "any key allowed" (discuss is the free-form human channel).
const META_ALLOWLIST: Record<MessageType, string[] | null> = {
  notify: ['pointer', 'kind', 'origin'],
  task: ['pointer', 'estimate', 'due', 'lineage', 'origin'],
  artifact: ['name', 'version', 'filename', 'pointer', 'sha256', 'size', 'lineage'],
  approval_request: ['options', 'pointer', 'deadline', 'origin'],
  decision: ['source_id', 'pointer', 'origin', 'copied'],
  discuss: null,
};

const RESERVED_META_KEYS = ['copied', 'promoted_to', 'deleted'];

const CHANNEL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9_:-]{8,80}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const ARTIFACT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const ARTIFACT_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const POINTER_RE = /^\S{1,1000}$/;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export interface ArtifactRef {
  name: string;
  version: number;
  filename: string;
}

export interface NormalizedMessageInput {
  channel_id: string;
  type: MessageType;
  body: string;
  priority: number;
  thread_id: string | null;
  assignee_id: string | null;
  task_status: TaskStatus | null;
  artifact_ref: ArtifactRef | null;
  pointer: string | null;
  idempotency_key: string;
  meta: Record<string, unknown>;
}

function codePointLen(s: string): number {
  return Array.from(s).length;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function validateMessageInput(raw: unknown): ValidationResult<NormalizedMessageInput> {
  if (!isPlainObject(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];

  const channel_id = typeof raw.channel_id === 'string' ? raw.channel_id : '';
  if (!CHANNEL_ID_RE.test(channel_id)) errors.push('invalid_channel_id');

  const typeRaw = typeof raw.type === 'string' ? raw.type : '';
  const type = (MESSAGE_TYPES as readonly string[]).includes(typeRaw) ? (typeRaw as MessageType) : null;
  if (!type) errors.push('invalid_type');

  const idempotency_key = typeof raw.idempotency_key === 'string' ? raw.idempotency_key : '';
  if (!IDEMPOTENCY_RE.test(idempotency_key)) errors.push('invalid_idempotency_key');

  if (!type) return { ok: false, errors };

  let body = '';
  if (raw.body !== undefined && raw.body !== null) {
    if (typeof raw.body !== 'string') errors.push('invalid_body');
    else body = raw.body;
  }
  const limits = BODY_LIMITS[type];
  if (codePointLen(body.trim()) < limits.min) errors.push('body_too_short');
  if (codePointLen(body) > limits.max) errors.push('body_too_long');
  if (type === 'decision' && /[\r\n]/.test(body)) errors.push('decision_must_be_single_line');

  let priority: number;
  if (raw.priority === undefined || raw.priority === null) {
    priority = type === 'notify' || type === 'approval_request' ? 1 : 0;
  } else if (typeof raw.priority === 'number' && Number.isInteger(raw.priority)) {
    priority = raw.priority;
  } else {
    priority = 0;
    errors.push('invalid_priority');
  }
  if (priority < PRIORITY_MIN || priority > PRIORITY_MAX) {
    errors.push('invalid_priority');
  }

  let thread_id: string | null = null;
  if (raw.thread_id !== undefined && raw.thread_id !== null && raw.thread_id !== '') {
    if (typeof raw.thread_id !== 'string' || !MESSAGE_ID_RE.test(raw.thread_id)) errors.push('invalid_thread_id');
    else thread_id = raw.thread_id;
  }

  let assignee_id: string | null = null;
  if (raw.assignee_id !== undefined && raw.assignee_id !== null && raw.assignee_id !== '') {
    if (typeof raw.assignee_id !== 'string' || !AGENT_ID_RE.test(raw.assignee_id)) errors.push('invalid_assignee_id');
    else assignee_id = raw.assignee_id;
  }

  if (type === 'task' || type === 'notify') {
    if (!assignee_id) errors.push('assignee_required');
  }
  if (type === 'approval_request') {
    if (assignee_id && assignee_id !== 'owner') errors.push('approval_assignee_is_owner');
    assignee_id = 'owner';
  }
  if (type === 'decision') {
    if (assignee_id) errors.push('decision_has_no_assignee');
    assignee_id = null;
  }

  let task_status: TaskStatus | null = null;
  if (type === 'task') {
    const ts = typeof raw.task_status === 'string' ? raw.task_status : '';
    if (!(TASK_STATUSES as readonly string[]).includes(ts)) errors.push('task_status_required');
    else task_status = ts as TaskStatus;
  } else if (raw.task_status !== undefined && raw.task_status !== null && raw.task_status !== '') {
    errors.push('task_status_only_for_task');
  }

  let artifact_ref: ArtifactRef | null = null;
  if (type === 'artifact') {
    if (raw.artifact !== undefined && raw.artifact !== null) {
      if (!isPlainObject(raw.artifact)) {
        errors.push('invalid_artifact_ref');
      } else {
        const name = typeof raw.artifact.name === 'string' ? raw.artifact.name : '';
        const filename = typeof raw.artifact.filename === 'string' ? raw.artifact.filename : '';
        const versionRaw = raw.artifact.version;
        const version = typeof versionRaw === 'number' ? versionRaw : NaN;
        const artErrors: string[] = [];
        if (!ARTIFACT_NAME_RE.test(name)) artErrors.push('invalid_artifact_name');
        if (!ARTIFACT_FILE_RE.test(filename)) artErrors.push('invalid_artifact_filename');
        if (!Number.isInteger(version) || version < 1 || version > 100000) artErrors.push('invalid_artifact_version');
        if (artErrors.length > 0) errors.push(...artErrors);
        else artifact_ref = { name, version, filename };
      }
    }
  } else if (raw.artifact !== undefined && raw.artifact !== null) {
    errors.push('artifact_only_for_artifact');
  }

  let pointer: string | null = null;
  if (raw.pointer !== undefined && raw.pointer !== null && raw.pointer !== '') {
    if (typeof raw.pointer !== 'string' || !POINTER_RE.test(raw.pointer)) errors.push('invalid_pointer');
    else pointer = raw.pointer;
  }
  if (type === 'notify' && !pointer) errors.push('notify_needs_pointer');
  if (type === 'artifact' && !artifact_ref && !pointer) errors.push('artifact_needs_ref_or_pointer');

  let meta: Record<string, unknown> = {};
  if (raw.meta !== undefined && raw.meta !== null) {
    if (!isPlainObject(raw.meta)) errors.push('invalid_meta');
    else meta = { ...raw.meta };
  }
  const allow = META_ALLOWLIST[type];
  for (const key of Object.keys(meta)) {
    if (RESERVED_META_KEYS.includes(key)) errors.push(`meta_key_reserved:${key}`);
    if (allow && !allow.includes(key)) errors.push(`meta_key_not_allowed:${key}`);
  }
  let metaLen = 0;
  try {
    metaLen = JSON.stringify(meta).length;
  } catch {
    errors.push('invalid_meta');
  }
  if (metaLen > 4000) errors.push('meta_too_large');

  if (errors.length > 0) return { ok: false, errors };

  if (pointer) meta.pointer = pointer;

  return {
    ok: true,
    value: {
      channel_id,
      type,
      body,
      priority,
      thread_id,
      assignee_id,
      task_status,
      artifact_ref,
      pointer,
      idempotency_key,
      meta,
    },
  };
}

export interface NormalizedAckInput {
  state: AckState;
  note: string;
}

export function validateAckInput(raw: unknown): ValidationResult<NormalizedAckInput> {
  if (!isPlainObject(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];

  const stateRaw = typeof raw.state === 'string' ? raw.state : '';
  if (!stateRaw) errors.push('ack_state_required');
  else if (!(ACK_STATES as readonly string[]).includes(stateRaw)) errors.push('invalid_ack_state');

  let note = '';
  if (raw.note !== undefined && raw.note !== null) {
    if (typeof raw.note !== 'string') errors.push('invalid_note');
    else note = raw.note;
  }
  if (codePointLen(note) > 1000) errors.push('note_too_long');
  if (stateRaw === 'cant' && note.trim() === '') errors.push('cant_requires_reason');

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { state: stateRaw as AckState, note } };
}

export function validateTaskStatusInput(raw: unknown): ValidationResult<TaskStatus> {
  const status = isPlainObject(raw) && typeof raw.status === 'string' ? raw.status : '';
  if (!(TASK_STATUSES as readonly string[]).includes(status)) return { ok: false, errors: ['task_status_required'] };
  return { ok: true, value: status as TaskStatus };
}

// --- silent death (無言死) ---

export const GRACE_MIN_MS = 30_000;
export const GRACE_MAX_MS = 300_000;

export interface StatusLike {
  last_success_at: string | null;
  next_planned_at: string | null;
  max_lag_ms: number;
  interval_ms: number;
}

export interface SilentDeath {
  silent: boolean;
  overdue_ms: number;
  grace_ms: number;
  next_planned_at: string | null;
}

export function computeGraceMs(maxLagMs: number): number {
  const lag = Number.isFinite(maxLagMs) && maxLagMs > 0 ? maxLagMs : 0;
  return Math.min(GRACE_MAX_MS, Math.max(GRACE_MIN_MS, Math.round(lag)));
}

// 過去の遅れ幅ベース: observed lag を記録し、古いピークは毎回 0.9 倍に減衰させる。
export function updateMaxLagMs(oldMaxLagMs: number, observedLagMs: number): number {
  const old = Number.isFinite(oldMaxLagMs) && oldMaxLagMs > 0 ? oldMaxLagMs : 0;
  const observed = Number.isFinite(observedLagMs) && observedLagMs > 0 ? observedLagMs : 0;
  return Math.max(0, Math.round(Math.max(observed, old * 0.9)));
}

export function computeSilentDeath(status: StatusLike | null, nowMs: number): SilentDeath {
  const graceMs = computeGraceMs(status?.max_lag_ms ?? 0);
  if (!status || !status.next_planned_at) {
    return { silent: false, overdue_ms: 0, grace_ms: graceMs, next_planned_at: null };
  }
  const next = Date.parse(status.next_planned_at);
  if (!Number.isFinite(next)) {
    return { silent: false, overdue_ms: 0, grace_ms: graceMs, next_planned_at: status.next_planned_at };
  }
  const overdue = nowMs - next;
  return {
    silent: overdue > graceMs,
    overdue_ms: Math.max(0, overdue),
    grace_ms: graceMs,
    next_planned_at: status.next_planned_at,
  };
}

// カーソルは前進のみ。
export function advanceCursor(current: number, incoming: number): number {
  const c = Number.isFinite(current) && current > 0 ? Math.floor(current) : 0;
  const i = Number.isFinite(incoming) && incoming > 0 ? Math.floor(incoming) : 0;
  return Math.max(c, i);
}

// FTS5 クエリ: 各語を token-safe 文字だけに絞って引用 + prefix 化。
// 演算子注入を防ぎつつ、OR/AND/NEAR 等の予約語も "OR"* として安全に検索できる。
export function buildFtsQuery(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const terms = raw
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}_]/gu, ''))
    .filter((t) => t.length > 0)
    .slice(0, 10);
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t}"*`).join(' AND ');
}
