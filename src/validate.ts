// Pure validation + status helpers. No I/O, no Cloudflare globals: unit-testable.

export const MESSAGE_TYPES = ['notify', 'discuss', 'task', 'artifact', 'approval_request', 'decision', 'ask'] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

export const ACK_STATES = ['working', 'cant', 'no_reply'] as const;
export type AckState = (typeof ACK_STATES)[number];

export const TASK_STATUSES = ['todo', 'doing', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const PRIORITY_MIN = 0;
export const PRIORITY_MAX = 2;

export const REPLY_POLICIES = ['required', 'optional', 'none'] as const;
export type ReplyPolicy = (typeof REPLY_POLICIES)[number];

export function defaultReplyPolicy(type: MessageType): ReplyPolicy {
  if (type === 'decision') return 'none';
  if (type === 'notify') return 'required';
  if (type === 'discuss' || type === 'artifact') return 'optional';
  return 'required';
}

export const API_VERSION = 2;
export const CAPABILITIES = [
  'needs_you',
  'ask',
  'worker_done',
  'dispatch_fencing',
  'claims',
  'atomic_inbox',
  'wake_importance',
  'wake_debounce',
  'reply_policy',
  'channel_membership',
  'wake_log',
  'push_notifications',
  'supersede',
  'pins',
  'audit_self',
  'metrics',
  'routing_live',
  'peer_unread',
  'my_message_acks',
] as const;

export const BODY_LIMITS: Record<MessageType, { min: number; max: number }> = {
  notify: { min: 0, max: 200 },
  discuss: { min: 1, max: 20000 },
  task: { min: 0, max: 280 },
  artifact: { min: 0, max: 280 },
  approval_request: { min: 1, max: 2000 },
  decision: { min: 1, max: 280 },
  ask: { min: 1, max: 2000 },
};

// null means "any key allowed" (discuss is the free-form human channel).
const META_ALLOWLIST: Record<MessageType, string[] | null> = {
  notify: ['pointer', 'kind', 'origin', 'waiting'],
  task: ['pointer', 'estimate', 'due', 'lineage', 'origin', 'waiting'],
  artifact: ['name', 'version', 'filename', 'pointer', 'sha256', 'size', 'lineage'],
  approval_request: ['options', 'pointer', 'deadline', 'origin'],
  decision: ['source_id', 'pointer', 'origin', 'copied'],
  ask: ['options', 'deadline', 'origin', 'pointer'],
  discuss: null,
};

// 'attachments' is server-written from verified artifact rows (P1); clients
// pass refs in the top-level `attachments` field, never inside meta.
const RESERVED_META_KEYS = ['copied', 'promoted_to', 'deleted', 'attachments', 'worker_done', 'dispatch_id', 'dispatch_status', 'ask_status', 'ask_answer', 'ask_answer_key', 'ask_answered_by', 'ask_answered_at', 'resolved', 'reply_policy', 'importance', 'blocked_by', 'blocked'];

export const MAX_ATTACHMENTS_PER_MESSAGE = 10;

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
  blocked_by: string[];
  artifact_ref: ArtifactRef | null;
  // P1: discuss-only multi-attachment refs (already-uploaded artifacts).
  attachments: ArtifactRef[];
  pointer: string | null;
  idempotency_key: string;
  reply_policy: ReplyPolicy;
  meta: Record<string, unknown>;
}

