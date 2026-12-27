// Owner external notifications (Web Push + optional webhook). Secrets stay in Worker secrets.
import * as db from './db';
import type { Env } from './types';
import type { ControlTowerSnapshot } from './db';
import { sendWebPush, webPushConfigured } from './webpush';

export interface OwnerNotificationCandidate {
  item_key: string;
  kind: 'needs_you' | 'ask_expired';
  channel_id: string | null;
  message_id: string | null;
  title: string;
  body: string;
  link: string;
  deadline: string | null;
}

export interface OwnerNotificationPayload {
  title: string;
  body: string;
  tag: string;
  url: string;
  data: Record<string, unknown>;
}

export function collectOwnerNotificationCandidates(snapshot: ControlTowerSnapshot): OwnerNotificationCandidate[] {
  const out: OwnerNotificationCandidate[] = [];
  for (const item of snapshot.needs) {
    out.push({
      item_key: item.item_key,
      kind: 'needs_you',
      channel_id: item.channel_id || null,
      message_id: item.message_id || null,
      title: `muse-bus Needs you: ${item.title}`,
      body: `${item.waiting_on} 待ち — ${item.decision}${item.detail ? ` — ${item.detail}` : ''}`.slice(0, 400),
      link: item.link,
      deadline: item.deadline,
    });
    if (item.kind === 'ask' && item.expired) {
      out.push({
        item_key: `ask_expired:${item.message_id}`,
        kind: 'ask_expired',
        channel_id: item.channel_id || null,
        message_id: item.message_id || null,
        title: `muse-bus ask期限切れ: ${item.title}`,
        body: `ask の期限が切れています（自動承認/却下はしません）: ${item.detail}`.slice(0, 400),
        link: item.link,
        deadline: item.deadline,
      });
    }
  }
  return out;
}

export function notificationPayloadFor(c: OwnerNotificationCandidate): OwnerNotificationPayload {
  const url = c.link.startsWith('#') ? `/app${c.link}` : '/app';
  return {
    title: c.title,
    body: c.body,
    tag: c.item_key,
    url,
    data: {
      item_key: c.item_key,
      kind: c.kind,
      channel_id: c.channel_id,
      message_id: c.message_id,
      link: c.link,
    },
  };
}

function webhookConfigured(env: Env): boolean {
  return typeof env.OWNER_NOTIFY_WEBHOOK === 'string' && /^https?:\/\//.test(env.OWNER_NOTIFY_WEBHOOK);
}

export function deliveryConfigured(env: Env): boolean {
  return webPushConfigured(env) || webhookConfigured(env);
}

export async function deliverOwnerNotification(
  env: Env,
  payload: OwnerNotificationPayload,
): Promise<{ webhook?: { ok: boolean; status: number; error?: string }; push?: { sent: number; failed: number; skipped?: boolean; gone: number } }> {
  const result: { webhook?: { ok: boolean; status: number; error?: string }; push?: { sent: number; failed: number; skipped?: boolean; gone: number } } = {};

  if (webhookConfigured(env) && env.OWNER_NOTIFY_WEBHOOK) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(env.OWNER_NOTIFY_WEBHOOK, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'muse-bus.owner_notification',
          title: payload.title,
          body: payload.body,
          tag: payload.tag,
          url: payload.url,
          data: payload.data,
          sent_at: new Date().toISOString(),
        }),
        signal: controller.signal,
      });
      result.webhook = { ok: res.ok, status: res.status };
    } catch (err) {
      // Do not log the URL (secret).
      result.webhook = { ok: false, status: 0, error: err instanceof Error ? err.name : 'fetch_failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  if (webPushConfigured(env)) {
    const subs = await db.listActivePushSubscriptions(env.DB);
    if (subs.length === 0) {
      result.push = { sent: 0, failed: 0, gone: 0, skipped: true };
    } else {
      let sent = 0;
      let failed = 0;
      let gone = 0;
      for (const s of subs) {
        const r = await sendWebPush(
          { endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth },
          payload,
          env,
        );
        if (r.ok) sent++;
        else failed++;
        if (r.gone) {
          gone++;
          await db.revokePushSubscription(env.DB, { id: s.id, now: new Date().toISOString() });
        }
      }
      result.push = { sent, failed, gone };
    }
  }
  return result;
}

export async function maybeNotifyOwner(
  env: Env,
  nowMs: number,
  opts: { includeExisting?: boolean } = {},
): Promise<{
  configured: boolean;
  candidates: number;
  sent: number;
  results: Array<{ item_key: string; kind: string; delivery: Record<string, unknown> }>;
}> {
  if (!deliveryConfigured(env)) {
    return { configured: false, candidates: 0, sent: 0, results: [] };
  }
  const snapshot = await db.getControlTowerSnapshot(env.DB, nowMs);
  const candidates = collectOwnerNotificationCandidates(snapshot);
  const notified = opts.includeExisting ? new Set<string>() : await db.listNotifiedOwnerKeys(env.DB);
  const pending = candidates.filter((c) => !notified.has(c.item_key));
  const results: Array<{ item_key: string; kind: string; delivery: Record<string, unknown> }> = [];
  let sent = 0;
  for (const c of pending.slice(0, 20)) {
    const now = new Date(nowMs).toISOString();
    const claimed = await db.claimOwnerNotification(env.DB, {
      itemKey: c.item_key,
      kind: c.kind,
      channel: c.channel_id,
      now,
    });
    if (!claimed) continue;
    const payload = notificationPayloadFor(c);
    const delivery = await deliverOwnerNotification(env, payload);
    const ok =
      (delivery.webhook?.ok ?? false) ||
      (delivery.push ? delivery.push.sent > 0 : false);
    await db.updateOwnerNotificationDelivery(env.DB, c.item_key, delivery as Record<string, unknown>);
    if (ok) sent++;
    results.push({ item_key: c.item_key, kind: c.kind, delivery: delivery as Record<string, unknown> });
  }
  return { configured: true, candidates: candidates.length, sent, results };
}
