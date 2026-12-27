import { describe, it, expect } from 'vitest';
import {
  defaultReplyPolicy,
  validateClaimInput,
  validateMessageInput,
  validateWakeLogInput,
} from '../src/validate';
import {
  WAKE_DEBOUNCE_MAX_MS,
  WAKE_DEBOUNCE_MIN_MS,
  clampWakeDebounce,
  computeWakeDecision,
} from '../src/wake';
import { collectOwnerNotificationCandidates, notificationPayloadFor } from '../src/notify';
import { buildVapidAuthorization, b64urlDecode, b64urlEncode, encryptWebPushPayload } from '../src/webpush';
import type { ControlTowerSnapshot } from '../src/db';

const KEY = 'idem-key-0001';

function msg(over: Record<string, unknown>): Record<string, unknown> {
  return { channel_id: 'general', type: 'discuss', body: 'hello', idempotency_key: KEY, ...over };
}

describe('reply_policy', () => {
  it('defaults: notify none, task/approval/ask required, discuss optional', () => {
    expect(defaultReplyPolicy('notify')).toBe('required');
    expect(defaultReplyPolicy('task')).toBe('required');
    expect(defaultReplyPolicy('approval_request')).toBe('required');
    expect(defaultReplyPolicy('ask')).toBe('required');
    expect(defaultReplyPolicy('discuss')).toBe('optional');

    const notify = validateMessageInput(msg({ type: 'notify', assignee_id: 'muse-oppo', pointer: 'p:1', body: 'x' }));
    expect(notify.ok).toBe(true);
    if (notify.ok) expect(notify.value.reply_policy).toBe('required');

    const optional = validateMessageInput(msg({ type: 'notify', assignee_id: 'muse-oppo', pointer: 'p:1', reply_policy: 'optional' }));
    expect(optional.ok).toBe(true);
    if (optional.ok) expect(optional.value.reply_policy).toBe('optional');

    const bad = validateMessageInput(msg({ reply_policy: 'maybe' }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors).toContain('invalid_reply_policy');
  });
});

describe('claim / wake input validation', () => {
  it('validates claim ttl range and token shape', () => {
    const def = validateClaimInput({});
    expect(def.ok).toBe(true);
    if (def.ok) {
      expect(def.value.ttl_seconds).toBe(300);
      expect(def.value.claim_token).toBeNull();
    }
    expect(validateClaimInput({ ttl_seconds: 1 }).ok).toBe(false);
    expect(validateClaimInput({ ttl_seconds: 999999 }).ok).toBe(false);
    expect(validateClaimInput({ claim_token: 'short' }).ok).toBe(false);
    const ok = validateClaimInput({ ttl_seconds: 60, claim_token: 'main-worker-1' });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.ttl_seconds).toBe(60);
  });

  it('validates wake log input', () => {
    expect(validateWakeLogInput({}).ok).toBe(false);
    const ok = validateWakeLogInput({
      reason: 'immediate',
      message_id: 'msg_12345678',
      message_seq: 44,
      signal_key: 'abc',
      reasons: [{ message_id: 'msg_12345678' }],
      details: { immediate: true },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.message_seq).toBe(44);
      expect(ok.value.reasons.length).toBe(1);
    }
    expect(validateWakeLogInput({ reason: 'x', message_seq: -1 }).ok).toBe(false);
  });
});

describe('wake decision (importance / debounce / immediate)', () => {
  it('ack-only low updates never wake; high updates do and are immediate', () => {
    const low = computeWakeDecision({
      paused: false,
      unreadItems: [],
      requiredAckIds: [],
      updateItems: [{ seq: 1, message_id: 'm1', message_seq: 10, reason: 'ack', importance: 'low' }],
      debounceMs: 75000,
    });
    expect(low.should_wake).toBe(false);
    expect(low.ignored_ack_updates).toBe(1);
    expect(low.immediate).toBe(false);

    const high = computeWakeDecision({
      paused: false,
      unreadItems: [],
      requiredAckIds: [],
      updateItems: [{ seq: 2, message_id: 'm1', message_seq: 10, reason: 'ask_answer', importance: 'high' }],
      debounceMs: 75000,
    });
    expect(high.should_wake).toBe(true);
    expect(high.immediate).toBe(true);
    expect(high.reasons[0].message_seq).toBe(10);
    expect(high.max_seq).toBe(10);
  });

  it('owner posts, approval, required ack immediate; other discuss batched', () => {
    const owner = computeWakeDecision({
      paused: false,
      unreadItems: [{ id: 'm1', seq: 5, type: 'discuss', sender_id: 'owner', priority: 0, reply_policy: 'optional' }],
      requiredAckIds: [],
      updateItems: [],
    });
    expect(owner.immediate).toBe(true);
    expect(owner.should_wake).toBe(true);

    const approval = computeWakeDecision({
      paused: false,
      unreadItems: [{ id: 'm2', seq: 6, type: 'approval_request', sender_id: 'muse-mac', priority: 1, reply_policy: 'required' }],
      requiredAckIds: [],
      updateItems: [],
    });
    expect(approval.immediate).toBe(true);

    const requiredAck = computeWakeDecision({
      paused: false,
      unreadItems: [],
      requiredAckIds: ['m3'],
      updateItems: [],
    });
    expect(requiredAck.immediate).toBe(true);
    expect(requiredAck.reasons[0].kind).toBe('required_ack');

    const agentChatter = computeWakeDecision({
      paused: false,
      unreadItems: [{ id: 'm4', seq: 7, type: 'discuss', sender_id: 'muse-mac', priority: 0, reply_policy: 'optional' }],
      requiredAckIds: [],
      updateItems: [],
    });
    expect(agentChatter.should_wake).toBe(true);
    expect(agentChatter.immediate).toBe(false);
    expect(agentChatter.debounce_ms).toBeGreaterThanOrEqual(WAKE_DEBOUNCE_MIN_MS);
    expect(agentChatter.debounce_ms).toBeLessThanOrEqual(WAKE_DEBOUNCE_MAX_MS);
  });

  it('notify is no-wake (none) / batched (optional) / immediate via required ack (required)', () => {
    const base = { id: 'n1', seq: 8, type: 'notify', sender_id: 'muse-mac', priority: 1 };
    const none = computeWakeDecision({
      paused: false,
      unreadItems: [{ ...base, reply_policy: 'none' }],
      requiredAckIds: [],
      updateItems: [],
    });
    expect(none.should_wake).toBe(false);
    expect(none.ignored_notify).toBe(1);

    const opt = computeWakeDecision({
      paused: false,
      unreadItems: [{ ...base, reply_policy: 'optional' }],
      requiredAckIds: [],
      updateItems: [],
    });
    expect(opt.should_wake).toBe(true);
    expect(opt.immediate).toBe(false);

    const req = computeWakeDecision({
      paused: false,
      unreadItems: [{ ...base, reply_policy: 'required' }],
      requiredAckIds: ['n1'],
      updateItems: [],
    });
    expect(req.immediate).toBe(true);
  });

  it('debounce clamps to 60..90s and paused suppresses wake', () => {
    expect(clampWakeDebounce(1000)).toBe(60000);
    expect(clampWakeDebounce(999999)).toBe(90000);
    expect(clampWakeDebounce(undefined)).toBe(75000);
    const paused = computeWakeDecision({
      paused: true,
      unreadItems: [{ id: 'm1', seq: 1, type: 'discuss', sender_id: 'owner', priority: 0 }],
      requiredAckIds: ['m1'],
      updateItems: [],
    });
    expect(paused.should_wake).toBe(false);
    expect(paused.immediate).toBe(false);
  });
});

