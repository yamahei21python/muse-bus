// Pure control-tower state calculation. Shared by Needs-you and channel state colors
// so color semantics are defined exactly once.

export const STALE_WORKING_MS = 30 * 60 * 1000;

export const CHANNEL_STATE_ORDER = ['needs_decision', 'in_progress', 'unread', 'done', 'quiet'] as const;
export type ChannelStateName = (typeof CHANNEL_STATE_ORDER)[number];

export interface ChannelStateMeta {
  label: string;
  color: string;
  css_class: string;
  /** true when the UI should also render a dot marker (unread-only) */
  dot: boolean;
}

export const CHANNEL_STATE_META: Record<ChannelStateName, ChannelStateMeta> = {
  needs_decision: { label: '要判断', color: 'orange', css_class: 'needs-decision', dot: false },
  in_progress: { label: '進行中', color: 'blue', css_class: 'in-progress', dot: false },
  unread: { label: '未読', color: 'dot', css_class: 'unread', dot: true },
  done: { label: '完了', color: 'green', css_class: 'done', dot: false },
  quiet: { label: '静か', color: 'gray', css_class: 'quiet', dot: false },
};

export interface NeedsOption {
  id: string;
  label: string;
  option_index?: number;
  option?: string;
}

export type NeedsKind = 'approval_request' | 'discuss' | 'ack_cant' | 'stale_working' | 'ask' | 'agent_stale' | 'gate';

export interface NeedsItem {
  item_key: string;
  kind: NeedsKind;
  waiting_on: string;
  title: string;
  decision: string;
  detail: string;
  options: NeedsOption[];
  deadline: string | null;
  expired: boolean;
  link: string;
  channel_id: string;
  message_id: string;
  thread_id: string | null;
  root_id: string;
  seq: number;
  sender_id: string;
  assignee_id: string | null;
  responsible_agent_id: string | null;
  created_at: string;
  age_ms: number;
  deadline_ms: number | null;
  read: boolean;
  meta?: Record<string, unknown>;
}

export interface WaitingItem {
  item_key: string;
  kind: 'waiting';
  wait_type: string;
  waiting_on: string;
  title: string;
  decision: string;
  detail: string;
  options: NeedsOption[];
  deadline: string | null;
  link: string;
  channel_id: string;
  message_id: string;
  thread_id: string | null;
  root_id: string;
  seq: number;
  sender_id: string;
  assignee_id: string | null;
  responsible_agent_id: string | null;
  created_at: string;
  age_ms: number;
  // Phase P1 task DAG waiting reason (task_dependency only).
  blocked_by?: string[];
  waiting_on_tasks?: Array<{ id: string; title: string; status: string }>;
}

export type NeedsKindCounts = Record<string, number>;

export function summarizeNeedsKinds(needs: NeedsItem[]): NeedsKindCounts {
  const out: NeedsKindCounts = {};
  for (const n of needs) out[n.kind] = (out[n.kind] ?? 0) + 1;
  return out;
}

export interface ChannelStateView {
  channel_id: string;
  name: string;
  state: ChannelStateName;
  label: string;
  color: string;
  css_class: string;
  dot: boolean;
  badge: number;
  needs_count: number;
  waiting_count: number;
  in_progress_count: number;
  unread: number;
  waiting_on: string[];
  summary: string;
}

export interface StaleEvaluation {
  stale: boolean;
  elapsed_ms: number;
  last_activity_at: string | null;
  deadline: string | null;
}

export function evaluateStaleWorking(
  timestamps: Array<string | null | undefined>,
  nowMs: number,
  thresholdMs = STALE_WORKING_MS,
): StaleEvaluation {
  let latest = 0;
  let latestIso: string | null = null;
  for (const raw of timestamps) {
    if (!raw) continue;
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) continue;
    if (t > latest) {
      latest = t;
      latestIso = new Date(t).toISOString();
    }
  }
  if (!latestIso) {
    return { stale: false, elapsed_ms: 0, last_activity_at: null, deadline: null };
  }
  const elapsed = Math.max(0, nowMs - latest);
  return {
    stale: elapsed > thresholdMs,
    elapsed_ms: elapsed,
    last_activity_at: latestIso,
    deadline: new Date(latest + thresholdMs).toISOString(),
  };
}

