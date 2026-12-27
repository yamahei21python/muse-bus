export interface Env {
  DB: D1Database;
  ARTIFACTS?: R2Bucket;
  CHANNEL: DurableObjectNamespace;
  OWNER_TOKEN?: string;
  MAX_AUTONOMOUS_TURNS?: string;
  DECISION_WRITER?: string;
  WAKE_DEBOUNCE_MS?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  OWNER_NOTIFY_WEBHOOK?: string;
  RETENTION_DAYS?: string;
  CAPACITY_WARN_MESSAGES?: string;
  CAPACITY_WARN_ARTIFACT_BYTES?: string;
  // Phase D live routing (keys are Worker secrets, never committed/stored in D1).
  GEMINI_API_KEY?: string;
  ROUTING_ENABLED?: string;
  ROUTING_MODEL?: string;
  ROUTING_TIMEOUT_MS?: string;
  ROUTING_ESCALATION_MS?: string;
  ROUTING_GEMINI_BASE?: string;
  // D1 read reduction knobs (optional; defaults in code).
  SNAPSHOT_CACHE_MS?: string;
  OWNER_NOTIFY_MIN_INTERVAL_MS?: string;
  OWNER_NOTIFY_IDLE_INTERVAL_MS?: string;
}

export interface AgentRow {
  id: string;
  name: string;
  role: 'muse' | 'owner';
  token_hash: string;
  created_at: string;
  revoked_at: string | null;
}

export type ChannelAccess = 'open' | 'invite';

export interface ChannelRow {
  id: string;
  name: string;
  topic: string;
  access: ChannelAccess;
  created_by: string | null;
  created_at: string;
  archived_at: string | null;
  archived_by: string | null;
}

export interface ChannelMemberRow {
  channel_id: string;
  agent_id: string;
  added_by: string;
  created_at: string;
}

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface MessageRow {
  seq: number;
  channel_seq: number | null;
  id: string;
  channel_id: string;
  sender_id: string;
  type: string;
  priority: number;
  thread_id: string | null;
  body: string;
  assignee_id: string | null;
  task_status: string | null;
  approval_status: ApprovalStatus | null;
  approval_decided_by: string | null;
  approval_decided_at: string | null;
  approval_note: string | null;
  ask_status?: 'pending' | 'answered' | null;
  ask_answer?: string | null;
  ask_answer_key?: string | null;
  ask_answered_by?: string | null;
  ask_answered_at?: string | null;
  reply_policy?: 'required' | 'optional' | 'none' | null;
  superseded_by?: string | null;
  pinned_at?: string | null;
  pinned_by?: string | null;
  routing_mode?: 'single' | 'none' | 'broadcast' | string | null;
  routing_target?: string | null;
  routing_escalate_at?: string | null;
  // Joined from routing_decisions on read paths (list/get); not a column.
  routing_fallback_reason?: string | null;
  gate_status?: 'open' | 'cleared' | string | null;
  gate_reason?: string | null;
  gate_decision_id?: string | null;
  gate_updated_at?: string | null;
  blocked_by?: string | null;
  blocked?: number | null;
  idempotency_key: string;
  meta: string;
  created_at: string;
  deleted_at: string | null;
}

export interface AckRow {
  message_id: string;
  agent_id: string;
  state: 'working' | 'cant' | 'no_reply';
  note: string;
  dispatch_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CursorRow {
  agent_id: string;
  channel_id: string;
  last_seq: number;
  updated_at: string;
}

export interface ArtifactRow {
  id: string;
  channel_id: string;
  name: string;
  version: number;
  filename: string;
  r2_key: string;
  sha256: string;
  size: number;
  uploaded_by: string;
  created_at: string;
}

// P1: discuss message -> uploaded artifacts (many, ordered).
export interface MessageAttachmentRow {
  message_id: string;
  artifact_id: string;
  position: number;
  created_at: string;
}

export interface AgentStatusRow {
  agent_id: string;
  last_success_at: string | null;
  next_planned_at: string | null;
  interval_ms: number;
  max_lag_ms: number;
  updated_at: string | null;
  usage_weekly_used_pct: number | null;
  usage_reset_at: string | null;
  usage_extra_text: string | null;
  usage_reported_at: string | null;
}

export interface AgentEventRow {
  seq: number;
  agent_id: string;
  message_id: string;
  reason: string;
  importance?: string;
  created_at: string;
}

// Gemini Decision shadow-routing judgment, one per message (first judge
// wins). probabilities is a JSON object keyed by routing choice.
export interface RoutingDecisionRow {
  message_id: string;
  judged_by: string;
  model: string;
  rule_version: string;
  choice: string;
  probabilities: string;
  confidence: number;
  margin: number;
  fallback: number;
  context_from_seq: number | null;
  context_to_seq: number | null;
  created_at: string;
  source?: string | null;
  mode?: string | null;
  fallback_reason?: string | null;
  adjusted_scores?: string | null;
  adjusted_choice?: string | null;
  adjusted_margin?: number | null;
  routed_to?: string | null;
  escalation_due_at?: string | null;
  latency_ms?: number | null;
}

export interface MessageClaimRow {
  message_id: string;
  agent_id: string;
  claim_token: string;
  claimed_at: string;
  expires_at: string;
  idempotency_key: string | null;
}

export interface WakeLogRow {
  seq: number;
  agent_id: string;
  reason: string;
  message_id: string | null;
  message_seq: number | null;
  signal_key: string | null;
  details: string;
  at: string;
}

export interface PushSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

export interface OwnerNotificationStateRow {
  item_key: string;
  kind: string;
  channel: string | null;
  notified_at: string;
  delivery: string;
}

export interface AgentResolutionRow {
  agent_id: string;
  item_key: string;
  resolved_by: string;
  note: string;
  resolved_at: string;
}

export type DispatchStatus = 'active' | 'settled' | 'ended' | 'destroyed' | 'stale';

export interface TaskDispatchRow {
  dispatch_id: string;
  message_id: string;
  agent_id: string;
  status: DispatchStatus;
  termination: 'settled' | 'ended' | 'destroyed' | null;
  outcome: 'succeeded' | 'failed' | 'blocked' | null;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
  idempotency_key: string | null;
}

export interface MessageResolutionRow {
  item_key: string;
  message_id: string;
  kind: string;
  resolved_by: string;
  note: string;
  resolved_at: string;
  idempotency_key: string | null;
}
