// Pure wake decision logic (importance, immediate vs debounced wake, wake reasons).
import type { ReplyPolicy } from './validate';

export const WAKE_DEBOUNCE_MIN_MS = 60_000;
export const WAKE_DEBOUNCE_MAX_MS = 90_000;
export const WAKE_DEBOUNCE_DEFAULT_MS = 75_000;

export type WakeImportance = 'high' | 'normal' | 'low';

export interface WakeUnreadItem {
  id: string;
  seq: number;
  type: string;
  sender_id: string;
  priority: number;
  reply_policy?: ReplyPolicy | null;
}

export interface WakeUpdateItem {
  seq: number;
  message_id: string;
  message_seq?: number | null;
  reason: string;
  importance?: string | null;
}

export interface WakeReason {
  kind: 'required_ack' | 'unread' | 'update';
  message_id: string | null;
  message_seq: number | null;
  reason: string;
  importance: WakeImportance;
}

export interface WakeDecision {
  should_wake: boolean;
  immediate: boolean;
  debounce_ms: number;
  reasons: WakeReason[];
  ignored_ack_updates: number;
  ignored_notify: number;
  max_seq: number | null;
}

export function clampWakeDebounce(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return WAKE_DEBOUNCE_DEFAULT_MS;
  return Math.min(WAKE_DEBOUNCE_MAX_MS, Math.max(WAKE_DEBOUNCE_MIN_MS, Math.round(n)));
}

export function computeWakeDecision(input: {
  paused: boolean;
  unreadItems: WakeUnreadItem[];
  requiredAckIds: string[];
  updateItems: WakeUpdateItem[];
  debounceMs?: number | string;
}): WakeDecision {
  const debounce_ms = clampWakeDebounce(input.debounceMs);
  if (input.paused) {
    return {
      should_wake: false,
      immediate: false,
      debounce_ms,
      reasons: [],
      ignored_ack_updates: 0,
      ignored_notify: 0,
      max_seq: null,
    };
  }

  const reasons: WakeReason[] = [];
  let ignoredAck = 0;
  let ignoredNotify = 0;

  if (input.requiredAckIds.length > 0) {
    const first = input.requiredAckIds[0];
    reasons.push({
      kind: 'required_ack',
      message_id: first,
      message_seq: null,
      reason: `required_ack:${input.requiredAckIds.length}`,
      importance: 'high',
    });
  }

  for (const ev of input.updateItems) {
    const importance: WakeImportance = ev.importance === 'high' ? 'high' : ev.importance === 'low' ? 'low' : 'normal';
    if (importance === 'low') {
      ignoredAck += 1;
      continue;
    }
    reasons.push({
      kind: 'update',
      message_id: ev.message_id,
      message_seq: typeof ev.message_seq === 'number' ? ev.message_seq : null,
      reason: `update:${ev.reason}`,
      importance,
    });
  }

  for (const item of input.unreadItems) {
    if (item.type === 'notify') {
      const policy = item.reply_policy || 'none';
      if (policy === 'none') {
        ignoredNotify += 1;
        continue;
      }
      if (policy === 'optional') {
        reasons.push({
          kind: 'unread',
          message_id: item.id,
          message_seq: item.seq,
          reason: 'unread:notify_batched',
          importance: 'normal',
        });
      }
      // policy === 'required' is covered by required_ack_ids (immediate); if already acked, no wake.
      continue;
    }
    const immediate =
      item.sender_id === 'owner' ||
      item.type === 'approval_request' ||
      item.type === 'ask' ||
      Number(item.priority) >= 2;
    reasons.push({
      kind: 'unread',
      message_id: item.id,
      message_seq: item.seq,
      reason: immediate ? `unread:${item.type}:immediate` : `unread:${item.type}`,
      importance: immediate ? 'high' : 'normal',
    });
  }

  const immediate = reasons.some((r) => r.importance === 'high');
  let maxSeq: number | null = null;
  for (const r of reasons) {
    if (typeof r.message_seq === 'number' && (maxSeq === null || r.message_seq > maxSeq)) maxSeq = r.message_seq;
  }
  return {
    should_wake: reasons.length > 0,
    immediate,
    debounce_ms,
    reasons,
    ignored_ack_updates: ignoredAck,
    ignored_notify: ignoredNotify,
    max_seq: maxSeq,
  };
}
