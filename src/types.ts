export interface Env {
  DB: D1Database;
  ARTIFACTS?: R2Bucket;
  CHANNEL: DurableObjectNamespace;
  OWNER_TOKEN?: string;
  MAX_AUTONOMOUS_TURNS?: string;
  DECISION_WRITER?: string;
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
}