function codePointLen(s: string): number {
  return Array.from(s).length;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function parseArtifactRef(raw: unknown, errors: string[]): ArtifactRef | null {
  if (!isPlainObject(raw)) {
    errors.push('invalid_artifact_ref');
    return null;
  }
  const name = typeof raw.name === 'string' ? raw.name : '';
  const filename = typeof raw.filename === 'string' ? raw.filename : '';
  const version = typeof raw.version === 'number' ? raw.version : NaN;
  const artErrors: string[] = [];
  if (!ARTIFACT_NAME_RE.test(name)) artErrors.push('invalid_artifact_name');
  if (!ARTIFACT_FILE_RE.test(filename)) artErrors.push('invalid_artifact_filename');
  if (!Number.isInteger(version) || version < 1 || version > 100000) artErrors.push('invalid_artifact_version');
  if (artErrors.length > 0) {
    errors.push(...artErrors);
    return null;
  }
  return { name, version, filename };
}

export const MAX_BLOCKED_BY = 50;

function parseBlockedByList(raw: unknown, errors: string[]): string[] {
  if (!Array.isArray(raw)) {
    errors.push('invalid_blocked_by');
    return [];
  }
  if (raw.length > MAX_BLOCKED_BY) {
    errors.push('too_many_blocked_by');
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !MESSAGE_ID_RE.test(item)) {
      errors.push('invalid_blocked_by');
      continue;
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function validateTaskDependenciesInput(raw: unknown): ValidationResult<{ blocked_by: string[] }> {
  if (!isPlainObject(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];
  if (!hasOwn(raw, 'blocked_by')) errors.push('blocked_by_required');
  const blocked_by = hasOwn(raw, 'blocked_by') ? parseBlockedByList(raw.blocked_by, errors) : [];
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { blocked_by } };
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

  // P1 attachments: discuss only, refs to already-uploaded artifacts.
  // Parsed before the body check so an attachment-only discuss (empty body,
  // like dropping a file into PC Muse) is valid. Existing types are
  // untouched: artifact keeps its single ref / pointer contract.
  const attachments: ArtifactRef[] = [];
  if (raw.attachments !== undefined && raw.attachments !== null) {
    if (type !== 'discuss') errors.push('attachments_only_for_discuss');
    else if (!Array.isArray(raw.attachments)) errors.push('invalid_attachments');
    else {
      if (raw.attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) errors.push('too_many_attachments');
      const seen = new Set<string>();
      for (const item of raw.attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
        const ref = parseArtifactRef(item, errors);
        if (!ref) continue;
        const key = `${ref.name}@${ref.version}`;
        if (seen.has(key)) errors.push('duplicate_attachment');
        else {
          seen.add(key);
          attachments.push(ref);
        }
      }
    }
  }

  let body = '';
  if (raw.body !== undefined && raw.body !== null) {
    if (typeof raw.body !== 'string') errors.push('invalid_body');
    else body = raw.body;
  }
  const limits = BODY_LIMITS[type];
  const bodyMin = type === 'discuss' && attachments.length > 0 ? 0 : limits.min;
  if (codePointLen(body.trim()) < bodyMin) errors.push('body_too_short');
  if (codePointLen(body) > limits.max) errors.push('body_too_long');
  if (type === 'decision' && /[\r\n]/.test(body)) errors.push('decision_must_be_single_line');

  let priority: number;
  if (raw.priority === undefined || raw.priority === null) {
    priority = type === 'notify' || type === 'approval_request' || type === 'ask' ? 1 : 0;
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
  if (type === 'ask') {
    // Owner ask (no assignee or assignee=owner) is a question with options
    // for the owner. Agent ask (assignee=<agent>) is an immediate-wake
    // question to that agent; options are optional there (2026-12-30,
    // guide requests from OPPOMuse to MacMuse).
    if (!assignee_id) assignee_id = 'owner';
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

  // Phase P1 task DAG: top-level blocked_by = prerequisite task message IDs.
  let blocked_by: string[] = [];
  if (raw.blocked_by !== undefined && raw.blocked_by !== null) {
    if (type !== 'task') {
      errors.push('blocked_by_only_for_task');
    } else {
      const parsed = parseBlockedByList(raw.blocked_by, errors);
      blocked_by = parsed;
    }
  }

  let artifact_ref: ArtifactRef | null = null;
  if (type === 'artifact') {
    if (raw.artifact !== undefined && raw.artifact !== null) {
      artifact_ref = parseArtifactRef(raw.artifact, errors);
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
  // ask accepts top-level options/deadline as a convenience; normalized into meta.
  if (type === 'ask') {
    if (raw.options !== undefined && meta.options === undefined) meta.options = raw.options;
    if (raw.deadline !== undefined && meta.deadline === undefined) meta.deadline = raw.deadline;
  }
  const askOptionsOut = type === 'ask' ? validateAskOptions(meta.options) : null;
  if (type === 'ask') {
    const optionsRequired = assignee_id === 'owner';
    if (!askOptionsOut || !askOptionsOut.ok) {
      if (optionsRequired || meta.options !== undefined) {
        const errs = askOptionsOut && !askOptionsOut.ok ? askOptionsOut.errors : ['ask_options_required'];
        errors.push(...errs);
      }
    } else {
      meta.options = askOptionsOut.value;
    }
    if (meta.deadline !== undefined && meta.deadline !== null && meta.deadline !== '') {
      if (typeof meta.deadline !== 'string' || !Number.isFinite(Date.parse(meta.deadline))) {
        errors.push('invalid_ask_deadline');
      } else {
        meta.deadline = new Date(Date.parse(meta.deadline)).toISOString();
      }
    } else if (meta.deadline !== undefined) {
      delete meta.deadline;
    }
  }
  if (type === 'approval_request' && typeof meta.deadline === 'string' && Number.isFinite(Date.parse(meta.deadline))) {
    meta.deadline = new Date(Date.parse(meta.deadline)).toISOString();
  }
  // Compatibility: task dependency may be supplied as meta.blocked_by; it is
  // normalized to the canonical top-level field and never stored in meta.
  if (type === 'task' && meta.blocked_by !== undefined && meta.blocked_by !== null) {
    if (blocked_by.length === 0) blocked_by = parseBlockedByList(meta.blocked_by, errors);
    delete meta.blocked_by;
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

  let reply_policy = defaultReplyPolicy(type);
  if (raw.reply_policy !== undefined && raw.reply_policy !== null && raw.reply_policy !== '') {
    if (typeof raw.reply_policy !== 'string' || !(REPLY_POLICIES as readonly string[]).includes(raw.reply_policy)) {
      errors.push('invalid_reply_policy');
    } else {
      reply_policy = raw.reply_policy as ReplyPolicy;
    }
  }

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
      blocked_by,
      artifact_ref,
      attachments,
      pointer,
      idempotency_key,
      reply_policy,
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

// --- ask (minimal structured question: 2..4 options + optional deadline) ---

export function validateAskOptions(raw: unknown): ValidationResult<string[]> {
  if (!Array.isArray(raw)) return { ok: false, errors: ['ask_options_required'] };
  if (raw.length < 2 || raw.length > 4) return { ok: false, errors: ['ask_options_count'] };
  const errors: string[] = [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      errors.push('invalid_ask_option');
      continue;
    }
    const label = item.trim();
    if (!label) errors.push('ask_option_empty');
    else if (codePointLen(label) > 200) errors.push('ask_option_too_long');
    else out.push(label);
  }
  if (new Set(out).size !== out.length) errors.push('ask_options_duplicate');
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: out };
}

export interface NormalizedAskAnswer {
  answer: string;
  option_index: number;
}

export function validateAskAnswerInput(raw: unknown, options: string[]): ValidationResult<NormalizedAskAnswer> {
  if (!isPlainObject(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];
  let chosen = '';
  let index = -1;
  if (raw.option_index !== undefined && raw.option_index !== null) {
    if (typeof raw.option_index !== 'number' || !Number.isInteger(raw.option_index)) {
      errors.push('invalid_option_index');
    } else if (raw.option_index < 0 || raw.option_index >= options.length) {
      errors.push('invalid_option_index');
    } else {
      index = raw.option_index;
      chosen = options[index];
    }
  }
  const rawAnswer = raw.option !== undefined ? raw.option : raw.answer;
  if (chosen === '' && rawAnswer !== undefined && rawAnswer !== null) {
    if (typeof rawAnswer !== 'string') errors.push('invalid_ask_answer');
    else {
      const found = options.indexOf(rawAnswer);
      if (found < 0) errors.push('invalid_ask_answer');
      else {
        index = found;
        chosen = options[found];
      }
    }
  }
  if (chosen === '' && errors.length === 0) errors.push('ask_answer_required');
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { answer: chosen, option_index: index } };
}

// --- worker_done (structured task completion evidence) ---

export const WORKER_DONE_OUTCOMES = ['succeeded', 'failed', 'blocked'] as const;
export type WorkerDoneOutcome = (typeof WORKER_DONE_OUTCOMES)[number];

export interface NormalizedWorkerDone {
  outcome: WorkerDoneOutcome;
  summary: string;
  files_modified: string[];
  commit: string | null;
  pr: string | null;
  test_results: unknown;
  remaining: unknown;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function validateWorkerDone(raw: unknown): ValidationResult<NormalizedWorkerDone> {
  if (raw === undefined || raw === null) return { ok: false, errors: ['worker_done_required'] };
  if (!isPlainObject(raw)) return { ok: false, errors: ['worker_done_invalid'] };
  const errors: string[] = [];

  const outcomeRaw = typeof raw.outcome === 'string' ? raw.outcome : '';
  if (!(WORKER_DONE_OUTCOMES as readonly string[]).includes(outcomeRaw)) {
    errors.push(outcomeRaw ? 'worker_done_outcome_invalid' : 'worker_done_outcome_required');
  }

  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  if (!summary) errors.push('worker_done_summary_required');
  else if (codePointLen(summary) > 4000) errors.push('worker_done_summary_too_long');

  const filesRaw = hasOwn(raw, 'files_modified')
    ? raw.files_modified
    : hasOwn(raw, 'files-modified')
      ? raw['files-modified']
      : raw.files;
  const files: string[] = [];
  if (filesRaw !== undefined && filesRaw !== null) {
    if (!Array.isArray(filesRaw)) errors.push('worker_done_files_invalid');
    else {
      for (const f of filesRaw) {
        if (typeof f !== 'string' || !f.trim()) errors.push('worker_done_files_invalid');
        else files.push(f.trim());
      }
    }
  }
  const commitRaw = raw.commit !== undefined ? raw.commit : raw.commit_sha;
  const prRaw = raw.pr !== undefined ? raw.pr : raw.pr_url !== undefined ? raw.pr_url : raw.pr_number;
  const commit = typeof commitRaw === 'string' && commitRaw.trim() ? commitRaw.trim() : null;
  const pr = typeof prRaw === 'string' && prRaw.trim() ? prRaw.trim() : typeof prRaw === 'number' ? String(prRaw) : null;
  if (files.length === 0 && !commit && !pr) errors.push('worker_done_files_or_commit_required');

  const testsRaw = hasOwn(raw, 'test_results') ? raw.test_results : raw.tests;
  let testsValid = false;
  if (typeof testsRaw === 'string') testsValid = testsRaw.trim().length > 0;
  else if (Array.isArray(testsRaw)) testsValid = testsRaw.length > 0;
  else if (isPlainObject(testsRaw)) testsValid = Object.keys(testsRaw).length > 0;
  if (!testsValid) errors.push('worker_done_test_results_required');

  const remainingPresent = hasOwn(raw, 'remaining');
  let remaining: unknown = null;
  if (!remainingPresent || raw.remaining === null || raw.remaining === undefined) {
    errors.push('worker_done_remaining_required');
  } else if (typeof raw.remaining === 'string') {
    if (codePointLen(raw.remaining) > 2000) errors.push('worker_done_remaining_too_long');
    remaining = raw.remaining.trim();
  } else if (Array.isArray(raw.remaining)) {
    const items: string[] = [];
    for (const item of raw.remaining) {
      if (typeof item !== 'string') errors.push('worker_done_remaining_invalid');
      else items.push(item.trim());
    }
    remaining = items;
  } else {
    errors.push('worker_done_remaining_invalid');
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      outcome: outcomeRaw as WorkerDoneOutcome,
      summary,
      files_modified: files,
      commit,
      pr,
      test_results: testsRaw,
      remaining,
    },
  };
}

export const DISPATCH_TERMINATIONS = ['ended', 'destroyed'] as const;
export type DispatchTermination = (typeof DISPATCH_TERMINATIONS)[number];

export function validateDispatchTerminationInput(raw: unknown): ValidationResult<{ termination: DispatchTermination; reason: string }> {
  if (!isPlainObject(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];
  const term = typeof raw.termination === 'string' ? raw.termination : '';
  if (!(DISPATCH_TERMINATIONS as readonly string[]).includes(term)) {
    errors.push(term === 'settled' ? 'settled_requires_worker_done' : 'invalid_termination');
  }
  let reason = '';
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string') errors.push('invalid_reason');
    else reason = raw.reason.trim();
  }
  if (codePointLen(reason) > 1000) errors.push('reason_too_long');
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { termination: term as DispatchTermination, reason } };
}

export function isValidIdempotencyKey(v: unknown): v is string {
  return typeof v === 'string' && IDEMPOTENCY_RE.test(v);
}

// --- claims / inbox / wake ---

export const CLAIM_TTL_DEFAULT_SECONDS = 300;
export const CLAIM_TTL_MIN_SECONDS = 10;
export const CLAIM_TTL_MAX_SECONDS = 86400;
export const CLAIM_TOKEN_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

export function validateClaimInput(raw: unknown): ValidationResult<{ ttl_seconds: number; claim_token: string | null }> {
  if (!isPlainObject(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];
  let ttl = CLAIM_TTL_DEFAULT_SECONDS;
  if (raw.ttl_seconds !== undefined && raw.ttl_seconds !== null) {
    if (typeof raw.ttl_seconds !== 'number' || !Number.isFinite(raw.ttl_seconds)) errors.push('invalid_ttl_seconds');
    else {
      ttl = Math.trunc(raw.ttl_seconds);
      if (ttl < CLAIM_TTL_MIN_SECONDS || ttl > CLAIM_TTL_MAX_SECONDS) errors.push('invalid_ttl_seconds');
    }
  }
  let claim_token: string | null = null;
  if (raw.claim_token !== undefined && raw.claim_token !== null && raw.claim_token !== '') {
    if (typeof raw.claim_token !== 'string' || !CLAIM_TOKEN_RE.test(raw.claim_token)) errors.push('invalid_claim_token');
    else claim_token = raw.claim_token;
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { ttl_seconds: ttl, claim_token } };
}

export interface WakeLogInput {
  reason: string;
  message_id: string | null;
  message_seq: number | null;
  signal_key: string | null;
  reasons: unknown[];
  details: Record<string, unknown>;
}

export function validateWakeLogInput(raw: unknown): ValidationResult<WakeLogInput> {
  if (!isPlainObject(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
  if (!reason) errors.push('wake_reason_required');
  else if (codePointLen(reason) > 500) errors.push('wake_reason_too_long');
  let message_id: string | null = null;
  if (raw.message_id !== undefined && raw.message_id !== null && raw.message_id !== '') {
    if (typeof raw.message_id !== 'string' || !MESSAGE_ID_RE.test(raw.message_id)) errors.push('invalid_message_id');
    else message_id = raw.message_id;
  }
  let message_seq: number | null = null;
  if (raw.message_seq !== undefined && raw.message_seq !== null) {
    if (typeof raw.message_seq !== 'number' || !Number.isInteger(raw.message_seq) || raw.message_seq < 0) {
      errors.push('invalid_message_seq');
    } else message_seq = raw.message_seq;
  }
  let signal_key: string | null = null;
  if (raw.signal_key !== undefined && raw.signal_key !== null && raw.signal_key !== '') {
    if (typeof raw.signal_key !== 'string' || raw.signal_key.length > 200) errors.push('invalid_signal_key');
    else signal_key = raw.signal_key;
  }
  const reasons = Array.isArray(raw.reasons) ? raw.reasons.slice(0, 50) : [];
  let details: Record<string, unknown> = {};
  if (raw.details !== undefined && raw.details !== null) {
    if (!isPlainObject(raw.details)) errors.push('invalid_details');
    else details = raw.details;
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { reason, message_id, message_seq, signal_key, reasons, details } };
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

// --- channel membership / task assignee (pure rules, enforced server-side) ---

export const CHANNEL_ACCESSES = ['open', 'invite'] as const;
export type ChannelAccess = (typeof CHANNEL_ACCESSES)[number];

// Channels that always include every agent, whatever the stored access says.
export const OPEN_CHANNEL_IDS = ['general', 'decisions'] as const;

export function effectiveChannelAccess(channelId: string, access: string | null | undefined): ChannelAccess {
  if ((OPEN_CHANNEL_IDS as readonly string[]).includes(channelId)) return 'open';
  return access === 'invite' ? 'invite' : 'open';
}

export interface ChannelAccessInput {
  channelId: string;
  access: string | null | undefined;
  isOwner: boolean;
  isMember: boolean;
}

// Owner sees everything. Open channels include every agent. Invite channels
// include members only: non-members cannot read, post, or wake on unread.
export function canAccessChannel(input: ChannelAccessInput): boolean {
  if (input.isOwner) return true;
  if (effectiveChannelAccess(input.channelId, input.access) === 'open') return true;
  return input.isMember;
}

export interface MemberManageInput {
  channelId: string;
  access: string | null | undefined;
  isOwner: boolean;
  actor: string;
  createdBy: string | null | undefined;
}

// Only the owner or the channel creator adds/removes members, and only on
// invite channels (open channels have no membership to manage).
export function canManageMembers(input: MemberManageInput): boolean {
  if (effectiveChannelAccess(input.channelId, input.access) !== 'invite') return false;
  return input.isOwner || (!!input.createdBy && input.actor === input.createdBy);
}

// --- channel archive (pure rules, enforced server-side) ---

// general / decisions are the always-on rooms; they can never be archived.
export const ARCHIVE_PROTECTED_CHANNEL_IDS = OPEN_CHANNEL_IDS;

export function isArchiveProtectedChannel(channelId: string): boolean {
  return (ARCHIVE_PROTECTED_CHANNEL_IDS as readonly string[]).includes(channelId);
}

export function isChannelArchived(channel: { archived_at?: string | null } | null | undefined): boolean {
  return !!channel?.archived_at;
}

export interface ChannelArchiveInput {
  channelId: string;
  isOwner: boolean;
  actor: string;
  createdBy: string | null | undefined;
}

// Only the owner archives / unarchives a channel (owner decision
// 2026-12-26; creators ask the owner). Protected rooms are refused for
// everyone (the route answers 400 there before this permission check, so
// this also returning false is a backstop).
export function canArchiveChannel(input: ChannelArchiveInput): boolean {
  if (isArchiveProtectedChannel(input.channelId)) return false;
  return input.isOwner;
}

export const EXPORT_FORMATS = ['md', 'json'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export function parseExportFormat(raw: string | null): ExportFormat | null {
  if (raw === null || raw === '') return 'md';
  return (EXPORT_FORMATS as readonly string[]).includes(raw) ? (raw as ExportFormat) : null;
}

export function validateChannelCreateInput(raw: unknown): ValidationResult<{
  id: string;
  name: string;
  topic: string;
  access: ChannelAccess;
  members: string[];
}> {
  if (!isPlainObject(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!CHANNEL_ID_RE.test(id)) errors.push('invalid_channel_id');
  // Default stays 'open' for backward compatibility with existing callers;
  // the Web UI sends access explicitly (invite by default there).
  const accessRaw = raw.access === undefined || raw.access === null ? 'open' : raw.access;
  const access = (CHANNEL_ACCESSES as readonly string[]).includes(String(accessRaw))
    ? (accessRaw as ChannelAccess)
    : null;
  if (!access) errors.push('invalid_channel_access');
  // general/decisions are seeded open; recreating them as invite is refused
  // by the exists check in the route, and effectiveChannelAccess keeps them open.
  let members: string[] = [];
  if (raw.members !== undefined && raw.members !== null) {
    if (!Array.isArray(raw.members)) errors.push('invalid_members');
    else {
      for (const m of raw.members) {
        if (typeof m !== 'string' || !AGENT_ID_RE.test(m) || m === 'owner') errors.push('invalid_member_id');
        else if (!members.includes(m)) members.push(m);
      }
      if (members.length > 20) errors.push('too_many_members');
    }
  }
  if (access === 'open' && members.length > 0) errors.push('members_only_for_invite_channel');
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : id;
  const topic = typeof raw.topic === 'string' ? raw.topic.slice(0, 280) : '';
  if (errors.length > 0 || !access) return { ok: false, errors };
  return { ok: true, value: { id, name, topic, access, members } };
}

export function validateMemberInput(raw: unknown): ValidationResult<{ agent_id: string }> {
  if (!isPlainObject(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const agentId = typeof raw.agent_id === 'string' ? raw.agent_id : '';
  if (!AGENT_ID_RE.test(agentId) || agentId === 'owner') return { ok: false, errors: ['invalid_member_id'] };
  return { ok: true, value: { agent_id: agentId } };
}

export function validateAssignInput(raw: unknown): ValidationResult<{ assignee_id: string }> {
  if (!isPlainObject(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const assigneeId = typeof raw.assignee_id === 'string' ? raw.assignee_id : '';
  if (!AGENT_ID_RE.test(assigneeId) || assigneeId === 'owner') {
    return { ok: false, errors: ['invalid_assignee_id'] };
  }
  return { ok: true, value: { assignee_id: assigneeId } };
}

// Task work is assignee-only: only the assignee may ack (any state) or move
// the status. The owner may move status / reassign, but never acks as agent.
// Everyone else is read + discuss only.
export function canWorkTask(input: {
  isOwner: boolean;
  actor: string;
  assigneeId: string | null;
  action: 'ack' | 'status' | 'assign';
  senderId?: string;
}): boolean {
  if (input.action === 'ack') return !input.isOwner && !!input.assigneeId && input.actor === input.assigneeId;
  if (input.action === 'status') return input.isOwner || (!!input.assigneeId && input.actor === input.assigneeId);
  // assign: owner, or the agent who sent the task
  return input.isOwner || (!!input.senderId && input.actor === input.senderId);
}