describe('owner notification candidates', () => {
  it('collects Needs you items and ask-expired separately', () => {
    const snapshot = {
      now: '2026-12-27T00:00:00.000Z',
      counts: { needs: 2, waiting: 0 },
      needs: [
        {
          item_key: 'approval:msg_1',
          kind: 'approval_request',
          waiting_on: 'owner',
          title: 'approve?',
          decision: 'approve or deny',
          detail: 'body',
          options: [],
          deadline: null,
          expired: false,
          link: '#ch=general&msg=msg_1',
          channel_id: 'general',
          message_id: 'msg_1',
          thread_id: null,
          root_id: 'msg_1',
          seq: 1,
          sender_id: 'muse-mac',
          assignee_id: 'owner',
          responsible_agent_id: 'muse-mac',
          created_at: '2026-12-27T00:00:00.000Z',
          age_ms: 0,
          deadline_ms: null,
          read: false,
        },
        {
          item_key: 'ask:msg_2',
          kind: 'ask',
          waiting_on: 'owner',
          title: 'expired ask',
          decision: 'answer',
          detail: 'body2',
          options: [],
          deadline: '2026-12-26T00:00:00.000Z',
          expired: true,
          link: '#ch=general&msg=msg_2',
          channel_id: 'general',
          message_id: 'msg_2',
          thread_id: null,
          root_id: 'msg_2',
          seq: 2,
          sender_id: 'muse-mac',
          assignee_id: 'owner',
          responsible_agent_id: 'muse-mac',
          created_at: '2026-12-26T00:00:00.000Z',
          age_ms: 1000,
          deadline_ms: 1,
          read: false,
        },
      ],
      waiting: [],
      channels: [],
    } as unknown as ControlTowerSnapshot;
    const candidates = collectOwnerNotificationCandidates(snapshot);
    expect(candidates.map((c) => c.item_key)).toEqual(['approval:msg_1', 'ask:msg_2', 'ask_expired:msg_2']);
    const payload = notificationPayloadFor(candidates[0]);
    expect(payload.url).toBe('/app#ch=general&msg=msg_1');
    expect(payload.tag).toBe('approval:msg_1');
  });
});

describe('webpush crypto helpers', () => {
  it('base64url roundtrip', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const enc = b64urlEncode(bytes);
    expect(enc).not.toMatch(/[+/=]/);
    expect(Array.from(b64urlDecode(enc))).toEqual(Array.from(bytes));
  });

  it('encrypts payload with aes128gcm header and signs VAPID JWT', async () => {
    const ua = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    const uaPub = new Uint8Array((await crypto.subtle.exportKey('raw', ua.publicKey)) as ArrayBuffer);
    const p256dh = b64urlEncode(uaPub);
    const auth = b64urlEncode(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]));
    const encrypted = await encryptWebPushPayload(new TextEncoder().encode('{"title":"hi"}'), p256dh, auth);
    expect(encrypted.length).toBeGreaterThan(16 + 4 + 1 + 65 + 16);
    expect(encrypted[20]).toBe(65); // keyid len
    expect(encrypted[21]).toBe(4); // uncompressed point

    const vapid = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])) as CryptoKeyPair;
    const pub = new Uint8Array((await crypto.subtle.exportKey('raw', vapid.publicKey)) as ArrayBuffer);
    const jwk = (await crypto.subtle.exportKey('jwk', vapid.privateKey)) as JsonWebKey;
    const header = await buildVapidAuthorization(
      'https://updates.example.test/push/abc',
      {
        VAPID_PUBLIC_KEY: b64urlEncode(pub),
        VAPID_PRIVATE_KEY: String(jwk.d),
        VAPID_SUBJECT: 'mailto:owner@example.test',
      },
      1700000000,
    );
    expect(header.startsWith('vapid t=')).toBe(true);
    expect(header).toContain(', k=');
  });
});