export function messageLink(channelId: string, messageId: string, rootId?: string | null): string {
  let link = `#ch=${encodeURIComponent(channelId)}&msg=${encodeURIComponent(messageId)}`;
  if (rootId) link += `&root=${encodeURIComponent(rootId)}`;
  return link;
}

export function computeChannelState(input: {
  needs: NeedsItem[];
  waiting: WaitingItem[];
  in_progress_count: number;
  unread: number;
  recently_done: boolean;
}): {
  state: ChannelStateName;
  meta: ChannelStateMeta;
  badge: number;
  waiting_on: string[];
  summary: string;
} {
  const needsCount = input.needs.length;
  const waitingCount = input.waiting.length;
  const waitingSet = new Set<string>();
  for (const item of input.needs) if (item.waiting_on) waitingSet.add(item.waiting_on);
  for (const item of input.waiting) if (item.waiting_on) waitingSet.add(item.waiting_on);
  const waitingOn = [...waitingSet];

  if (needsCount > 0) {
    return {
      state: 'needs_decision',
      meta: CHANNEL_STATE_META.needs_decision,
      badge: needsCount,
      waiting_on: waitingOn,
      summary: `要判断 ${needsCount}件 (待ち: ${waitingOn.join(', ') || 'owner'})`,
    };
  }
  if (input.in_progress_count > 0 || waitingCount > 0) {
    const parts: string[] = [];
    if (input.in_progress_count > 0) parts.push(`作業中 ${input.in_progress_count}件`);
    if (waitingCount > 0) parts.push(`待機 ${waitingCount}件`);
    return {
      state: 'in_progress',
      meta: CHANNEL_STATE_META.in_progress,
      badge: input.in_progress_count + waitingCount,
      waiting_on: waitingOn,
      summary: `${CHANNEL_STATE_META.in_progress.label}: ${parts.join(' / ')}`,
    };
  }
  if (input.unread > 0) {
    return {
      state: 'unread',
      meta: CHANNEL_STATE_META.unread,
      badge: input.unread,
      waiting_on: waitingOn,
      summary: `未読 ${input.unread}件`,
    };
  }
  if (input.recently_done) {
    return {
      state: 'done',
      meta: CHANNEL_STATE_META.done,
      badge: 0,
      waiting_on: waitingOn,
      summary: '完了',
    };
  }
  return {
    state: 'quiet',
    meta: CHANNEL_STATE_META.quiet,
    badge: 0,
    waiting_on: waitingOn,
    summary: '静か',
  };
}

export interface ChannelRowLike {
  id: string;
  name: string;
}

export function computeChannelStates(input: {
  channels: ChannelRowLike[];
  needs: NeedsItem[];
  waiting: WaitingItem[];
  inProgressByChannel: Record<string, number>;
  unreadByChannel: Record<string, number>;
  recentlyDoneByChannel: Record<string, boolean>;
}): ChannelStateView[] {
  const needsByChannel = new Map<string, NeedsItem[]>();
  for (const n of input.needs) {
    const list = needsByChannel.get(n.channel_id) ?? [];
    list.push(n);
    needsByChannel.set(n.channel_id, list);
  }
  const waitingByChannel = new Map<string, WaitingItem[]>();
  for (const w of input.waiting) {
    const list = waitingByChannel.get(w.channel_id) ?? [];
    list.push(w);
    waitingByChannel.set(w.channel_id, list);
  }
  return input.channels.map((c) => {
    const needs = needsByChannel.get(c.id) ?? [];
    const waiting = waitingByChannel.get(c.id) ?? [];
    const computed = computeChannelState({
      needs,
      waiting,
      in_progress_count: input.inProgressByChannel[c.id] ?? 0,
      unread: input.unreadByChannel[c.id] ?? 0,
      recently_done: !!input.recentlyDoneByChannel[c.id],
    });
    return {
      channel_id: c.id,
      name: c.name || c.id,
      state: computed.state,
      label: computed.meta.label,
      color: computed.meta.color,
      css_class: computed.meta.css_class,
      dot: computed.meta.dot,
      badge: computed.badge,
      needs_count: needs.length,
      waiting_count: waiting.length,
      in_progress_count: input.inProgressByChannel[c.id] ?? 0,
      unread: input.unreadByChannel[c.id] ?? 0,
      waiting_on: computed.waiting_on,
      summary: computed.summary,
    };
  });
}
