import {
  authenticate,
  buildOwnerCookie,
  clearOwnerCookie,
  generateAgentToken,
  ownerSessionValue,
  sha256Hex,
  timingSafeEqual,
  type Auth,
} from './auth';
import * as db from './db';
import type { AckRow, ArtifactRow, Env, MessageRow } from './types';
import {
  API_VERSION,
  CAPABILITIES,
  advanceCursor,
  buildFtsQuery,
  canAccessChannel,
  canArchiveChannel,
  canManageMembers,
  canWorkTask,
  computeGraceMs,
  computeSilentDeath,
  defaultReplyPolicy,
  effectiveChannelAccess,
  isArchiveProtectedChannel,
  isChannelArchived,
  isValidIdempotencyKey,
  parseExportFormat,
  updateMaxLagMs,
  validateAckInput,
  validateAskAnswerInput,
  validateAssignInput,
  validateChannelCreateInput,
  validateClaimInput,
  validateDispatchTerminationInput,
  validateMemberInput,
  validateMessageInput,
  validateTaskDependenciesInput,
  validateTaskStatusInput,
  validateWakeLogInput,
  validateWorkerDone,
} from './validate';
import { computeWakeDecision } from './wake';
import * as notify from './notify';
import { manifestJson, serviceWorkerJs } from './pwa';
import { webPushConfigured } from './webpush';
import { renderAppHtml } from './web';
import { buildPeerStatusView } from './peers';
import * as ideas from './ideas';
import * as auto from './autostart';
import { buildChannelExportJson, buildChannelExportMarkdown } from './export';
import {
  ROUTING_AGENT_CHOICES,
  ROUTING_CHOICES,
  ROUTING_LIVE_RULE_VERSION,
  ROUTING_MODEL_DEFAULT,
  ROUTING_RULE_VERSION,
  buildRoutingAgentCapacity,
  buildRoutingPrompt,
  computeEscalationAtMs,
  computeRoutingOutcome,
  decideAgentDiscussRouting,
  decideLiveRouting,
  isRoutingTarget,
  resolveRoutingEnabled,
  summarizeRouting,
  validateRoutingInput,
  type LiveRoutingDecision,
  type RoutingAgentCapacity,
  type RoutingChoice,
} from './routing';
import { callGeminiDecision, callGeminiIdeaAutoOk } from './gemini';
import {
  IDEA_AUTO_OK_CONFIDENCE_MIN,
  IDEA_AUTO_OK_RULE_VERSION,
  buildIdeaAutoOkPrompt,
  decideIdeaAutoOk,
  precheckIdeaAutoOk,
} from './idea_judge';

export { Channel } from './channel';

const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;
const CHANNEL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9_:-]{8,80}$/;
const ARTIFACT_PATH_RE =
  /^\/api\/artifacts\/([a-z0-9][a-z0-9_-]{0,40})\/([A-Za-z0-9][A-Za-z0-9._-]{0,79})\/v(\d{1,6})\/([A-Za-z0-9][A-Za-z0-9._-]{0,119})$/;

const INVALID_JSON = Symbol('invalid_json');

function json(data: Record<string, unknown>, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  return new Response(JSON.stringify(data), { status, headers });
}

function fail(error: string, message: string, status = 400, extra?: Record<string, unknown>): Response {
  return json({ ok: false, error, message, ...(extra ?? {}) }, status);
}

function parseNonNegInt(raw: string | null, fallback: number): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.trunc(n);
}

function clampInt(v: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  const n = Math.trunc(v);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

async function readJson(request: Request): Promise<Record<string, unknown> | typeof INVALID_JSON> {
  try {
    const text = await request.text();
    if (!text.trim()) return {};
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return INVALID_JSON;
    return parsed as Record<string, unknown>;
  } catch {
    return INVALID_JSON;
  }
}

function decisionWriter(env: Env): string {
  return env.DECISION_WRITER || 'muse-mac';
}

function maxTurns(env: Env): number {
  const n = Number.parseInt(env.MAX_AUTONOMOUS_TURNS ?? '10', 10);
  return Number.isFinite(n) && n > 0 ? n : 10;
}

function canWriteDecision(auth: Auth, env: Env): boolean {
  return auth.kind === 'owner' || auth.actor === decisionWriter(env);
}

// Invite channels: non-member agents get 403 channel_forbidden everywhere
// (read / post / ack / task / cursor / artifact / ws). Owner always passes.
async function channelAccessError(
  env: Env,
  auth: Auth,
  channel: { id: string; access?: string | null },
): Promise<Response | null> {
  if (auth.kind === 'owner') return null;
  if (effectiveChannelAccess(channel.id, channel.access) === 'open') return null;
  const member = await db.isChannelMember(env.DB, channel.id, auth.actor);
  if (canAccessChannel({ channelId: channel.id, access: channel.access, isOwner: false, isMember: member })) {
    return null;
  }
  return fail('channel_forbidden', `channel ${channel.id} is invite-only and ${auth.actor} is not a member`, 403);
}

async function messageChannelAccessError(env: Env, auth: Auth, channelId: string): Promise<Response | null> {
  if (auth.kind === 'owner') return null;
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return fail('channel_not_found', `channel ${channelId} not found`, 404);
  return channelAccessError(env, auth, channel);
}

// Archived channels are read-only history: reads and export pass, every
// write (post / ack / task / assign / promote / copied / member change /
// artifact upload / approval decision) is refused with 423, same shape as
// agents_paused. Unarchive first to write again.
function channelArchivedError(channel: { id: string; archived_at?: string | null }): Response | null {
  if (!isChannelArchived(channel)) return null;
  return fail('channel_archived', `channel ${channel.id} is archived (read-only); unarchive it to write`, 423);
}

// Access + archived gate for writes against an existing message's channel.
async function messageWriteGate(env: Env, auth: Auth, channelId: string): Promise<Response | null> {
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return fail('channel_not_found', `channel ${channelId} not found`, 404);
  const denied = await channelAccessError(env, auth, channel);
  if (denied) return denied;
  return channelArchivedError(channel);
}

async function publish(env: Env, channelId: string, payload: Record<string, unknown>): Promise<void> {
  try {
    const stub = env.CHANNEL.get(env.CHANNEL.idFromName(channelId));
    await stub.fetch('https://channel.internal/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    // D1 is the source of truth; live push failure must not fail the request.
    console.error('publish failed', channelId, err instanceof Error ? err.message : String(err));
  }
}

async function withAcks(env: Env, rows: MessageRow[]) {
  const acks = await db.getAcksForMessages(env.DB, rows.map((r) => r.id));
  const map = new Map<string, AckRow[]>();
  for (const a of acks) {
    const list = map.get(a.message_id) ?? [];
    list.push(a);
    map.set(a.message_id, list);
  }
  return rows.map((r) => db.serializeMessage(r, map.get(r.id) ?? []));
}

async function loadSerializedMessage(env: Env, id: string) {
  const row = await db.getMessage(env.DB, id);
  if (!row) return null;
  return db.serializeMessage(row, await db.listAcks(env.DB, id));
}

async function publishMessageUpdate(env: Env, messageId: string): Promise<void> {
  const row = await db.getMessage(env.DB, messageId);
  if (!row) return;
  const message = db.serializeMessage(row, await db.listAcks(env.DB, messageId));
  await publish(env, row.channel_id, { kind: 'message_update', message });
}

function pickIdempotencyKey(request: Request, body: Record<string, unknown>): string | null {
  const raw = body.idempotency_key !== undefined ? body.idempotency_key : request.headers.get('Idempotency-Key');
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

function canManageTaskDispatch(auth: Auth, msg: MessageRow): boolean {
  return auth.kind === 'owner' || (auth.kind === 'agent' && msg.assignee_id === auth.actor);
}

// Paths that are POSTs but do not change owner-visible bus state; skipping the
// version bump keeps high-frequency heartbeats/read markers from forcing UI
// refreshes (UI still refreshes at the 60s safety interval).
const BUS_VERSION_SKIP_PATHS = new Set([
  '/api/heartbeat',
  '/api/events/seen',
  '/api/wake',
  '/api/owner/login',
  '/api/owner/logout',
  '/api/notifications/scan',
  '/api/notifications/test',
  '/api/push/subscribe',
  '/api/push/unsubscribe',
]);

function shouldBumpBusVersion(path: string): boolean {
  return !BUS_VERSION_SKIP_PATHS.has(path);
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    try {
      db.configureControlTowerCache(env.SNAPSHOT_CACHE_MS);
      const method = request.method.toUpperCase();
      const mutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
      // Invalidate before the handler too so bulk cleanup / notify scans read fresh data.
      if (mutating) db.invalidateControlTowerCache();
      const response = await route(request, env);
      if (mutating) {
        db.invalidateControlTowerCache();
        if (response.ok && shouldBumpBusVersion(new URL(request.url).pathname)) {
          try {
            await db.bumpBusVersion(env.DB, db.nowIso());
          } catch (err) {
            console.error('bus version bump failed', err instanceof Error ? err.message : String(err));
          }
        }
      }
      return response;
    } catch (err) {
      console.error('unhandled error', err instanceof Error ? err.stack ?? err.message : String(err));
      const msg = err instanceof Error ? err.message : String(err);
      if (/exceeded D1.*row read limit/i.test(msg)) {
        return fail(
          'd1_row_read_limit',
          'D1 free-tier daily row-read limit exceeded; resets at midnight UTC. Reduce polling or upgrade the Cloudflare plan.',
          503,
        );
      }
      return fail('internal_error', 'internal server error', 500);
    }
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      notify.maybeNotifyOwner(env, Date.now()).catch((err) => {
        console.error('owner notify scan failed', err instanceof Error ? err.message : String(err));
      }),
    );
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const path = url.pathname;

  if (method === 'GET' && path === '/health') {
    return json({ ok: true, service: 'muse-bus', time: db.nowIso() });
  }
  if (method === 'GET' && path === '/') {
    return Response.redirect(`${url.origin}/app`, 302);
  }
  if (method === 'GET' && (path === '/app' || path === '/app/')) {
    return new Response(renderAppHtml(), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
        'x-content-type-options': 'nosniff',
      },
    });
  }
  if (method === 'GET' && path === '/sw.js') {
    return new Response(serviceWorkerJs(), {
      headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  if (method === 'GET' && path === '/manifest.webmanifest') {
    return new Response(manifestJson(), {
      headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  // --- owner session ---
  if (path === '/api/owner/login' && method === 'POST') return ownerLogin(request, env, url);
  if (path === '/api/owner/logout' && method === 'POST') {
    const secure = url.protocol === 'https:';
    return json({ ok: true }, 200, { 'set-cookie': clearOwnerCookie(secure) });
  }
  if (path === '/api/owner/me' && method === 'GET') {
    const auth = await authenticate(request, env);
    if (!auth || auth.kind !== 'owner') return fail('unauthorized', 'owner login required', 401);
    return json({ ok: true, owner: true });
  }

  if (!path.startsWith('/api/')) return fail('not_found', 'not found', 404);

  // WebSocket upgrade (cookie, bearer, or bearer subprotocol)
  if (path === '/api/ws' && method === 'GET') return handleWebSocket(request, env, url);

  const auth = await authenticate(request, env);
  if (!auth) return fail('unauthorized', 'missing or invalid token', 401);

  // --- Phase C1 idea board ---
  if (path === '/api/ideas' && method === 'GET') return ideasListRoute(env, url, auth);
  if (path === '/api/ideas' && method === 'POST') return ideaCreateRoute(request, env, auth);
  const ideaMatch = /^\/api\/ideas\/([A-Za-z0-9_:-]{8,80})(?:\/(claim|complete|auto-claim|auto-ok-judge|fail|auto-fail))?$/.exec(path);
  if (ideaMatch) {
    const ideaId = ideaMatch[1];
    const ideaAction = ideaMatch[2] ?? null;
    if (!ideaAction && method === 'GET') return ideaGetRoute(env, auth, ideaId);
    if (!ideaAction && (method === 'PATCH' || method === 'POST' || method === 'PUT')) return ideaUpdateRoute(request, env, auth, ideaId);
    if (ideaAction === 'claim' && method === 'POST') return ideaClaimRoute(request, env, auth, ideaId);
    if (ideaAction === 'complete' && method === 'POST') return ideaCompleteRoute(request, env, auth, ideaId);
    if (ideaAction === 'auto-claim' && method === 'POST') return ideaAutoClaimRoute(env, auth, ideaId);
    if (ideaAction === 'auto-ok-judge' && method === 'POST') return ideaAutoOkJudgeRoute(request, env, auth, ideaId);
    if ((ideaAction === 'fail' || ideaAction === 'auto-fail') && method === 'POST') return ideaFailRoute(request, env, auth, ideaId);
  }

  // --- channels ---
  if (path === '/api/channels' && method === 'GET') return listChannelsRoute(env, auth);
  if (path === '/api/channels' && method === 'POST') return createChannelRoute(request, env, auth);
  const memberMatch = /^\/api\/channels\/([a-z0-9][a-z0-9_-]{0,40})\/members(?:\/([a-z0-9][a-z0-9_-]{1,39}))?$/.exec(path);
  if (memberMatch) {
    const channelId = memberMatch[1];
    const memberId = memberMatch[2] ?? null;
    if (!memberId && method === 'GET') return listMembersRoute(env, auth, channelId);
    if (!memberId && method === 'POST') return addMemberRoute(request, env, auth, channelId);
    if (memberId && method === 'DELETE') return removeMemberRoute(env, auth, channelId, memberId);
  }

  const channelActionMatch = /^\/api\/channels\/([a-z0-9][a-z0-9_-]{0,40})\/(archive|unarchive|export)$/.exec(path);
  if (channelActionMatch) {
    const channelId = channelActionMatch[1];
    const action = channelActionMatch[2];
    if (action === 'archive' && method === 'POST') return archiveChannelRoute(env, auth, channelId, true);
    if (action === 'unarchive' && method === 'POST') return archiveChannelRoute(env, auth, channelId, false);
    if (action === 'export' && method === 'GET') return exportChannelRoute(env, url, auth, channelId);
  }
  // --- agents / setup (owner only) ---
  if (path === '/api/setup' && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return setupRoute(request, env);
  }
  if (path === '/api/agents' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return agentsListRoute(env);
  }
  if (path === '/api/agents' && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return createAgentRoute(request, env);
  }
  const agentAction = /^\/api\/agents\/([a-z0-9][a-z0-9_-]{1,39})\/(rotate|revoke)$/.exec(path);
  if (agentAction && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    const agentId = agentAction[1];
    const action = agentAction[2];
    const agent = await db.getAgent(env.DB, agentId);
    if (!agent) return fail('agent_not_found', `agent ${agentId} not found`, 404);
    if (agent.role === 'owner') return fail('cannot_modify_owner', 'owner cannot be rotated/revoked here', 400);
    const now = db.nowIso();
    if (action === 'rotate') {
      const token = generateAgentToken();
      await db.updateAgentTokenHash(env.DB, agentId, await sha256Hex(token));
      await db.audit(env.DB, 'owner', 'agent.rotate', { id: agentId }, now);
      return json({ ok: true, id: agentId, token, note: 'old token is now invalid' });
    }
    await db.revokeAgent(env.DB, agentId, now);
    await db.audit(env.DB, 'owner', 'agent.revoke', { id: agentId }, now);
    return json({ ok: true, id: agentId, revoked_at: now });
  }

  // --- control / status / audit (owner) ---
  if (path === '/api/control' && method === 'GET') {
    return json({ ok: true, paused: await db.isPaused(env.DB) });
  }
  if (path === '/api/control/pause' && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return pauseRoute(request, env);
  }
  if (path === '/api/control/routing' && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return routingControlRoute(request, env);
  }
  if (path === '/api/control/routing' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return routingControlGetRoute(env);
  }
  if (path === '/api/status/version' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return json({ ok: true, version: await db.getBusVersion(env.DB), server_time: db.nowIso() });
  }
  if (path === '/api/status' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return ownerStatusRoute(env);
  }
  if (path === '/api/audit' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    const limit = clampInt(parseNonNegInt(url.searchParams.get('limit'), 100), 1, 500, 100);
    const rows = await env.DB.prepare('SELECT * FROM audit_log ORDER BY seq DESC LIMIT ?').bind(limit).all();
    return json({ ok: true, entries: serializeAuditRows(rows.results) });
  }
  if (path === '/api/audit/me' && method === 'GET') {
    const limit = clampInt(parseNonNegInt(url.searchParams.get('limit'), 100), 1, 500, 100);
    const actor = auth.kind === 'agent' ? auth.actor : 'owner';
    const rows = await env.DB
      .prepare('SELECT * FROM audit_log WHERE actor = ? ORDER BY seq DESC LIMIT ?')
      .bind(actor, limit)
      .all();
    return json({ ok: true, actor, entries: serializeAuditRows(rows.results) });
  }
  if (path === '/api/working' && method === 'GET') {
    const inv = await db.getWorkingInventory(env.DB, Date.now());
    if (auth.kind === 'owner') return json({ ok: true, items: inv });
    return json({ ok: true, items: inv.filter((i) => i.assignee_id === auth.actor) });
  }
  if (path === '/api/metrics' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return metricsRoute(env);
  }
  if (path === '/api/capacity' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return capacityRoute(env);
  }
  if (path === '/api/push/public-key' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return json({
      ok: true,
      configured: webPushConfigured(env),
      public_key: env.VAPID_PUBLIC_KEY || null,
      subject: env.VAPID_SUBJECT || null,
    });
  }
  if (path === '/api/push/subscribe' && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return pushSubscribeRoute(request, env);
  }
  if (path === '/api/push/unsubscribe' && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return pushUnsubscribeRoute(request, env);
  }
  if (path === '/api/notifications/status' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    const subs = await db.listActivePushSubscriptions(env.DB);
    const recent = await db.listRecentOwnerNotifications(env.DB, 20);
    return json({
      ok: true,
      configured: notify.deliveryConfigured(env),
      vapid_configured: webPushConfigured(env),
      webhook_configured: !!(env.OWNER_NOTIFY_WEBHOOK && /^https?:\/\//.test(env.OWNER_NOTIFY_WEBHOOK)),
      active_subscriptions: subs.length,
      recent: recent.map((r) => ({
        item_key: r.item_key,
        kind: r.kind,
        channel: r.channel,
        notified_at: r.notified_at,
        delivery: safeJsonParse(r.delivery),
      })),
    });
  }
  if (path === '/api/notifications/scan' && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    const res = await notify.maybeNotifyOwner(env, Date.now(), { force: true });
    return json({ ok: true, ...res });
  }
  if (path === '/api/notifications/test' && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    const payload = {
      title: 'muse-bus test通知',
      body: '外部通知の経路テスト',
      tag: 'muse-bus-test',
      url: '/app',
      data: { kind: 'test' },
    };
    const delivery = await notify.deliverOwnerNotification(env, payload);
    return json({ ok: true, configured: notify.deliveryConfigured(env), delivery });
  }

  // --- messages ---
  const myAcksMatch = /^\/api\/my-messages\/([A-Za-z0-9_:-]{8,80})\/acks$/.exec(path);
  if (myAcksMatch && method === 'GET') return myMessageAcksRoute(env, auth, myAcksMatch[1]);
  if (path === '/api/messages' && method === 'GET') return listMessagesRoute(env, url, auth);
  if (path === '/api/messages' && method === 'POST') return createMessageRoute(request, env, auth);
  if ((path === '/api/messages/by-ref' || path === '/api/resolve-ref') && method === 'GET') {
    return resolveRefRoute(env, url, auth);
  }
  if (path === '/api/pins' && method === 'GET') {
    const channel = url.searchParams.get('channel');
    if (channel && !CHANNEL_ID_RE.test(channel)) return fail('invalid_channel_id', 'bad channel id', 400);
    if (channel) {
      const ch = await db.getChannel(env.DB, channel);
      if (!ch) return fail('channel_not_found', `channel ${channel} not found`, 404);
      if (!(await db.canAccessChannel(env.DB, ch, { isOwner: auth.kind === 'owner', agentId: auth.kind === 'agent' ? auth.actor : null }))) {
        return fail('channel_forbidden', 'not a member of this private channel', 403);
      }
    }
    const rows = await db.listMessages(env.DB, { channelId: channel || undefined, pinnedOnly: true, limit: 200 });
    return json({ ok: true, messages: await withAcks(env, rows) });
  }
  if (path === '/api/inbox' && method === 'POST') return inboxRoute(request, env, auth);
  if (path === '/api/wake' && method === 'POST') return wakeRoute(request, env, auth);
  if (path === '/api/wake-log' && method === 'GET') return wakeLogRoute(env, url, auth);

  const claimMatch = /^\/api\/messages\/([A-Za-z0-9_:-]{8,80})\/claim$/.exec(path);
  if (claimMatch) {
    if (method === 'POST') return claimRoute(request, env, auth, claimMatch[1]);
    if (method === 'GET') return claimStatusRoute(env, auth, claimMatch[1]);
    if (method === 'DELETE') return claimReleaseRoute(request, env, auth, claimMatch[1]);
  }
  const claimReleaseMatch = /^\/api\/messages\/([A-Za-z0-9_:-]{8,80})\/claim\/release$/.exec(path);
  if (claimReleaseMatch && method === 'POST') return claimReleaseRoute(request, env, auth, claimReleaseMatch[1]);
  const assignMatch = /^\/api\/messages\/([A-Za-z0-9_:-]{8,80})\/assign$/.exec(path);
  if (assignMatch && method === 'POST') return assignRoute(request, env, auth, assignMatch[1]);
  const supersedeMatch = /^\/api\/messages\/([A-Za-z0-9_:-]{8,80})\/supersede$/.exec(path);
  if (supersedeMatch && method === 'POST') return supersedeRoute(request, env, auth, supersedeMatch[1]);
  const pinMatch = /^\/api\/messages\/([A-Za-z0-9_:-]{8,80})\/pin$/.exec(path);
  if (pinMatch) {
    if (method === 'POST') return pinRoute(request, env, auth, pinMatch[1], true);
    if (method === 'DELETE') return pinRoute(request, env, auth, pinMatch[1], false);
  }

  const msgMatch = /^\/api\/messages\/([A-Za-z0-9_:-]{8,80})(?:\/(ack|task|assign|copied|promote|routing|routing-context|gate|dependencies))?$/.exec(path);
  if (msgMatch) {
    const messageId = msgMatch[1];
    const action = msgMatch[2] ?? null;
    if (!action && method === 'GET') {
      const row = await db.getMessage(env.DB, messageId);
      if (!row || row.deleted_at) return fail('message_not_found', 'message not found', 404);
      const denied = await messageChannelAccessError(env, auth, row.channel_id);
      if (denied) return denied;
      return json({ ok: true, message: db.serializeMessage(row, await db.listAcks(env.DB, messageId)) });
    }
    if (action === 'ack' && method === 'POST') return ackRoute(request, env, auth, messageId);
    if (action === 'task' && method === 'POST') return taskRoute(request, env, auth, messageId);
    if (action === 'assign' && method === 'POST') return assignRoute(request, env, auth, messageId);
    if (action === 'copied' && method === 'POST') return copiedRoute(request, env, auth, messageId);
    if (action === 'promote' && method === 'POST') return promoteRoute(request, env, auth, messageId);
    if (action === 'routing' && method === 'POST') return routingRecordRoute(request, env, auth, messageId);
    if (action === 'routing' && method === 'GET') return routingGetRoute(env, auth, messageId);
    if (action === 'routing-context' && method === 'GET') return routingContextRoute(env, auth, messageId);
    if (action === 'gate' && method === 'POST') {
      if (auth.kind !== 'owner') return fail('owner_only', 'gate operations require owner auth', 403);
      return gateOpenRoute(request, env, auth, messageId);
    }
    if (action === 'dependencies' && method === 'POST') return taskDependenciesRoute(request, env, auth, messageId);
    if (!action && (method === 'PATCH' || method === 'PUT')) return taskDependenciesRoute(request, env, auth, messageId);
    if (!action && method === 'DELETE') return deleteRoute(env, auth, messageId);
  }

  // --- cursors ---
  if (path === '/api/cursors' && method === 'GET') {
    if (auth.kind !== 'agent') return fail('agent_only', 'cursors are per agent token', 403);
    return json({ ok: true, cursors: await db.getCursors(env.DB, auth.actor) });
  }
  if (path === '/api/cursors' && method === 'POST') return cursorRoute(request, env, auth);

  // --- signal / heartbeat / events ---
  if (path === '/api/signal' && method === 'GET') return signalRoute(env, auth);
  if (path === '/api/poll' && method === 'GET') return pollRoute(env, auth);
  if (path === '/api/peers' && method === 'GET') return peersRoute(env, auth);
  if (path === '/api/routing' && method === 'GET') return routingListRoute(env, url, auth);
  if (path === '/api/heartbeat' && method === 'POST') return heartbeatRoute(request, env, auth);
  if (path === '/api/events' && method === 'GET') return eventsRoute(env, url, auth);
  if (path === '/api/events/seen' && method === 'POST') return eventsSeenRoute(request, env, auth);

  // --- control tower (Needs you / channel states, owner only) ---
  if (path === '/api/needs-you' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return needsYouRoute(env);
  }
  if (path === '/api/needs/resolve' && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return needsResolveRoute(request, env);
  }
  if (path === '/api/needs/cleanup' && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return needsCleanupRoute(request, env);
  }
  if (path === '/api/channel-states' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return channelStatesRoute(env);
  }
  const channelReadMatch = /^\/api\/channels\/([a-z0-9][a-z0-9_-]{0,40})\/read$/.exec(path);
  if (channelReadMatch && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return channelReadRoute(request, env, channelReadMatch[1]);
  }

  // --- ask answer / dispatch fencing / owner resolve ---
  const askAnswerMatch =
    /^\/api\/messages\/([A-Za-z0-9_:-]{8,80})\/ask\/answer$/.exec(path) ??
    /^\/api\/asks\/([A-Za-z0-9_:-]{8,80})\/answer$/.exec(path);
  if (askAnswerMatch && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'ask answers require owner auth', 403);
    return askAnswerRoute(request, env, askAnswerMatch[1]);
  }
  const dispatchTerminateMatch = /^\/api\/messages\/([A-Za-z0-9_:-]{8,80})\/dispatch\/terminate$/.exec(path);
  if (dispatchTerminateMatch && method === 'POST') {
    return dispatchTerminateRoute(request, env, auth, dispatchTerminateMatch[1]);
  }
  const dispatchRotateMatch = /^\/api\/messages\/([A-Za-z0-9_:-]{8,80})\/dispatch$/.exec(path);
  if (dispatchRotateMatch && method === 'POST') {
    return dispatchRotateRoute(request, env, auth, dispatchRotateMatch[1]);
  }
  const msgResolveMatch = /^\/api\/messages\/([A-Za-z0-9_:-]{8,80})\/resolve$/.exec(path);
  if (msgResolveMatch && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return messageResolveRoute(request, env, msgResolveMatch[1]);
  }

  // --- approvals (owner) ---
  if (path === '/api/approvals' && method === 'GET') {
    if (auth.kind !== 'owner') return fail('owner_only', 'owner auth required', 403);
    return approvalsListRoute(env, url);
  }
  const approvalDecision = /^\/api\/approvals\/([A-Za-z0-9_:-]{8,80})\/decision$/.exec(path);
  if (approvalDecision && method === 'POST') {
    if (auth.kind !== 'owner') return fail('owner_only', 'approval decisions require owner auth (passkey/token)', 403);
    return approvalDecisionRoute(request, env, approvalDecision[1]);
  }

  // --- artifacts ---
  const artifactMatch = ARTIFACT_PATH_RE.exec(path);
  if (artifactMatch && (method === 'PUT' || method === 'GET')) {
    const [, channelId, name, versionStr, filename] = artifactMatch;
    const version = Number.parseInt(versionStr, 10);
    if (method === 'PUT') return artifactUploadRoute(request, env, auth, channelId, name, version, filename);
    return artifactDownloadRoute(env, auth, channelId, name, version, filename);
  }

  // --- search ---
  if (path === '/api/search' && method === 'GET') return searchRoute(env, url, auth);

  return fail('not_found', 'route not found', 404);
}

// ---------------------------------------------------------------------------
// owner session
// ---------------------------------------------------------------------------

async function ownerLogin(request: Request, env: Env, url: URL): Promise<Response> {
  if (!env.OWNER_TOKEN) return fail('owner_token_not_configured', 'OWNER_TOKEN secret is not set', 503);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const token = typeof body.token === 'string' ? body.token : '';
  if (!token || !(await timingSafeEqual(token, env.OWNER_TOKEN))) {
    return fail('invalid_owner_token', 'invalid owner token', 401);
  }
  const session = await ownerSessionValue(env.OWNER_TOKEN);
  const secure = url.protocol === 'https:';
  return json({ ok: true }, 200, { 'set-cookie': buildOwnerCookie(session, secure) });
}

// ---------------------------------------------------------------------------
// setup / agents / channels
// ---------------------------------------------------------------------------

async function listChannelsRoute(env: Env, auth: Auth): Promise<Response> {
  const channels = await db.listChannels(env.DB);
  const members = await db.listAllChannelMembers(env.DB);
  const byChannel = new Map<string, string[]>();
  for (const m of members) {
    const list = byChannel.get(m.channel_id) ?? [];
    list.push(m.agent_id);
    byChannel.set(m.channel_id, list);
  }
  const visible = channels.filter((c) =>
    canAccessChannel({
      channelId: c.id,
      access: c.access,
      isOwner: auth.kind === 'owner',
      isMember: auth.kind === 'agent' && (byChannel.get(c.id) ?? []).includes(auth.actor),
    }),
  );
  return json({
    ok: true,
    channels: visible.map((c) => db.serializeChannel(c, byChannel.get(c.id) ?? [])),
  });
}

async function createChannelRoute(request: Request, env: Env, auth: Auth): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const validated = validateChannelCreateInput(body);
  if (!validated.ok) return fail('validation_failed', 'invalid channel', 400, { errors: validated.errors });
  const input = validated.value;
  const existing = await db.getChannel(env.DB, input.id);
  if (existing) return fail('channel_exists', `channel ${input.id} already exists`, 409);
  for (const memberId of input.members) {
    const agent = await db.getAgent(env.DB, memberId);
    if (!agent || agent.role !== 'muse' || agent.revoked_at) {
      return fail('member_not_found', `member ${memberId} is not an active agent`, 400);
    }
  }
  const now = db.nowIso();
  await db.createChannel(env.DB, {
    id: input.id,
    name: input.name,
    topic: input.topic,
    access: input.access,
    createdBy: auth.actor,
    now,
  });
  const members = [...input.members];
  if (input.access === 'invite') {
    // The creator is always a member of their invite channel.
    if (auth.kind === 'agent' && !members.includes(auth.actor)) members.push(auth.actor);
    for (const memberId of members) {
      await db.addChannelMember(env.DB, { channelId: input.id, agentId: memberId, addedBy: auth.actor, now });
    }
  }
  await db.audit(env.DB, auth.actor, 'channel.create', { id: input.id, name: input.name, access: input.access, members }, now);
  const row = await db.getChannel(env.DB, input.id);
  if (row) await db.bumpChannelAudience(env.DB, row, auth.actor, now);
  return json(
    { ok: true, channel: row ? db.serializeChannel(row, members.sort()) : { id: input.id, access: input.access, members } },
    201,
  );
}

// Archive / unarchive: owner only. general / decisions
// can never be archived (400). Repeating the same transition is an
// idempotent no-op (200, changed: false, original archived_at/by kept).
async function archiveChannelRoute(env: Env, auth: Auth, channelId: string, archive: boolean): Promise<Response> {
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return fail('channel_not_found', `channel ${channelId} not found`, 404);
  if (archive && isArchiveProtectedChannel(channelId)) {
    return fail('channel_archive_protected', `channel ${channelId} cannot be archived`, 400);
  }
  if (
    !canArchiveChannel({
      channelId,
      isOwner: auth.kind === 'owner',
      actor: auth.actor,
      createdBy: channel.created_by,
    }) &&
    // Unarchiving a protected room that somehow got archived must stay
    // possible for the owner; canArchiveChannel refuses protected ids.
    !(auth.kind === 'owner' && !archive)
  ) {
    return fail('archive_forbidden', 'only the owner can archive/unarchive', 403);
  }
  const now = db.nowIso();
  const changed = await db.setChannelArchived(env.DB, {
    channelId,
    archivedAt: archive ? now : null,
    archivedBy: archive ? auth.actor : null,
  });
  if (changed) {
    await db.audit(env.DB, auth.actor, archive ? 'channel.archive' : 'channel.unarchive', { id: channelId }, now);
    await db.bumpChannelAudience(env.DB, channel, auth.actor, now);
  }
  const row = await db.getChannel(env.DB, channelId);
  const members = (await db.listChannelMembers(env.DB, channelId)).map((m) => m.agent_id);
  const serialized = row ? db.serializeChannel(row, members) : null;
  if (changed) {
    await publish(env, channelId, {
      kind: 'channel_archive',
      channel_id: channelId,
      archived: archive,
      channel: serialized,
    });
  }
  return json({ ok: true, channel: serialized, archived: archive, changed });
}

// Full-channel export (md default, or json). Same visibility as reading:
// owner always, open channels any agent, invite channels members only
// (non-members get 403 channel_forbidden). Works archived or not.
// Attachments are metadata only.
async function exportChannelRoute(env: Env, url: URL, auth: Auth, channelId: string): Promise<Response> {
  const format = parseExportFormat(url.searchParams.get('format'));
  if (!format) return fail('invalid_export_format', 'format must be md|json', 400);
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return fail('channel_not_found', `channel ${channelId} not found`, 404);
  const denied = await channelAccessError(env, auth, channel);
  if (denied) return denied;

  const messages: Awaited<ReturnType<typeof withAcks>> = [];
  let afterSeq = 0;
  for (;;) {
    const rows = await db.listChannelMessagesForExport(env.DB, channelId, afterSeq, 500);
    if (rows.length === 0) break;
    messages.push(...(await withAcks(env, rows)));
    afterSeq = rows[rows.length - 1].seq;
    if (rows.length < 500) break;
  }
  const members = (await db.listChannelMembers(env.DB, channelId)).map((m) => m.agent_id);
  const serialized = db.serializeChannel(channel, members);
  const exportedAt = db.nowIso();
  const filename = `muse-bus-${channelId}-export.${format}`;
  if (format === 'json') {
    return json(buildChannelExportJson(serialized, messages, exportedAt), 200, {
      'content-disposition': `attachment; filename="${filename}"`,
    });
  }
  return new Response(buildChannelExportMarkdown(serialized, messages, exportedAt), {
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'cache-control': 'no-store',
      'content-disposition': `attachment; filename="${filename}"`,
    },
  });
}

async function memberManageGate(env: Env, auth: Auth, channelId: string) {
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return { error: fail('channel_not_found', `channel ${channelId} not found`, 404) };
  if (effectiveChannelAccess(channel.id, channel.access) !== 'invite') {
    return { error: fail('channel_open', `channel ${channelId} is open to everyone; membership is not managed`, 400) };
  }
  if (
    !canManageMembers({
      channelId: channel.id,
      access: channel.access,
      isOwner: auth.kind === 'owner',
      actor: auth.actor,
      createdBy: channel.created_by,
    })
  ) {
    return { error: fail('member_manage_forbidden', 'only the owner or the channel creator manages members', 403) };
  }
  const archived = channelArchivedError(channel);
  if (archived) return { error: archived };
  return { channel };
}

async function listMembersRoute(env: Env, auth: Auth, channelId: string): Promise<Response> {
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return fail('channel_not_found', `channel ${channelId} not found`, 404);
  const denied = await channelAccessError(env, auth, channel);
  if (denied) return denied;
  const members = await db.listChannelMembers(env.DB, channelId);
  return json({
    ok: true,
    channel_id: channelId,
    access: effectiveChannelAccess(channel.id, channel.access),
    created_by: channel.created_by,
    members: members.map((m) => ({ agent_id: m.agent_id, added_by: m.added_by, created_at: m.created_at })),
  });
}

async function addMemberRoute(request: Request, env: Env, auth: Auth, channelId: string): Promise<Response> {
  const gate = await memberManageGate(env, auth, channelId);
  if (gate.error) return gate.error;
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const validated = validateMemberInput(body);
  if (!validated.ok) return fail('validation_failed', 'invalid member', 400, { errors: validated.errors });
  const agent = await db.getAgent(env.DB, validated.value.agent_id);
  if (!agent || agent.role !== 'muse' || agent.revoked_at) {
    return fail('member_not_found', `member ${validated.value.agent_id} is not an active agent`, 400);
  }
  const now = db.nowIso();
  const added = await db.addChannelMember(env.DB, {
    channelId,
    agentId: validated.value.agent_id,
    addedBy: auth.actor,
    now,
  });
  if (added) {
    await db.audit(env.DB, auth.actor, 'channel.member_add', { channel_id: channelId, agent_id: validated.value.agent_id }, now);
    if (validated.value.agent_id !== auth.actor) await db.bumpAgentVersions(env.DB, [validated.value.agent_id], now);
  }
  const members = await db.listChannelMembers(env.DB, channelId);
  return json(
    { ok: true, channel_id: channelId, added, members: members.map((m) => m.agent_id) },
    added ? 201 : 200,
  );
}

async function removeMemberRoute(env: Env, auth: Auth, channelId: string, memberId: string): Promise<Response> {
  const gate = await memberManageGate(env, auth, channelId);
  if (gate.error) return gate.error;
  const channel = gate.channel!;
  if (channel.created_by === memberId && auth.kind !== 'owner') {
    return fail('cannot_remove_creator', 'the channel creator cannot be removed by a non-owner', 400);
  }
  const removed = await db.removeChannelMember(env.DB, channelId, memberId);
  if (removed) {
    const now = db.nowIso();
    await db.audit(env.DB, auth.actor, 'channel.member_remove', { channel_id: channelId, agent_id: memberId }, now);
    if (memberId !== auth.actor) await db.bumpAgentVersions(env.DB, [memberId], now);
  }
  const members = await db.listChannelMembers(env.DB, channelId);
  return json({ ok: true, channel_id: channelId, removed, members: members.map((m) => m.agent_id) });
}

async function setupRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const rawNames = Array.isArray(body.agents) && body.agents.length > 0 ? body.agents : ['muse-mac', 'muse-oppo', 'muse-x'];
  if (rawNames.length > 20) return fail('too_many_agents', 'max 20 agents per setup call', 400);

  const now = db.nowIso();

  const channelsOut: Array<{ id: string; created: boolean }> = [];
  for (const [id, topic] of [
    ['general', 'Main bus'],
    ['decisions', 'Decisions written to muse-brain'],
  ] as const) {
    const existing = await db.getChannel(env.DB, id);
    if (!existing) {
      await db.createChannel(env.DB, { id, name: id, topic, now });
      channelsOut.push({ id, created: true });
    } else {
      channelsOut.push({ id, created: false });
    }
  }

  const agentsOut: Array<Record<string, unknown>> = [];
  for (const rawName of rawNames) {
    const name = String(rawName);
    if (!AGENT_ID_RE.test(name) || name === 'owner') {
      agentsOut.push({ name, error: 'invalid_name' });
      continue;
    }
    const existing = await db.getAgent(env.DB, name);
    if (existing) {
      agentsOut.push({ id: existing.id, name: existing.name, created: false, revoked_at: existing.revoked_at });
      continue;
    }
    const token = generateAgentToken();
    await db.createAgent(env.DB, { id: name, name, role: 'muse', tokenHash: await sha256Hex(token), createdAt: now });
    await db.audit(env.DB, 'owner', 'agent.create', { id: name, via: 'setup' }, now);
    agentsOut.push({ id: name, name, created: true, token });
  }

  return json({
    ok: true,
    channels: channelsOut,
    agents: agentsOut,
    note: 'tokens are shown once; store them in Vault. Rotate with POST /api/agents/:id/rotate.',
  });
}

async function agentsListRoute(env: Env): Promise<Response> {
  const agents = await db.listAgents(env.DB);
  const statuses = await db.listAgentStatuses(env.DB);
  const statusMap = new Map(statuses.map((s) => [s.agent_id, s]));
  return json({
    ok: true,
    agents: agents.map((a) => ({
      id: a.id,
      name: a.name,
      role: a.role,
      created_at: a.created_at,
      revoked_at: a.revoked_at,
      status: statusMap.get(a.id) ?? null,
    })),
  });
}

async function createAgentRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!AGENT_ID_RE.test(name) || name === 'owner') {
    return fail('invalid_agent_name', 'name must match [a-z0-9][a-z0-9_-]{1,39} and not be owner', 400);
  }
  const existing = await db.getAgent(env.DB, name);
  if (existing) return fail('agent_exists', `agent ${name} already exists`, 409);
  const token = generateAgentToken();
  const now = db.nowIso();
  await db.createAgent(env.DB, { id: name, name, role: 'muse', tokenHash: await sha256Hex(token), createdAt: now });
  await db.audit(env.DB, 'owner', 'agent.create', { id: name }, now);
  return json({ ok: true, agent: { id: name, name, role: 'muse', created_at: now }, token }, 201);
}

// ---------------------------------------------------------------------------
// control / status
// ---------------------------------------------------------------------------

// Phase D: owner kill switch for live routing. Setting persists in D1 so it
// takes effect immediately on the next signal/message without a redeploy;
// env ROUTING_ENABLED=0/off also disables routing completely.
async function routingControlRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  if (typeof body.enabled !== 'boolean') return fail('invalid_enabled', 'enabled must be boolean', 400);
  const enabled = body.enabled;
  const now = db.nowIso();
  await db.setSetting(env.DB, 'routing_enabled', enabled ? '1' : '0', now);
  await db.audit(env.DB, 'owner', enabled ? 'control.routing_enable' : 'control.routing_disable', {}, now);
  await db.bumpAllAgentVersions(env.DB, 'owner', now);
  return json({ ok: true, routing_enabled: enabled });
}

async function routingControlGetRoute(env: Env): Promise<Response> {
  const setting = await db.getSetting(env.DB, 'routing_enabled');
  return json({
    ok: true,
    routing_enabled: resolveRoutingEnabled(env, setting),
    routing_enabled_setting: setting,
  });
}

async function pauseRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  if (typeof body.paused !== 'boolean') return fail('invalid_paused', 'paused must be boolean', 400);
  const paused = body.paused;
  const now = db.nowIso();
  await db.setSetting(env.DB, 'agents_paused', paused ? '1' : '0', now);
  await db.audit(env.DB, 'owner', paused ? 'control.pause' : 'control.resume', {}, now);
  await db.bumpAllAgentVersions(env.DB, 'owner', now);
  const channels = await db.listChannels(env.DB);
  for (const c of channels) await publish(env, c.id, { kind: 'control', paused });
  return json({ ok: true, paused });
}


// ---------------------------------------------------------------------------
// Phase C1: idea board (manual claim)
// ---------------------------------------------------------------------------

function ideaOwnerOnlyFieldsPresent(raw: Record<string, unknown>, includeAssignee: boolean): boolean {
  if (Object.prototype.hasOwnProperty.call(raw, 'auto_ok')) return true;
  if (Object.prototype.hasOwnProperty.call(raw, 'priority')) return true;
  if (includeAssignee && Object.prototype.hasOwnProperty.call(raw, 'assignee_id')) return true;
  return false;
}

async function ideasListRoute(env: Env, url: URL, _auth: Auth): Promise<Response> {
  const now = db.nowIso();
  const state = url.searchParams.get('state');
  if (state && !(ideas.IDEA_STATES as readonly string[]).includes(state)) {
    return fail('invalid_state', 'state must be idea|ready|claimed|done|dropped', 400);
  }
  const limit = clampInt(parseNonNegInt(url.searchParams.get('limit'), 100), 1, 200, 100);
  const rows = await ideas.listIdeas(env.DB, { state, limit, nowIso: now });
  const counts: Record<string, number> = { idea: 0, ready: 0, claimed: 0, done: 0, dropped: 0 };
  for (const r of rows) counts[r.state] = (counts[r.state] ?? 0) + 1;
  return json({ ok: true, now, ideas: rows.map(ideas.serializeIdea), counts });
}

async function ideaGetRoute(env: Env, _auth: Auth, ideaId: string): Promise<Response> {
  const now = db.nowIso();
  await ideas.revertExpiredIdeas(env.DB, now);
  const row = await ideas.getIdea(env.DB, ideaId);
  if (!row) return fail('idea_not_found', 'idea not found', 404);
  return json({ ok: true, idea: ideas.serializeIdea(row) });
}

async function ideaCreateRoute(request: Request, env: Env, auth: Auth): Promise<Response> {
  if (auth.kind === 'agent' && (await db.isPaused(env.DB))) {
    return fail('agents_paused', 'owner stop switch is ON: agent idea writes are blocked', 423);
  }
  const raw = await readJson(request);
  if (raw === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const body: Record<string, unknown> = { ...raw };
  if (!body.idempotency_key) {
    const hk = request.headers.get('Idempotency-Key');
    if (hk) body.idempotency_key = hk;
  }
  const validated = ideas.validateIdeaCreate(body);
  if (!validated.ok) return fail('validation_failed', 'idea validation failed', 400, { errors: validated.errors });
  const input = validated.value;
  if (auth.kind === 'agent') {
    if (ideaOwnerOnlyFieldsPresent(raw, true)) {
      return fail('owner_only', 'auto_ok / priority / assignee_id are owner-only on idea creation', 403);
    }
    if (raw.state !== undefined && raw.state !== null && raw.state !== '' && raw.state !== 'idea') {
      return fail('owner_only', 'only owner can create an idea in state other than idea', 403);
    }
  }
  const key = ideas.validateIdempotencyKey(body.idempotency_key);
  if (key === '') return fail('validation_failed', 'invalid idempotency_key', 400, { errors: ['invalid_idempotency_key'] });
  if (key) {
    const existing = await ideas.getIdeaByCreatorKey(env.DB, auth.actor, key);
    if (existing) return json({ ok: true, idea: ideas.serializeIdea(existing), deduplicated: true });
  }
  if (input.assignee_id) {
    const assignee = await db.getAgent(env.DB, input.assignee_id);
    if (!assignee || assignee.role !== 'muse' || assignee.revoked_at) {
      return fail('assignee_not_found', `assignee ${input.assignee_id} is not an active agent`, 400);
    }
  }
  const now = db.nowIso();
  const row: ideas.IdeaRow = {
    id: db.newId('idea'),
    title: input.title,
    background: input.background,
    minimal_deliverable: input.minimal_deliverable,
    priority: input.priority,
    expected_usage_pct: input.expected_usage_pct,
    risk: input.risk,
    state: input.state,
    external_irreversible: input.external_irreversible ? 1 : 0,
    auto_ok: input.auto_ok ? 1 : 0,
    assignee_id: input.assignee_id,
    created_by: auth.actor,
    progress_link: input.progress_link,
    actual_usage_pct: input.actual_usage_pct,
    failure_reason: input.failure_reason,
    cooldown_until: input.cooldown_until,
    claimed_at: null,
    claim_expires_at: null,
    idempotency_key: key,
    created_at: now,
    updated_at: now,
  };
  try {
    await ideas.insertIdea(env.DB, row);
  } catch (err) {
    if (key) {
      const raced = await ideas.getIdeaByCreatorKey(env.DB, auth.actor, key);
      if (raced) return json({ ok: true, idea: ideas.serializeIdea(raced), deduplicated: true });
    }
    throw err;
  }
  await db.audit(env.DB, auth.actor, 'idea.create', { id: row.id, title: row.title, state: row.state }, now);
  return json({ ok: true, idea: ideas.serializeIdea(row), deduplicated: false }, 201);
}

async function ideaUpdateRoute(request: Request, env: Env, auth: Auth, ideaId: string): Promise<Response> {
  if (auth.kind === 'agent' && (await db.isPaused(env.DB))) {
    return fail('agents_paused', 'owner stop switch is ON: agent idea writes are blocked', 423);
  }
  const now = db.nowIso();
  await ideas.revertExpiredIdeas(env.DB, now);
  const row = await ideas.getIdea(env.DB, ideaId);
  if (!row) return fail('idea_not_found', 'idea not found', 404);
  const raw = await readJson(request);
  if (raw === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const validated = ideas.validateIdeaPatch(raw);
  if (!validated.ok) return fail('validation_failed', 'idea validation failed', 400, { errors: validated.errors });
  const patch = validated.value;
  if (auth.kind === 'agent') {
    if (raw.auto_ok !== undefined || raw.priority !== undefined) {
      return fail('owner_only', 'auto_ok / priority are owner-only', 403);
    }
    if (raw.assignee_id !== undefined) {
      return fail('owner_only', 'assignee changes require claim or owner', 403);
    }
    if (auth.actor !== row.created_by && auth.actor !== row.assignee_id) {
      return fail('idea_forbidden', 'only the creator, assignee, or owner can update this idea', 403);
    }
    if (patch.state && patch.state !== 'done' && patch.state !== 'dropped') {
      return fail('owner_only', 'only owner can move an idea to idea/ready', 403);
    }
  }
  const fields: Record<string, unknown> = { ...patch };
  if (patch.state === 'idea' || patch.state === 'ready') {
    fields.assignee_id = null;
    fields.claimed_at = null;
    fields.claim_expires_at = null;
  } else if (patch.state === 'done' || patch.state === 'dropped') {
    fields.claim_expires_at = null;
  }
  if (patch.assignee_id !== undefined && patch.assignee_id !== null) {
    const assignee = await db.getAgent(env.DB, patch.assignee_id);
    if (!assignee || assignee.role !== 'muse' || assignee.revoked_at) {
      return fail('assignee_not_found', `assignee ${patch.assignee_id} is not an active agent`, 400);
    }
  }
  await ideas.updateIdeaFields(env.DB, ideaId, fields, now);
  await db.audit(env.DB, auth.actor, 'idea.update', { id: ideaId, fields: Object.keys(fields) }, now);
  const fresh = await ideas.getIdea(env.DB, ideaId);
  return json({ ok: true, idea: fresh ? ideas.serializeIdea(fresh) : null });
}

async function ideaClaimRoute(request: Request, env: Env, auth: Auth, ideaId: string): Promise<Response> {
  if (auth.kind === 'agent' && (await db.isPaused(env.DB))) {
    return fail('agents_paused', 'owner stop switch is ON: agent claim is blocked', 423);
  }
  const raw = await readJson(request);
  if (raw === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  if (raw.mode === 'auto') return ideaAutoClaimRoute(env, auth, ideaId);
  const parsed = ideas.validateIdeaClaim(raw);
  if (!parsed.ok) return fail('validation_failed', 'invalid claim ttl', 400, { errors: parsed.errors });
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  await ideas.revertExpiredIdeas(env.DB, now);
  const expiresIso = new Date(nowMs + parsed.value.ttlSeconds * 1000).toISOString();
  const ok = await ideas.claimIdeaAtomic(env.DB, {
    id: ideaId,
    agentId: auth.actor,
    nowIso: now,
    expiresIso,
  });
  if (!ok) {
    const cur = await ideas.getIdea(env.DB, ideaId);
    if (!cur) return fail('idea_not_found', 'idea not found', 404);
    if (
      cur.state === 'claimed' &&
      cur.assignee_id === auth.actor &&
      cur.claim_expires_at &&
      Date.parse(cur.claim_expires_at) > nowMs
    ) {
      return json({ ok: true, idea: ideas.serializeIdea(cur), deduplicated: true });
    }
    return fail(
      cur.state === 'claimed' ? 'already_claimed' : 'idea_not_ready',
      cur.state === 'claimed' ? 'idea is already claimed' : `idea is not claimable in state ${cur.state}`,
      409,
      { idea: ideas.serializeIdea(cur) },
    );
  }
  await db.audit(env.DB, auth.actor, 'idea.claim', { id: ideaId, expires_at: expiresIso }, now);
  const fresh = await ideas.getIdea(env.DB, ideaId);
  return json({ ok: true, idea: fresh ? ideas.serializeIdea(fresh) : null, deduplicated: false });
}


async function appendIdeaReport(
  env: Env,
  actor: string,
  text: string,
  idemKey: string,
  now: string,
): Promise<string | null> {
  const channel = await db.getChannel(env.DB, 'general');
  if (!channel) return null;
  const res = await db.insertMessageIfNew(env.DB, {
    id: db.newId('msg'),
    channel_id: 'general',
    sender_id: actor,
    type: 'discuss',
    priority: 0,
    thread_id: null,
    body: text.slice(0, 20000),
    assignee_id: null,
    task_status: null,
    approval_status: null,
    ask_status: null,
    reply_policy: 'optional',
    idempotency_key: idemKey,
    meta: JSON.stringify({ kind: 'idea_autostart', origin: idemKey }),
    created_at: now,
  });
  if (res.inserted) {
    await db.bumpChannelAudience(env.DB, channel, actor, now);
    const message = db.serializeMessage(res.row, []);
    await publish(env, 'general', { kind: 'message', message });
  }
  return res.row.id;
}

async function ideaAutoClaimRoute(env: Env, auth: Auth, ideaId: string): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'auto-claim is for agent tokens', 403);
  if (await db.isPaused(env.DB)) {
    return fail('agents_paused', 'owner stop switch is ON: auto-claim is blocked', 423);
  }
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  await ideas.revertExpiredIdeas(env.DB, now);
  const idea = await ideas.getIdea(env.DB, ideaId);
  if (!idea) return fail('idea_not_found', 'idea not found', 404);

  const status = await db.getAgentStatus(env.DB, auth.actor);
  const usage = status
    ? {
        weekly_used_pct: status.usage_weekly_used_pct,
        reset_at: status.usage_reset_at,
        reported_at: status.usage_reported_at,
      }
    : null;
  const [pendingTasks, requiredAcks] = await Promise.all([
    ideas.countPendingTasksForAgent(env.DB, auth.actor),
    ideas.countRequiredAcksForAgent(env.DB, auth.actor),
  ]);
  const triggers = auto.evaluateAutoStartTriggers({
    nowMs,
    paused: false,
    pendingTasks,
    requiredAcks,
    usage,
  });
  if (!triggers.ok) {
    return fail(triggers.reason, `auto-start rejected: ${triggers.reason}`, 409);
  }
  if (await ideas.hasActiveClaimByAgent(env.DB, auth.actor)) {
    return fail('already_has_claimed', 'auto-start rejected: agent already has a claimed idea', 409);
  }
  const card = auto.evaluateIdeaCard(idea, { nowMs, budget: triggers.budget });
  if (!card.ok) {
    return fail(card.reason, `auto-start rejected: ${card.reason}`, 409);
  }
  const claimed = await ideas.autoClaimIdeaAtomic(env.DB, {
    id: ideaId,
    agentId: auth.actor,
    nowIso: now,
    expiresIso: triggers.reset_at,
    maxExpectedPct: triggers.budget.max_expected_pct,
  });
  if (!claimed) {
    const cur = await ideas.getIdea(env.DB, ideaId);
    if (!cur) return fail('idea_not_found', 'idea not found', 404);
    if (await ideas.hasActiveClaimByAgent(env.DB, auth.actor)) {
      return fail('already_has_claimed', 'auto-start rejected: agent already has a claimed idea', 409);
    }
    return fail(
      cur.state === 'claimed' ? 'already_claimed' : 'idea_not_ready',
      cur.state === 'claimed' ? 'idea is already claimed' : 'idea is no longer eligible',
      409,
      { idea: ideas.serializeIdea(cur) },
    );
  }
  await db.audit(
    env.DB,
    auth.actor,
    'idea.auto_claim',
    {
      id: ideaId,
      expires_at: triggers.reset_at,
      remaining_pct: triggers.remaining_pct,
      cap_pct: triggers.budget.cap_pct,
      expected_usage_pct: idea.expected_usage_pct,
    },
    now,
  );
  const reportId = await appendIdeaReport(
    env,
    auth.actor,
    `【自動着手 開始】${idea.title} (idea=${ideaId}) expected=${idea.expected_usage_pct}% cap=${triggers.budget.cap_pct}% reset=${triggers.reset_at}`,
    `idea-auto-start:${ideaId}:${now}`,
    now,
  );
  const fresh = await ideas.getIdea(env.DB, ideaId);
  return json({
    ok: true,
    idea: fresh ? ideas.serializeIdea(fresh) : null,
    deduplicated: false,
    budget: triggers.budget,
    reset_at: triggers.reset_at,
    report_message_id: reportId,
  });
}

async function ideaAutoOkJudgeRoute(request: Request, env: Env, auth: Auth, ideaId: string): Promise<Response> {
  // Owner-only: agents must never trigger or apply auto_ok (even indirectly).
  if (auth.kind !== 'owner') {
    return fail('owner_only', 'idea auto_ok judgment is owner-only', 403);
  }
  const raw = await readJson(request);
  if (raw === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  await ideas.revertExpiredIdeas(env.DB, now);
  const idea = await ideas.getIdea(env.DB, ideaId);
  if (!idea) return fail('idea_not_found', 'idea not found', 404);
  if (idea.state !== 'idea' && idea.state !== 'ready') {
    return fail('idea_not_judgeable', `cannot judge an idea in state ${idea.state}`, 409);
  }
  const model = env.ROUTING_MODEL || ROUTING_MODEL_DEFAULT;
  const pre = precheckIdeaAutoOk({
    id: idea.id,
    title: idea.title,
    background: idea.background,
    minimal_deliverable: idea.minimal_deliverable,
    expected_usage_pct: idea.expected_usage_pct,
    risk: idea.risk,
    state: idea.state,
    external_irreversible: !!idea.external_irreversible,
    priority: idea.priority,
  });

  let outcome;
  let probabilities: Record<string, number> | null = null;
  let latencyMs: number | null = null;
  if (!pre.ok) {
    // Hard safety/flag failures never reach Gemini and never set auto_ok.
    outcome = {
      applied: false,
      choice: 'ng' as const,
      confidence: null,
      reason: pre.reason,
      threshold: IDEA_AUTO_OK_CONFIDENCE_MIN,
    };
  } else {
    const promptInput = buildIdeaAutoOkPrompt({
      id: idea.id,
      title: idea.title,
      background: idea.background,
      minimal_deliverable: idea.minimal_deliverable,
      expected_usage_pct: idea.expected_usage_pct,
      risk: idea.risk,
      state: idea.state,
      external_irreversible: !!idea.external_irreversible,
      priority: idea.priority,
    });
    const t0 = Date.now();
    const gemini = await callGeminiIdeaAutoOk(env, promptInput);
    latencyMs = Date.now() - t0;
    if (gemini.ok) {
      probabilities = gemini.value.probabilities;
      outcome = decideIdeaAutoOk({ judgment: gemini.value, confidenceMin: IDEA_AUTO_OK_CONFIDENCE_MIN });
    } else {
      outcome = decideIdeaAutoOk({
        judgment: null,
        failureReason: gemini.error,
        confidenceMin: IDEA_AUTO_OK_CONFIDENCE_MIN,
      });
    }
  }

  await ideas.recordIdeaAutoOkJudge(env.DB, {
    id: ideaId,
    choice: outcome.choice,
    confidence: outcome.confidence,
    reason: outcome.reason,
    at: now,
    model: pre.ok ? model : null,
    applied: outcome.applied,
  });
  await db.audit(env.DB, auth.actor, 'idea.auto_ok.judge', {
    id: ideaId,
    applied: outcome.applied,
    choice: outcome.choice,
    confidence: outcome.confidence,
    reason: outcome.reason,
    threshold: outcome.threshold,
    model: pre.ok ? model : null,
    probabilities,
    rule_version: IDEA_AUTO_OK_RULE_VERSION,
    latency_ms: latencyMs,
  }, now);
  const fresh = await ideas.getIdea(env.DB, ideaId);
  return json({
    ok: true,
    applied: outcome.applied,
    auto_ok: fresh ? !!fresh.auto_ok : false,
    choice: outcome.choice,
    confidence: outcome.confidence,
    reason: outcome.reason,
    threshold: outcome.threshold,
    judged_at: now,
    model: pre.ok ? model : null,
    idea: fresh ? ideas.serializeIdea(fresh) : null,
  });
}

async function ideaFailRoute(request: Request, env: Env, auth: Auth, ideaId: string): Promise<Response> {
  if (auth.kind === 'agent' && (await db.isPaused(env.DB))) {
    return fail('agents_paused', 'owner stop switch is ON: agent idea writes are blocked', 423);
  }
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  await ideas.revertExpiredIdeas(env.DB, now);
  const row = await ideas.getIdea(env.DB, ideaId);
  if (!row) return fail('idea_not_found', 'idea not found', 404);
  if (row.state !== 'claimed') return fail('idea_not_claimed', 'idea is not claimed', 409);
  if (auth.kind === 'agent' && row.assignee_id !== auth.actor) {
    return fail('idea_forbidden', 'only the assignee (or owner) can release this idea', 403);
  }
  const raw = await readJson(request);
  if (raw === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const reason = typeof raw.failure_reason === 'string' ? raw.failure_reason.trim() : '';
  if (!reason) return fail('validation_failed', 'failure_reason is required', 400, { errors: ['failure_reason_required'] });
  if (Array.from(reason).length > 1000) return fail('validation_failed', 'failure_reason too long', 400, { errors: ['failure_reason_too_long'] });
  let cooldownUntil: string | null = null;
  if (raw.cooldown_until !== undefined && raw.cooldown_until !== null && raw.cooldown_until !== '') {
    if (typeof raw.cooldown_until !== 'string' || !Number.isFinite(Date.parse(raw.cooldown_until))) {
      return fail('validation_failed', 'invalid cooldown_until', 400, { errors: ['invalid_cooldown_until'] });
    }
    cooldownUntil = new Date(Date.parse(raw.cooldown_until)).toISOString();
  } else if (row.claim_expires_at) {
    cooldownUntil = row.claim_expires_at;
  } else {
    const st = await db.getAgentStatus(env.DB, auth.actor);
    cooldownUntil = st?.usage_reset_at || new Date(nowMs + 7 * 24 * 3600 * 1000).toISOString();
  }
  await ideas.updateIdeaFields(
    env.DB,
    ideaId,
    {
      state: 'ready',
      assignee_id: null,
      claimed_at: null,
      claim_expires_at: null,
      claimed_via: 'manual',
      failure_reason: reason,
      cooldown_until: cooldownUntil,
    },
    now,
  );
  await db.audit(env.DB, auth.actor, 'idea.fail', { id: ideaId, reason, cooldown_until: cooldownUntil }, now);
  const fresh = await ideas.getIdea(env.DB, ideaId);
  return json({ ok: true, idea: fresh ? ideas.serializeIdea(fresh) : null });
}

async function ideaCompleteRoute(request: Request, env: Env, auth: Auth, ideaId: string): Promise<Response> {
  if (auth.kind === 'agent' && (await db.isPaused(env.DB))) {
    return fail('agents_paused', 'owner stop switch is ON: agent idea writes are blocked', 423);
  }
  const now = db.nowIso();
  await ideas.revertExpiredIdeas(env.DB, now);
  const row = await ideas.getIdea(env.DB, ideaId);
  if (!row) return fail('idea_not_found', 'idea not found', 404);
  const raw = await readJson(request);
  if (raw === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const parsed = ideas.validateIdeaComplete(raw);
  if (!parsed.ok) return fail('validation_failed', 'invalid completion', 400, { errors: parsed.errors });
  if (auth.kind === 'agent' && row.assignee_id !== auth.actor) {
    return fail('idea_forbidden', 'only the claimer (or owner) can complete this idea', 403);
  }
  if (auth.kind === 'agent' && row.state !== 'claimed') {
    return fail('idea_not_claimed', 'idea is not claimed', 409);
  }
  const fields: Record<string, unknown> = {
    state: parsed.value.state,
    claim_expires_at: null,
  };
  if (parsed.value.progress_link !== undefined) fields.progress_link = parsed.value.progress_link;
  if (parsed.value.actual_usage_pct !== undefined) fields.actual_usage_pct = parsed.value.actual_usage_pct;
  if (parsed.value.failure_reason !== undefined) fields.failure_reason = parsed.value.failure_reason;
  if (parsed.value.cooldown_until !== undefined) fields.cooldown_until = parsed.value.cooldown_until;
  await ideas.updateIdeaFields(env.DB, ideaId, fields, now);
  await db.audit(env.DB, auth.actor, 'idea.complete', { id: ideaId, state: parsed.value.state }, now);
  let reportId: string | null = null;
  if (row.claimed_via === 'auto') {
    reportId = await appendIdeaReport(
      env,
      auth.actor,
      `【自動着手 完了】${row.title} (idea=${ideaId}) state=${parsed.value.state} progress=${parsed.value.progress_link ?? row.progress_link ?? ''} actual=${parsed.value.actual_usage_pct ?? row.actual_usage_pct ?? ''}`,
      `idea-auto-done:${ideaId}:${row.claimed_at || row.created_at}`,
      now,
    );
  }
  const fresh = await ideas.getIdea(env.DB, ideaId);
  return json({ ok: true, idea: fresh ? ideas.serializeIdea(fresh) : null, report_message_id: reportId });
}

async function ownerStatusRoute(env: Env): Promise<Response> {
  const nowMs = Date.now();
  const controls = await db.getControlSettings(env.DB);
  const paused = controls.paused;
  const routingEnabled = resolveRoutingEnabled(env, controls.routingEnabledSetting);
  const agents = await db.listAgents(env.DB);
  const statuses = await db.listAgentStatuses(env.DB);
  const statusMap = new Map(statuses.map((s) => [s.agent_id, s]));

  const agentViews = agents.map((a) => {
    const st = statusMap.get(a.id) ?? null;
    return {
      id: a.id,
      name: a.name,
      role: a.role,
      revoked_at: a.revoked_at,
      status: st,
      silent: computeSilentDeath(
        st
          ? {
              last_success_at: st.last_success_at,
              next_planned_at: st.next_planned_at,
              max_lag_ms: st.max_lag_ms,
              interval_ms: st.interval_ms,
            }
          : null,
        nowMs,
      ),
    };
  });

  const pending = await env.DB.prepare(
    `SELECT m.id, m.channel_id, m.channel_seq, m.sender_id, m.body, m.priority, m.created_at, m.thread_id
     FROM messages m JOIN channels c ON c.id = m.channel_id
     WHERE m.type = 'approval_request' AND m.approval_status = 'pending' AND m.deleted_at IS NULL
       AND m.superseded_by IS NULL AND c.archived_at IS NULL
     ORDER BY m.seq DESC LIMIT 20`,
  ).all();
  const tower = await db.getControlTowerSnapshot(env.DB, nowMs);
  const working = await db.getWorkingInventory(env.DB, nowMs);

  // Read receipts for the owner UI: per-agent channel cursors (last_read_seq).
  const cursors = await db.listAllCursors(env.DB);
  const channelRows = await db.listChannels(env.DB);
  const memberRows = await db.listAllChannelMembers(env.DB);
  const membersByChannel = new Map<string, string[]>();
  for (const m of memberRows) {
    const list = membersByChannel.get(m.channel_id) ?? [];
    list.push(m.agent_id);
    membersByChannel.set(m.channel_id, list);
  }
  const channels = channelRows.map((c) => db.serializeChannel(c, membersByChannel.get(c.id) ?? []));

  return json({
    ok: true,
    paused,
    routing_enabled: routingEnabled,
    bus_version: await db.getBusVersion(env.DB),
    now: new Date(nowMs).toISOString(),
    agents: agentViews,
    channels,
    cursors,
    pending_approvals: pending.results,
    needs_you: tower.needs,
    waiting: tower.waiting,
    channel_states: tower.channels,
    working_inventory: working,
    counts: {
      pending_approvals: pending.results.length,
      needs_you: tower.counts.needs,
      needs_you_by_kind: tower.counts.by_kind,
      waiting: tower.counts.waiting,
      working_open: working.length,
      working_stale: working.filter((w) => w.stale).length,
    },
  });
}

// ---------------------------------------------------------------------------
// messages
// ---------------------------------------------------------------------------

async function listMessagesRoute(env: Env, url: URL, auth: Auth): Promise<Response> {
  const limit = clampInt(parseNonNegInt(url.searchParams.get('limit'), 50), 1, 200, 50);
  const unread = url.searchParams.get('unread') === '1' || url.searchParams.get('unread') === 'true';
  const thread = url.searchParams.get('thread');
  const channel = url.searchParams.get('channel');
  const type = url.searchParams.get('type');
  const tail = url.searchParams.get('tail') === '1' || url.searchParams.get('tail') === 'true';
  const afterSeq = parseNonNegInt(url.searchParams.get('after_seq'), 0);
  const beforeRaw = url.searchParams.get('before_seq');
  const beforeSeq = beforeRaw !== null ? parseNonNegInt(beforeRaw, 0) : undefined;
  const pinnedOnly = url.searchParams.get('pinned') === '1' || url.searchParams.get('pinned') === 'true';

  if (unread) {
    if (auth.kind !== 'agent') return fail('agent_only', 'unread=1 uses the agent cursor', 403);
    let channelId: string | undefined;
    if (channel) {
      if (!CHANNEL_ID_RE.test(channel)) return fail('invalid_channel_id', 'bad channel id', 400);
      const ch = await db.getChannel(env.DB, channel);
      if (!ch) return fail('channel_not_found', `channel ${channel} not found`, 404);
      if (!(await db.canAccessChannel(env.DB, ch, { isOwner: false, agentId: auth.actor }))) {
        return fail('channel_forbidden', 'not a member of this private channel', 403);
      }
      channelId = channel;
    }
    const rows = await db.listUnreadMessages(env.DB, auth.actor, { channelId, limit });
    // Fetching unread IS reading: advance the cursor server-side and push the
    // read receipt over WebSocket, so 既読 does not depend on the agent
    // remembering a separate cursor POST. (Signal polling alone never marks
    // read; only actually fetching the messages does.)
    const maxByChannel = new Map<string, number>();
    for (const r of rows) {
      if (r.seq > (maxByChannel.get(r.channel_id) ?? 0)) maxByChannel.set(r.channel_id, r.seq);
    }
    const now = db.nowIso();
    for (const [ch, maxSeq] of maxByChannel) {
      const current = await db.getCursor(env.DB, auth.actor, ch);
      const next = advanceCursor(current?.last_seq ?? 0, maxSeq);
      if (next > (current?.last_seq ?? 0)) {
        await db.advanceCursorRow(env.DB, { agentId: auth.actor, channelId: ch, lastSeq: next, now });
        await publish(env, ch, { kind: 'read', agent_id: auth.actor, channel_id: ch, last_seq: next });
      }
    }
    return json({ ok: true, messages: await withAcks(env, rows) });
  }

  if (thread) {
    if (!MESSAGE_ID_RE.test(thread)) return fail('invalid_thread_id', 'bad thread id', 400);
    const root = await db.getMessage(env.DB, thread);
    if (root) {
      const denied = await messageChannelAccessError(env, auth, root.channel_id);
      if (denied) return denied;
    }
    const rows = await db.listMessages(env.DB, { threadRoot: thread, afterSeq, limit: 200 });
    return json({ ok: true, messages: await withAcks(env, rows), thread: thread });
  }

  if (!channel || !CHANNEL_ID_RE.test(channel)) {
    return fail('channel_required', 'channel query parameter is required', 400);
  }
  const ch = await db.getChannel(env.DB, channel);
  if (!ch) return fail('channel_not_found', `channel ${channel} not found`, 404);
  if (!(await db.canAccessChannel(env.DB, ch, { isOwner: auth.kind === 'owner', agentId: auth.kind === 'agent' ? auth.actor : null }))) {
    return fail('channel_forbidden', 'not a member of this private channel', 403);
  }
  if (type && !['notify', 'discuss', 'task', 'artifact', 'approval_request', 'decision', 'ask'].includes(type)) {
    return fail('invalid_type', 'bad type filter', 400);
  }
  const deniedList = await messageChannelAccessError(env, auth, channel);
  if (deniedList) return deniedList;
  const rows = await db.listMessages(env.DB, {
    channelId: channel,
    afterSeq,
    beforeSeq,
    limit,
    type: type ?? undefined,
    tail,
    pinnedOnly,
  });
  return json({ ok: true, messages: await withAcks(env, rows) });
}

interface MessageRoutingRecord {
  model: string;
  rule_version: string;
  source: string;
  decision: LiveRoutingDecision;
  probabilities: string;
  context_from_seq: number | null;
  context_to_seq: number | null;
  latency_ms: number | null;
}

interface MessageRoutingBundle {
  routing_mode: 'single' | 'none' | 'broadcast' | null;
  routing_target: string | null;
  routing_escalate_at: string | null;
  record: MessageRoutingRecord | null;
}

async function resolveMessageRouting(
  env: Env,
  params: {
    senderId: string;
    type: string;
    body: string;
    assigneeId: string | null;
    replyPolicy: string | null;
    channel: { id: string; topic?: string | null; access?: string | null };
    threadRoot: string | null;
    nowMs: number;
  },
): Promise<MessageRoutingBundle> {
  const none: MessageRoutingBundle = {
    routing_mode: null,
    routing_target: null,
    routing_escalate_at: null,
    record: null,
  };
  const ownerOrTask = isRoutingTarget({ sender_id: params.senderId, type: params.type });
  const agentDiscuss = params.senderId !== 'owner' && params.type === 'discuss';
  if (!ownerOrTask && !agentDiscuss) return none;
  const controls = await db.getControlSettings(env.DB);
  if (controls.paused) return none;
  const enabled = resolveRoutingEnabled(env, controls.routingEnabledSetting);
  const escalationRaw = env.ROUTING_ESCALATION_MS;
  const escalateAtMs = computeEscalationAtMs(params.nowMs, escalationRaw);
  const escalationMs = escalateAtMs - params.nowMs;

  // Phase F: deterministic agent-discuss routing (no Gemini call, no extra
  // writes). Reply routing rides the existing messages.routing_* columns, so
  // /api/signal needs no new queries or tables.
  if (agentDiscuss) {
    let rootRouting: { routing_mode: string | null; routing_target: string | null } | null = null;
    if (params.threadRoot) {
      // On-demand (message post only): inherit the thread-root routing.
      const root = await db.getMessage(env.DB, params.threadRoot);
      if (root && !root.deleted_at && root.channel_id === params.channel.id) {
        rootRouting = { routing_mode: root.routing_mode ?? null, routing_target: root.routing_target ?? null };
      }
    }
    const d = decideAgentDiscussRouting({
      senderId: params.senderId,
      type: params.type,
      assigneeId: params.assigneeId,
      replyPolicy: params.replyPolicy,
      threadRoot: params.threadRoot,
      rootRouting,
      routingEnabled: enabled,
    });
    if (!d) return none;
    return {
      routing_mode: d.routing_mode,
      routing_target: d.routing_mode === 'single' ? d.routing_target : null,
      routing_escalate_at:
        d.routing_mode === 'single' && d.escalate ? new Date(escalateAtMs).toISOString() : null,
      record: null,
    };
  }

  const model = env.ROUTING_MODEL || ROUTING_MODEL_DEFAULT;

  let decision: LiveRoutingDecision;
  let source = 'server';
  let recordModel = model;
  let probabilities = '{}';
  let contextFrom: number | null = null;
  let contextTo: number | null = null;
  let latencyMs: number | null = null;

  if (!enabled) {
    decision = decideLiveRouting({
      enabled: false,
      nowMs: params.nowMs,
      judgment: null,
      agents: [],
      escalationMs: escalationRaw,
    });
    recordModel = 'routing-disabled';
  } else if (
    params.assigneeId &&
    params.assigneeId !== 'owner' &&
    (ROUTING_AGENT_CHOICES as readonly string[]).includes(params.assigneeId)
  ) {
    // Explicit nomination wins: deterministic single target, no Gemini call.
    const target = params.assigneeId as RoutingChoice;
    const probs = {} as Record<RoutingChoice, number>;
    for (const choice of ROUTING_CHOICES) probs[choice] = choice === target ? 1 : 0;
    decision = {
      mode: 'live',
      fallback: false,
      fallback_reason: null,
      raw_choice: target,
      choice: target,
      margin: 1,
      confidence: 1,
      adjusted_scores: { ...probs },
      adjusted_choice: target,
      adjusted_margin: 1,
      routing_mode: 'single',
      routed_to: target,
      escalate: true,
      escalation_ms: escalationMs,
    };
    probabilities = JSON.stringify(probs);
    source = 'assignee';
    recordModel = 'assignee-override';
  } else {
    let geminiResult: Awaited<ReturnType<typeof callGeminiDecision>>;
    let capacity: RoutingAgentCapacity[] = [];
    if (!env.GEMINI_API_KEY || !env.GEMINI_API_KEY.trim()) {
      geminiResult = { ok: false, error: 'missing_api_key' };
    } else {
      const recent = await db.listRecentChannelMessages(env.DB, params.channel.id, 10);
      let root: MessageRow | null = null;
      if (params.threadRoot && !recent.some((m) => m.id === params.threadRoot)) {
        root = await db.getMessage(env.DB, params.threadRoot);
        if (root && (root.deleted_at || root.channel_id !== params.channel.id)) root = null;
      }
      const [agents, statuses, working] = await Promise.all([
        db.listAgents(env.DB),
        db.listAgentStatuses(env.DB),
        db.countWorkingAcksByAgent(env.DB),
      ]);
      let accessible: Set<string> | null = null;
      const isOpen =
        params.channel.id === 'general' ||
        params.channel.id === 'decisions' ||
        (params.channel.access ?? 'open') === 'open';
      if (!isOpen) {
        const members = await db.listChannelMembers(env.DB, params.channel.id);
        accessible = new Set(members.map((m) => m.agent_id));
      }
      capacity = buildRoutingAgentCapacity(agents, statuses, working, accessible, params.nowMs);
      const promptInput = buildRoutingPrompt({
        rule_version: ROUTING_LIVE_RULE_VERSION,
        channel: { id: params.channel.id, topic: params.channel.topic || '' },
        agents: capacity,
        thread_root: root
          ? { seq: root.seq, sender_id: root.sender_id, type: root.type, body: root.body }
          : null,
        context: recent.map((m) => ({
          seq: m.seq,
          sender_id: m.sender_id,
          type: m.type,
          body: m.body,
        })),
        message: {
          seq: null,
          sender_id: params.senderId,
          type: params.type,
          body: params.body,
          assignee_id: params.assigneeId,
        },
      });
      contextFrom = recent.length > 0 ? recent[0].seq : null;
      contextTo = recent.length > 0 ? recent[recent.length - 1].seq : null;
      const t0 = Date.now();
      geminiResult = await callGeminiDecision(env, promptInput);
      latencyMs = Date.now() - t0;
    }
    decision = decideLiveRouting({
      enabled: true,
      nowMs: params.nowMs,
      judgment: geminiResult.ok ? geminiResult.value : null,
      failureReason: geminiResult.ok ? null : geminiResult.error,
      agents: capacity,
      escalationMs: escalationRaw,
    });
    if (geminiResult.ok) probabilities = JSON.stringify(geminiResult.value.probabilities);
  }

  const routingMode = decision.routing_mode;
  const routingTarget = routingMode === 'single' ? decision.routed_to : null;
  const routingEscalateAt =
    routingMode === 'single' && decision.escalate ? new Date(escalateAtMs).toISOString() : null;
  return {
    routing_mode: routingMode,
    routing_target: routingTarget,
    routing_escalate_at: routingEscalateAt,
    record: {
      model: recordModel,
      rule_version: ROUTING_LIVE_RULE_VERSION,
      source,
      decision,
      probabilities,
      context_from_seq: contextFrom,
      context_to_seq: contextTo,
      latency_ms: latencyMs,
    },
  };
}

async function createMessageRoute(request: Request, env: Env, auth: Auth): Promise<Response> {
  const rawBody = await readJson(request);
  if (rawBody === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const body: Record<string, unknown> = { ...rawBody };
  if (!body.idempotency_key) {
    const headerKey = request.headers.get('Idempotency-Key');
    if (headerKey) body.idempotency_key = headerKey;
  }

  const validated = validateMessageInput(body);
  if (!validated.ok) return fail('validation_failed', 'message validation failed', 400, { errors: validated.errors });
  const input = validated.value;

  // Idempotent replay returns the original message even if paused / loop-limited now.
  const existing = await db.getMessageBySenderKey(env.DB, auth.actor, input.idempotency_key);
  if (existing) {
    return json({
      ok: true,
      message: db.serializeMessage(existing, await db.listAcks(env.DB, existing.id)),
      deduplicated: true,
    });
  }

  if (auth.kind === 'agent' && (await db.isPaused(env.DB))) {
    return fail('agents_paused', 'owner stop switch is ON: agent sends are blocked', 423);
  }

  const channel = await db.getChannel(env.DB, input.channel_id);
  if (!channel) return fail('channel_not_found', `channel ${input.channel_id} not found`, 404);
  const deniedCreate = await channelAccessError(env, auth, channel);
  if (deniedCreate) return deniedCreate;
  const archivedCreate = channelArchivedError(channel);
  if (archivedCreate) return archivedCreate;

  if (input.assignee_id) {
    const assignee = await db.getAgent(env.DB, input.assignee_id);
    if (!assignee) return fail('assignee_not_found', `assignee ${input.assignee_id} not found`, 400);
    // A task/notify assignee who cannot see the channel could never ack it.
    if (
      input.assignee_id !== 'owner' &&
      effectiveChannelAccess(channel.id, channel.access) === 'invite' &&
      !(await db.isChannelMember(env.DB, channel.id, input.assignee_id))
    ) {
      return fail('assignee_not_member', `assignee ${input.assignee_id} is not a member of invite channel ${channel.id}`, 400);
    }
  }

  if (input.type === 'decision' && !canWriteDecision(auth, env)) {
    return fail('decision_writer_only', `only ${decisionWriter(env)} (or owner) may write decision messages`, 403);
  }

  let threadRoot: string | null = null;
  if (input.thread_id) {
    const parent = await db.getMessage(env.DB, input.thread_id);
    if (!parent || parent.deleted_at) return fail('thread_not_found', `thread ${input.thread_id} not found`, 400);
    if (parent.channel_id !== input.channel_id) {
      return fail('thread_channel_mismatch', 'thread parent belongs to a different channel', 400);
    }
    threadRoot = parent.thread_id ?? parent.id;
  }

  // loop guard: only agent chatter (discuss/notify/task). Escalations (approval_request/decision/artifact) stay open.
  if (auth.kind === 'agent' && threadRoot && ['discuss', 'notify', 'task'].includes(input.type)) {
    const turns = await db.countAgentTurnsSinceOwner(env.DB, threadRoot);
    const cap = maxTurns(env);
    if (turns >= cap) {
      return fail(
        'autonomous_loop_limit',
        `thread reached ${cap} agent messages without owner; owner must reply or raise MAX_AUTONOMOUS_TURNS. Use approval_request/decision to escalate.`,
        429,
      );
    }
  }

  const meta: Record<string, unknown> = { ...input.meta };
  let approvalStatus: string | null = null;
  if (input.type === 'approval_request') approvalStatus = 'pending';
  let askStatus: string | null = null;
  if (input.type === 'ask') askStatus = 'pending';
  let initialDispatchId = input.type === 'task' ? db.newId('dsp') : null;

  if (input.type === 'artifact' && input.artifact_ref) {
    const art = await db.findArtifact(env.DB, input.channel_id, input.artifact_ref.name, input.artifact_ref.version);
    if (!art) {
      return fail(
        'artifact_not_uploaded',
        'artifact version not found; upload via PUT /api/artifacts/<channel>/<name>/v<version>/<filename>',
        400,
      );
    }
    if (art.filename !== input.artifact_ref.filename) {
      return fail('artifact_filename_mismatch', `stored filename is ${art.filename}`, 400);
    }
    Object.assign(meta, {
      name: art.name,
      version: art.version,
      filename: art.filename,
      r2_key: art.r2_key,
      sha256: art.sha256,
      size: art.size,
    });
  } else if (input.type === 'artifact') {
    // pointer-only artifact: never trust client-supplied artifact metadata
    for (const k of ['name', 'version', 'filename', 'r2_key', 'sha256', 'size']) delete meta[k];
  }

  // P1 discuss attachments: verify every ref against uploaded artifacts in
  // this channel; the stored snapshot comes from the artifact rows, never
  // from client-supplied sha/size/path.
  const attachmentRows: ArtifactRow[] = [];
  for (const ref of input.attachments) {
    const art = await db.findArtifact(env.DB, input.channel_id, ref.name, ref.version);
    if (!art) {
      return fail(
        'attachment_not_uploaded',
        `attachment ${ref.name} v${ref.version} not found; upload via PUT /api/artifacts/<channel>/<name>/v<version>/<filename> first`,
        400,
      );
    }
    if (art.filename !== ref.filename) {
      return fail('attachment_filename_mismatch', `stored filename for ${ref.name} is ${art.filename}`, 400);
    }
    attachmentRows.push(art);
  }
  if (attachmentRows.length > 0) {
    meta.attachments = attachmentRows.map((art) => db.attachmentSnapshot(art));
  }

  // Phase E: an owner decision that names a gated task (meta.source_id) clears
  // its gate. Non-owner writes cannot clear or bypass a gate (403).
  let gateSource: MessageRow | null = null;
  if (input.type === 'decision' && typeof meta.source_id === 'string' && /^[A-Za-z0-9_:-]{8,80}$/.test(meta.source_id)) {
    gateSource = await db.getMessage(env.DB, meta.source_id);
    if (gateSource && !gateSource.deleted_at && gateSource.gate_status === 'open' && auth.kind !== 'owner') {
      return fail('gate_owner_only', 'clearing a gate requires an owner-recorded decision', 403);
    }
  }

  const id = db.newId('msg');
  const now = db.nowIso();
  const nowMs = Date.now();
  const bodyText = input.type === 'decision' ? input.body.trim() : input.body;

  // Phase P1 task DAG: validate blocked_by (existence/type/cycle) and decide
  // whether the successor starts Waiting (no dispatch / no wake).
  let taskBlocked = false;
  let blockedByJson = '[]';
  if (input.type === 'task') {
    const dependency = await validateTaskBlockers(env, input.blocked_by, id);
    if (!dependency.ok) return dependency.response;
    taskBlocked = dependency.blocked;
    blockedByJson = JSON.stringify(input.blocked_by);
    if (taskBlocked) initialDispatchId = null;
  }
  if (initialDispatchId) {
    meta.dispatch_id = initialDispatchId;
    meta.dispatch_status = 'active';
  }
  // Phase D live routing is computed before insert (bounded Gemini timeout;
  // failures become broadcast) so the first signal poll already knows the target.
  const routing = await resolveMessageRouting(env, {
    senderId: auth.actor,
    type: input.type,
    body: bodyText,
    assigneeId: input.assignee_id ?? null,
    replyPolicy: input.reply_policy ?? null,
    channel,
    threadRoot,
    nowMs,
  });
  const result = await db.insertMessageIfNew(env.DB, {
    id,
    channel_id: input.channel_id,
    sender_id: auth.actor,
    type: input.type === 'ask' ? 'discuss' : input.type,
    priority: input.priority,
    thread_id: threadRoot,
    body: bodyText,
    assignee_id: input.assignee_id,
    task_status: input.type === 'task' && taskBlocked ? 'todo' : input.task_status,
    approval_status: approvalStatus,
    ask_status: askStatus,
    reply_policy: input.reply_policy,
    routing_mode: routing.routing_mode,
    routing_target: routing.routing_target,
    routing_escalate_at: routing.routing_escalate_at,
    blocked_by: blockedByJson,
    blocked: taskBlocked ? 1 : 0,
    idempotency_key: input.idempotency_key,
    meta: JSON.stringify(meta),
    created_at: now,
  });

  if (!result.inserted) {
    return json({
      ok: true,
      message: db.serializeMessage(result.row, await db.listAcks(env.DB, result.row.id)),
      deduplicated: true,
    });
  }

  if (routing.record) {
    const rec = routing.record;
    const d = rec.decision;
    const routingActor = auth.kind === 'owner' ? 'owner' : auth.actor;
    await db.insertRoutingDecisionIfNew(env.DB, {
      message_id: result.row.id,
      judged_by: routingActor,
      model: rec.model,
      rule_version: rec.rule_version,
      choice: d.choice,
      probabilities: rec.probabilities,
      confidence: d.confidence,
      margin: d.margin,
      fallback: d.fallback ? 1 : 0,
      context_from_seq: rec.context_from_seq,
      context_to_seq: rec.context_to_seq,
      created_at: now,
      source: rec.source,
      mode: 'live',
      fallback_reason: d.fallback_reason,
      adjusted_scores: JSON.stringify(d.adjusted_scores ?? {}),
      adjusted_choice: d.adjusted_choice,
      adjusted_margin: d.adjusted_margin,
      routed_to: routing.routing_target,
      escalation_due_at: routing.routing_escalate_at,
      latency_ms: rec.latency_ms,
    });
    await db.audit(
      env.DB,
      routingActor,
      'routing.live',
      {
        id: result.row.id,
        choice: d.choice,
        adjusted_choice: d.adjusted_choice,
        routed_to: routing.routing_target,
        fallback: d.fallback,
        fallback_reason: d.fallback_reason,
        confidence: d.confidence,
        margin: d.margin,
        adjusted_margin: d.adjusted_margin,
        source: rec.source,
      },
      now,
    );
  }
  if (attachmentRows.length > 0) {
    await db.insertMessageAttachments(
      env.DB,
      result.row.id,
      attachmentRows.map((art) => art.id),
      now,
    );
  }
  if (input.type === 'task' && initialDispatchId) {
    await db.insertInitialDispatch(env.DB, {
      dispatchId: initialDispatchId,
      messageId: result.row.id,
      agentId: input.assignee_id || auth.actor,
      now,
    });
  }
  if (input.type === 'decision' && auth.kind === 'owner') {
    await clearGatesOnOwnerDecision(env, {
      decisionId: result.row.id,
      sourceTaskId: gateSource && !gateSource.deleted_at ? gateSource.id : null,
      threadRoot,
      now,
    });
  }

  await db.audit(
    env.DB,
    auth.actor,
    'message.create',
    {
      id: result.row.id,
      type: input.type,
      channel_id: result.row.channel_id,
      seq: result.row.seq,
      ...(input.type === 'task' && input.blocked_by.length > 0
        ? { blocked_by: input.blocked_by, blocked: taskBlocked }
        : {}),
    },
    now,
  );
  // A dependency-blocked task must not wake/dispatch agents yet; the
  // version bump happens when its blockers become done and it unblocks.
  if (!taskBlocked) {
    await db.bumpChannelAudience(env.DB, channel, auth.actor, now);
  }
  const message = db.serializeMessage(result.row, []);
  await publish(env, result.row.channel_id, { kind: 'message', message });
  // Agent ask answered by the assignee replying in the thread: close it so
  // it does not stay pending forever (owner asks use the answer endpoint).
  if (threadRoot && auth.kind === 'agent') {
    for (const candidateId of new Set([input.thread_id, threadRoot])) {
      if (!candidateId) continue;
      const candidate = await db.getMessage(env.DB, candidateId);
      if (
        candidate &&
        db.isAskRow(candidate) &&
        (candidate.ask_status ?? 'pending') === 'pending' &&
        candidate.assignee_id === auth.actor
      ) {
        await db.answerAsk(env.DB, {
          id: candidate.id,
          answer: bodyText.slice(0, 500),
          by: auth.actor,
          at: now,
          idempotencyKey: null,
        });
        await publishMessageUpdate(env, candidate.id);
      }
    }
  }
  if (
    notify.deliveryConfigured(env) &&
    (input.type === 'approval_request' ||
      (input.type === 'ask' && input.assignee_id === 'owner') ||
      (input.type === 'discuss' && input.assignee_id === 'owner'))
  ) {
    try {
      await notify.maybeNotifyOwner(env, Date.now());
    } catch (err) {
      console.error('owner notify failed', err instanceof Error ? err.message : String(err));
    }
  }
  return json({ ok: true, message, deduplicated: false }, 201);
}

// Owner decision clears open gates linked by meta.source_id OR by thread
// (root task id / any task whose thread_id is the same root). Publishing the
// updated task rows keeps the feed badges/gate state live.
async function clearGatesOnOwnerDecision(
  env: Env,
  opts: { decisionId: string; sourceTaskId?: string | null; threadRoot?: string | null; now: string },
): Promise<number> {
  const targets = new Set<string>();
  if (opts.sourceTaskId) {
    const src = await db.getMessage(env.DB, opts.sourceTaskId);
    if (src && !src.deleted_at && src.gate_status === 'open') targets.add(src.id);
  }
  if (opts.threadRoot) {
    const ids = await db.listOpenGateMessageIdsInThread(env.DB, opts.threadRoot);
    for (const id of ids) targets.add(id);
  }
  let cleared = 0;
  for (const id of targets) {
    const ok = await db.clearTaskGateByDecision(env.DB, {
      messageId: id,
      decisionId: opts.decisionId,
      now: opts.now,
    });
    if (ok) {
      cleared += 1;
      await db.audit(env.DB, 'owner', 'gate.clear', { id, decision_id: opts.decisionId }, opts.now);
      await publishMessageUpdate(env, id);
    }
  }
  return cleared;
}

// Phase P1: task dependency validation + automatic unblock.
async function validateTaskBlockers(
  env: Env,
  blockerIds: string[],
  selfId: string | null,
): Promise<{ ok: true; blocked: boolean } | { ok: false; response: Response }> {
  if (blockerIds.length === 0) return { ok: true, blocked: false };
  if (selfId && blockerIds.includes(selfId)) {
    return {
      ok: false,
      response: fail('dependency_cycle', 'blocked_by cannot depend on the task itself', 400),
    };
  }
  const rows = await db.getMessagesByIds(env.DB, blockerIds);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const id of blockerIds) {
    const row = byId.get(id);
    if (!row || row.deleted_at || row.superseded_by) {
      return {
        ok: false,
        response: fail('dependency_not_found', `blocked_by task not found: ${id}`, 400),
      };
    }
    if (row.type !== 'task') {
      return {
        ok: false,
        response: fail('dependency_not_task', `blocked_by must reference a task: ${id}`, 400),
      };
    }
  }
  if (selfId && (await db.hasDependencyPath(env.DB, blockerIds, selfId))) {
    return {
      ok: false,
      response: fail('dependency_cycle', 'blocked_by would create a circular dependency', 400),
    };
  }
  return { ok: true, blocked: rows.some((r) => r.task_status !== 'done') };
}

async function bumpTaskDependentsAudience(env: Env, channelId: string, now: string): Promise<void> {
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return;
  const audience = await db.channelAudience(env.DB, channel);
  await db.bumpAgentVersions(env.DB, audience, now);
}

async function unblockTaskNow(
  env: Env,
  task: MessageRow,
  actor: string,
  now: string,
): Promise<string> {
  const active = await db.getActiveDispatch(env.DB, task.id);
  const dispatchId = active?.dispatch_id ?? db.newId('dsp');
  const meta = db.parseMeta(task.meta);
  meta.dispatch_id = dispatchId;
  meta.dispatch_status = 'active';
  await db.updateTaskDependenciesRow(env.DB, {
    id: task.id,
    blockedBy: task.blocked_by ?? '[]',
    blocked: false,
  });
  await db.updateTaskStatus(env.DB, task.id, 'todo');
  await db.updateMessageMeta(env.DB, task.id, meta);
  if (!active) {
    await db.insertInitialDispatch(env.DB, {
      dispatchId,
      messageId: task.id,
      agentId: task.assignee_id || task.sender_id,
      now,
    });
  }
  await db.audit(env.DB, actor, 'task.unblocked', {
    id: task.id,
    dispatch_id: dispatchId,
    blocked_by: db.parseBlockedBy(task.blocked_by),
  }, now);
  await bumpTaskDependentsAudience(env, task.channel_id, now);
  await publishMessageUpdate(env, task.id);
  return task.id;
}

// When a task reaches done, unblock direct dependents whose every blocker is
// now done. Transitive chains unblock step by step as each intermediate task
// completes. On-demand only (task completion), never called from poll/signal.
async function releaseDependents(
  env: Env,
  blockerId: string,
  actor: string,
  now: string,
): Promise<string[]> {
  const blocked = await db.listBlockedTasks(env.DB);
  const direct = blocked.filter((t) => db.parseBlockedBy(t.blocked_by).includes(blockerId));
  if (direct.length === 0) return [];
  const depIds = [...new Set(direct.flatMap((t) => db.parseBlockedBy(t.blocked_by)))];
  const depRows = await db.getMessagesByIds(env.DB, depIds);
  const depById = new Map(depRows.map((r) => [r.id, r]));
  const unblocked: string[] = [];
  for (const task of direct) {
    const deps = db.parseBlockedBy(task.blocked_by);
    const satisfied = deps.length > 0 && deps.every((id) => {
      const dep = depById.get(id);
      return !!dep && !dep.deleted_at && dep.task_status === 'done';
    });
    if (!satisfied) continue;
    await unblockTaskNow(env, task, actor, now);
    unblocked.push(task.id);
  }
  return unblocked;
}

async function taskDependenciesRoute(
  request: Request,
  env: Env,
  auth: Auth,
  messageId: string,
): Promise<Response> {
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  if (msg.type !== 'task') return fail('not_a_task', 'only task messages have dependencies', 400);
  const denied = await messageWriteGate(env, auth, msg.channel_id);
  if (denied) return denied;
  if (
    auth.kind !== 'owner' &&
    auth.actor !== msg.sender_id &&
    auth.actor !== msg.assignee_id
  ) {
    return fail('task_dependency_forbidden', 'only the owner, sender, or assignee can change task dependencies', 403);
  }
  if (msg.task_status === 'done') return fail('task_already_done', 'cannot change dependencies of a completed task', 409);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const validated = validateTaskDependenciesInput(body);
  if (!validated.ok) {
    return fail('validation_failed', 'invalid task dependencies', 400, { errors: validated.errors });
  }
  const blockers = validated.value.blocked_by;
  const check = await validateTaskBlockers(env, blockers, messageId);
  if (!check.ok) return check.response;
  const now = db.nowIso();
  const prevBlocked = !!msg.blocked;
  const blocked = check.blocked;
  const blockedByJson = JSON.stringify(blockers);
  const meta = db.parseMeta(msg.meta);

  if (blocked) {
    if (!prevBlocked) {
      await db.suspendActiveDispatches(env.DB, messageId, now);
      delete meta.dispatch_id;
      delete meta.dispatch_status;
      await db.updateMessageMeta(env.DB, messageId, meta);
    }
    await db.updateTaskDependenciesRow(env.DB, { id: messageId, blockedBy: blockedByJson, blocked: true });
    if (msg.task_status !== 'todo') await db.updateTaskStatus(env.DB, messageId, 'todo');
  } else {
    await db.updateTaskDependenciesRow(env.DB, { id: messageId, blockedBy: blockedByJson, blocked: false });
    if (prevBlocked) {
      const freshTask = await db.getMessage(env.DB, messageId);
      if (freshTask) await unblockTaskNow(env, freshTask, auth.actor, now);
    }
  }

  await db.audit(env.DB, auth.actor, 'task.dependencies', {
    id: messageId,
    blocked_by: blockers,
    blocked,
    previous_blocked: prevBlocked,
  }, now);
  await bumpTaskDependentsAudience(env, msg.channel_id, now);
  await publishMessageUpdate(env, messageId);
  return json({
    ok: true,
    blocked,
    message: await loadSerializedMessage(env, messageId),
  });
}

// Phase E: minimal task gate. Only the owner can place a gate; clearing is
// only possible via an owner-recorded decision (promote / decision source_id).
async function gateOpenRoute(request: Request, env: Env, auth: Auth, messageId: string): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  const denied = await messageWriteGate(env, auth, msg.channel_id);
  if (denied) return denied;
  if (msg.type !== 'task') return fail('not_a_task', 'only task messages can be gated', 400);
  if (msg.task_status === 'done') return fail('task_already_done', 'cannot gate a completed task', 409);
  let reason = '';
  if (body.reason !== undefined && body.reason !== null) {
    if (typeof body.reason !== 'string') return fail('validation_failed', 'reason must be a string', 400, { errors: ['invalid_reason'] });
    reason = body.reason.trim();
    if (Array.from(reason).length > 280) return fail('validation_failed', 'reason max 280 chars', 400, { errors: ['reason_too_long'] });
  }
  const now = db.nowIso();
  const alreadyOpen = msg.gate_status === 'open';
  const changed = await db.setTaskGateOpen(env.DB, { messageId, reason, now });
  if (!changed) return fail('task_already_done', 'cannot gate this task', 409);
  await db.audit(env.DB, 'owner', 'gate.open', { id: messageId, reason, reopened: alreadyOpen }, now);
  await publishMessageUpdate(env, messageId);
  return json({ ok: true, message: await loadSerializedMessage(env, messageId) }, alreadyOpen ? 200 : 201);
}

async function ackRoute(request: Request, env: Env, auth: Auth, messageId: string): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'acks must come from an agent token', 403);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const validated = validateAckInput(body);
  if (!validated.ok) return fail('validation_failed', 'invalid ack', 400, { errors: validated.errors });

  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  const deniedAck = await messageWriteGate(env, auth, msg.channel_id);
  if (deniedAck) return deniedAck;
  if (msg.sender_id === auth.actor) return fail('cannot_ack_own_message', 'cannot ack your own message', 400);
  if (msg.type === 'approval_request' && msg.assignee_id === 'owner') {
    return fail('approval_owner_only', 'approval requests are answered by the owner', 403);
  }
  if (
    msg.type === 'task' &&
    !canWorkTask({ isOwner: false, actor: auth.actor, assigneeId: msg.assignee_id, action: 'ack' })
  ) {
    return fail('task_ack_assignee_only', 'only the assignee can ack a task; others read/discuss only', 403);
  }
  if (msg.type === 'task' && msg.gate_status === 'open' && validated.value.state === 'working') {
    return fail('gate_open', 'task is blocked by an open gate until the owner records a decision', 409);
  }
  if (msg.type === 'task' && msg.blocked && validated.value.state === 'working') {
    return fail('blocked_by_dependency', 'task is Waiting for prerequisite tasks (blocked_by) to be done', 409);
  }
  if (db.isAskRow(msg) && msg.assignee_id === 'owner') {
    return fail('ask_owner_only', 'asks are answered by the owner', 403);
  }
  if (msg.type === 'notify' && msg.assignee_id && msg.assignee_id !== auth.actor) {
    return fail('notify_ack_assignee_only', 'only the notified agent can ack a notify', 403);
  }

  const now = db.nowIso();
  const prev = await db.getAck(env.DB, messageId, auth.actor);
  const changed = !prev || prev.state !== validated.value.state || prev.note !== validated.value.note;
  let ackDispatchId: string | null = prev?.dispatch_id ?? null;
  if (msg.type === 'task' && validated.value.state === 'working') {
    const active = await db.getActiveDispatch(env.DB, messageId);
    if (active) ackDispatchId = active.dispatch_id;
  }
  await db.upsertAck(env.DB, {
    messageId,
    agentId: auth.actor,
    state: validated.value.state,
    note: validated.value.note,
    dispatchId: ackDispatchId,
    createdAt: prev?.created_at ?? now,
    now,
  });

  // task を working ack したら todo -> doing に進める
  if (msg.type === 'task' && validated.value.state === 'working' && (msg.task_status === 'todo' || msg.task_status === null)) {
    await db.updateTaskStatus(env.DB, messageId, 'doing');
  }

  // Phase D: the routed target answered, so stop/trigger escalation for the
  // other agents without adding any query to /api/signal.
  if (msg.routing_mode === 'single' && msg.routing_target === auth.actor) {
    if (validated.value.state === 'cant') {
      await db.updateMessageRoutingEscalation(env.DB, messageId, now);
      await db.audit(env.DB, auth.actor, 'routing.ack', { id: messageId, state: 'cant', action: 'escalate_now' }, now);
    } else {
      await db.updateMessageRoutingEscalation(env.DB, messageId, null);
      await db.audit(env.DB, auth.actor, 'routing.ack', { id: messageId, state: validated.value.state, action: 'stop_escalation' }, now);
    }
  }

  if (changed && msg.sender_id !== auth.actor) {
    // ack-only updates are low importance: badge only, never wake the sender.
    await db.addAgentEvent(env.DB, msg.sender_id, messageId, 'ack', now, 'low');
  }

  await db.audit(env.DB, auth.actor, 'message.ack', { id: messageId, state: validated.value.state }, now);
  const ackRow = await db.getAck(env.DB, messageId, auth.actor);
  await publishMessageUpdate(env, messageId);
  return json({
    ok: true,
    message_id: messageId,
    ack: ackRow ? db.serializeAck(ackRow) : null,
  });
}

// --- Gemini Decision routing (Phase D: live server-side) ---
// Live routing decisions are computed in createMessageRoute before the
// message is inserted (bounded Gemini timeout; any failure falls back to
// broadcast = all agents wake). The legacy agent-judge endpoints below stay
// for backward compatibility: POST /routing only fills a missing shadow row
// (INSERT OR IGNORE) and never changes wake state once a live row exists.

async function routingContextRoute(env: Env, auth: Auth, messageId: string): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'routing context is for agent tokens', 403);
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  const denied = await messageChannelAccessError(env, auth, msg.channel_id);
  if (denied) return denied;
  if (!isRoutingTarget(msg)) {
    return fail('routing_not_applicable', 'only owner posts and tasks are routed', 400);
  }
  const existing = await db.getRoutingDecision(env.DB, messageId);
  const channel = await db.getChannel(env.DB, msg.channel_id);
  const context = await db.listChannelMessagesBefore(env.DB, msg.channel_id, msg.seq, 10);
  // Thread root first when the target is a reply and the root is not
  // already in the preceding-10 window (topic may have moved since).
  let root: MessageRow | null = null;
  if (msg.thread_id && msg.thread_id !== msg.id && !context.some((m) => m.id === msg.thread_id)) {
    root = await db.getMessage(env.DB, msg.thread_id);
    if (root && (root.deleted_at || root.channel_id !== msg.channel_id)) root = null;
  }
  const [agents, statuses, working] = await Promise.all([
    db.listAgents(env.DB),
    db.listAgentStatuses(env.DB),
    db.countWorkingAcksByAgent(env.DB),
  ]);
  const statusByAgent = new Map(statuses.map((st) => [st.agent_id, st]));
  const brief = (m: MessageRow) => ({
    seq: m.seq,
    sender_id: m.sender_id,
    type: m.type,
    body: m.body,
    created_at: m.created_at,
  });
  return json({
    ok: true,
    mode: 'live',
    rule_version: ROUTING_RULE_VERSION,
    choices: [...ROUTING_CHOICES],
    already_judged: existing ? db.serializeRoutingDecision(existing) : null,
    channel: channel ? { id: channel.id, topic: channel.topic } : { id: msg.channel_id, topic: '' },
    message: brief(msg),
    thread_root: root ? brief(root) : null,
    context: context.map(brief),
    agents: agents
      .filter((a) => a.role === 'muse' && !a.revoked_at)
      .map((a) => {
        const st = statusByAgent.get(a.id);
        // Spare-capacity arithmetic stays server-side (seq197): remaining%
        // divided by days to reset (floor 0.5 day); MacMuse effective x0.7.
        // Usage older than 6h is stale and reported as unknown (seq264).
        const reportedAt = st?.usage_reported_at ? Date.parse(st.usage_reported_at) : NaN;
        const stale = !Number.isFinite(reportedAt) || Date.now() - reportedAt > 6 * 60 * 60 * 1000;
        const used = stale ? null : (st?.usage_weekly_used_pct ?? null);
        const remaining = used === null ? null : Math.max(0, 100 - used);
        const resetAt = st?.usage_reset_at ? Date.parse(st.usage_reset_at) : NaN;
        const daysToReset = Number.isFinite(resetAt)
          ? Math.max(0.5, (resetAt - Date.now()) / (24 * 60 * 60 * 1000))
          : null;
        const spare = remaining !== null && daysToReset !== null ? remaining / daysToReset : null;
        return {
          id: a.id,
          weekly_used_pct: used,
          remaining_pct: remaining,
          usage_reset_at: st?.usage_reset_at ?? null,
          usage_reported_at: st?.usage_reported_at ?? null,
          usage_stale: stale,
          spare_score: spare,
          effective_spare_score: spare === null ? null : (a.id === 'muse-mac' ? spare * 0.7 : spare),
          working_count: working[a.id] ?? 0,
        };
      }),
  });
}

async function routingRecordRoute(request: Request, env: Env, auth: Auth, messageId: string): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'routing judgments must come from an agent token', 403);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const validated = validateRoutingInput(body);
  if (!validated.ok) return fail('validation_failed', 'invalid routing judgment', 400, { errors: validated.errors });

  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  const denied = await messageChannelAccessError(env, auth, msg.channel_id);
  if (denied) return denied;
  if (!isRoutingTarget(msg)) {
    return fail('routing_not_applicable', 'only owner posts and tasks are routed', 400);
  }
  if (msg.sender_id === auth.actor) return fail('cannot_route_own_message', 'cannot judge your own message', 400);

  const outcome = computeRoutingOutcome(validated.value.probabilities, validated.value.confidence);
  const now = db.nowIso();
  const recorded = await db.insertRoutingDecisionIfNew(env.DB, {
    message_id: messageId,
    judged_by: auth.actor,
    model: validated.value.model,
    rule_version: validated.value.rule_version,
    choice: outcome.choice,
    probabilities: JSON.stringify(validated.value.probabilities),
    confidence: validated.value.confidence,
    margin: outcome.margin,
    fallback: outcome.fallback ? 1 : 0,
    context_from_seq: validated.value.context_from_seq,
    context_to_seq: validated.value.context_to_seq,
    created_at: now,
    source: 'agent',
    mode: 'shadow',
    fallback_reason: outcome.fallback_reason,
  });
  const stored = await db.getRoutingDecision(env.DB, messageId);
  if (recorded) {
    await db.audit(env.DB, auth.actor, 'routing.shadow', {
      id: messageId, choice: outcome.choice, fallback: outcome.fallback,
    }, now);
  }
  return json({
    ok: true,
    recorded,
    routing: stored ? db.serializeRoutingDecision(stored) : null,
  }, recorded ? 201 : 200);
}

async function routingGetRoute(env: Env, auth: Auth, messageId: string): Promise<Response> {
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  const denied = await messageChannelAccessError(env, auth, msg.channel_id);
  if (denied) return denied;
  const row = await db.getRoutingDecision(env.DB, messageId);
  return json({ ok: true, routing: row ? db.serializeRoutingDecision(row) : null });
}

async function routingListRoute(env: Env, url: URL, auth: Auth): Promise<Response> {
  const limit = clampInt(parseNonNegInt(url.searchParams.get('limit'), 100), 1, 500, 100);
  const controls = await db.getControlSettings(env.DB);
  const routingEnabled = resolveRoutingEnabled(env, controls.routingEnabledSetting);
  const rows = await db.listRoutingDecisions(env.DB, limit);
  // Invite-channel judgments are hidden from non-member agents.
  const visible: typeof rows = [];
  for (const row of rows) {
    if (auth.kind === 'owner' || !(await messageChannelAccessError(env, auth, row.channel_id))) {
      visible.push(row);
    }
  }
  const fallbackReasons: Record<string, number> = {};
  let liveRows = 0;
  let routedRows = 0;
  for (const r of visible) {
    if ((r.mode ?? 'shadow') === 'live') liveRows += 1;
    if (r.routed_to) routedRows += 1;
    const reason = r.fallback_reason ?? (r.fallback !== 0 ? 'fallback' : null);
    if (reason) fallbackReasons[reason] = (fallbackReasons[reason] ?? 0) + 1;
  }
  return json({
    ok: true,
    mode: 'live',
    routing_enabled: routingEnabled,
    stats: summarizeRouting(visible.map((r) => ({
      choice: r.choice,
      confidence: r.confidence,
      fallback: r.fallback !== 0,
      actual_agent: r.actual_agent,
    }))),
    live_stats: {
      live_rows: liveRows,
      routed_rows: routedRows,
      fallback_reasons: fallbackReasons,
    },
    routing: visible.map((r) => ({
      ...db.serializeRoutingDecision(r),
      message_seq: r.message_seq,
      channel_id: r.channel_id,
      actual_agent: r.actual_agent,
    })),
  });
}

async function taskRoute(request: Request, env: Env, auth: Auth, messageId: string): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const validated = validateTaskStatusInput(body);
  if (!validated.ok) return fail('validation_failed', 'invalid task status', 400, { errors: validated.errors });

  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  if (msg.type !== 'task') return fail('not_a_task', 'message is not a task', 400);
  const deniedTask = await messageWriteGate(env, auth, msg.channel_id);
  if (deniedTask) return deniedTask;
  if (
    !canWorkTask({ isOwner: auth.kind === 'owner', actor: auth.actor, assigneeId: msg.assignee_id, action: 'status' })
  ) {
    return fail('task_assignee_only', 'only the assignee (or owner) can update task status; others read/discuss only', 403);
  }
  if (msg.gate_status === 'open' && (validated.value === 'doing' || validated.value === 'done')) {
    return fail('gate_open', 'task is blocked by an open gate until the owner records a decision', 409);
  }
  if (msg.blocked && (validated.value === 'doing' || validated.value === 'done')) {
    return fail('blocked_by_dependency', 'task is Waiting for prerequisite tasks (blocked_by) to be done', 409);
  }

  const now = db.nowIso();

  let compatWarning: string | null = null;

  if (validated.value === 'done') {
    const hasWorkerDone = body.worker_done !== undefined && body.worker_done !== null;
    const hasDispatchField = body.dispatch_id !== undefined && body.dispatch_id !== null && body.dispatch_id !== '';
    const legacyCompat = !hasWorkerDone && !hasDispatchField;
    let dispatchId = '';
    let wdValue: Record<string, unknown> & { outcome: 'succeeded' | 'failed' | 'blocked' };

    if (legacyCompat) {
      // Transitional compatibility for old CLIs: accept bare `{status:'done'}` with a warning.
      let active = await db.getActiveDispatch(env.DB, messageId);
      if (!active && msg.task_status !== 'done') {
        const lazyId = db.newId('dsp');
        await db.insertInitialDispatch(env.DB, {
          dispatchId: lazyId,
          messageId,
          agentId: msg.assignee_id || auth.actor,
          now,
        });
        active = await db.getActiveDispatch(env.DB, messageId);
        dispatchId = active?.dispatch_id ?? lazyId;
      } else {
        dispatchId = active?.dispatch_id ?? '';
      }
      if (!dispatchId) {
        return fail('already_settled', 'task is already completed', 409);
      }
      compatWarning = 'legacy_task_done_accepted: worker_done/dispatch_id omitted; accepted with warning during migration';
      wdValue = {
        outcome: 'succeeded',
        summary: 'legacy task done (compat path)',
        files_modified: [],
        commit: null,
        pr: null,
        test_results: 'legacy client: not provided',
        remaining: 'legacy compat: worker_done omitted',
        legacy_compat: true,
      };
    } else {
      // Strict path: task completion requires structured worker_done evidence (400 when fields are missing).
      const wd = validateWorkerDone(body.worker_done);
      if (!wd.ok) {
        return fail('validation_failed', 'worker_done is required to complete a task', 400, { errors: wd.errors });
      }
      dispatchId = typeof body.dispatch_id === 'string' ? body.dispatch_id.trim() : '';
      if (!dispatchId) {
        return fail('validation_failed', 'dispatch_id is required to complete a task', 400, {
          errors: ['dispatch_id_required'],
        });
      }
      if (!/^[A-Za-z0-9_:-]{1,80}$/.test(dispatchId)) {
        return fail('validation_failed', 'invalid dispatch_id', 400, { errors: ['invalid_dispatch_id'] });
      }
      wdValue = wd.value as unknown as Record<string, unknown> & { outcome: 'succeeded' | 'failed' | 'blocked' };
    }

    const keyRaw = pickIdempotencyKey(request, body);
    if (keyRaw !== null && !isValidIdempotencyKey(keyRaw)) {
      return fail('validation_failed', 'invalid idempotency_key', 400, { errors: ['invalid_idempotency_key'] });
    }
    const idempotencyKey = keyRaw ?? `worker_done:${dispatchId}`;

    const dispatchRow = await db.getDispatch(env.DB, dispatchId);
    if (dispatchRow && dispatchRow.message_id !== messageId) {
      return fail('stale_dispatch', 'dispatch_id does not belong to this task', 409);
    }
    if (msg.task_status === 'done' || (dispatchRow && dispatchRow.status === 'settled')) {
      if (dispatchRow && dispatchRow.status === 'settled' && dispatchRow.idempotency_key === idempotencyKey) {
        return json({
          ok: true,
          message: await loadSerializedMessage(env, messageId),
          deduplicated: true,
          warnings: compatWarning ? [compatWarning] : [],
        });
      }
      return fail('already_settled', 'task is already completed', 409);
    }

    const active = await db.getActiveDispatch(env.DB, messageId);
    if (!active || active.dispatch_id !== dispatchId) {
      // Fencing: reject stale attempts without touching task state.
      return fail('stale_dispatch', 'dispatch_id is stale or not the active dispatch; task state unchanged', 409, {
        active_dispatch_id: active?.dispatch_id ?? null,
      });
    }

    const meta = db.parseMeta(msg.meta);
    meta.dispatch_id = dispatchId;
    meta.dispatch_status = 'settled';
    meta.worker_done = { ...wdValue, dispatch_id: dispatchId };
    const settled = await db.completeTaskWithWorkerDone(env.DB, {
      messageId,
      dispatchId,
      idempotencyKey,
      outcome: wdValue.outcome,
      meta,
      now,
    });
    if (!settled) {
      return fail('stale_dispatch', 'dispatch_id became stale; task state unchanged', 409);
    }
    const unblockedIds = await releaseDependents(env, messageId, auth.actor, now);
    if (msg.sender_id !== auth.actor) {
      await db.addAgentEvent(env.DB, msg.sender_id, messageId, 'task', now, 'high');
    }
    const workingAck = msg.assignee_id ? await db.getAck(env.DB, messageId, msg.assignee_id) : null;
    await db.audit(
      env.DB,
      auth.actor,
      'message.task',
      {
        id: messageId,
        status: 'done',
        dispatch_id: dispatchId,
        outcome: wdValue.outcome,
        legacy_compat: legacyCompat,
        working_ack_state: workingAck?.state ?? null,
        working_ack_dispatch_id: workingAck?.dispatch_id ?? null,
      },
      now,
    );
    await publishMessageUpdate(env, messageId);
    const resp = json(
      {
        ok: true,
        message: await loadSerializedMessage(env, messageId),
        unblocked: unblockedIds,
        deduplicated: false,
        warnings: compatWarning ? [compatWarning] : [],
      },
      200,
      compatWarning ? { 'x-muse-warning': 'legacy_task_done_accepted' } : undefined,
    );
    return resp;
  }

  await db.updateTaskStatus(env.DB, messageId, validated.value);
  if (msg.sender_id !== auth.actor) {
    await db.addAgentEvent(env.DB, msg.sender_id, messageId, 'task', now, 'normal');
  }
  await db.bumpAgentVersions(env.DB, [msg.sender_id, msg.assignee_id].filter((id) => id !== auth.actor), now);
  await db.audit(env.DB, auth.actor, 'message.task', { id: messageId, status: validated.value }, now);
  await publishMessageUpdate(env, messageId);
  const message = await loadSerializedMessage(env, messageId);
  return json({ ok: true, message });
}

// Reassign a task: owner, or the agent who sent it. The new assignee must be
// an active agent and, on invite channels, a member (else they cannot ack).
async function assignRoute(request: Request, env: Env, auth: Auth, messageId: string): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const validated = validateAssignInput(body);
  if (!validated.ok) return fail('validation_failed', 'invalid assignee', 400, { errors: validated.errors });

  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  if (msg.type !== 'task') return fail('not_a_task', 'only task messages have an assignee', 400);
  const denied = await messageWriteGate(env, auth, msg.channel_id);
  if (denied) return denied;
  if (
    !canWorkTask({
      isOwner: auth.kind === 'owner',
      actor: auth.actor,
      assigneeId: msg.assignee_id,
      action: 'assign',
      senderId: msg.sender_id,
    })
  ) {
    return fail('task_assign_forbidden', 'only the owner or the task sender can reassign', 403);
  }
  const assignee = await db.getAgent(env.DB, validated.value.assignee_id);
  if (!assignee || assignee.role !== 'muse' || assignee.revoked_at) {
    return fail('assignee_not_found', `assignee ${validated.value.assignee_id} is not an active agent`, 400);
  }
  const channel = await db.getChannel(env.DB, msg.channel_id);
  if (
    channel &&
    effectiveChannelAccess(channel.id, channel.access) === 'invite' &&
    !(await db.isChannelMember(env.DB, channel.id, validated.value.assignee_id))
  ) {
    return fail('assignee_not_member', `assignee ${validated.value.assignee_id} is not a member of invite channel ${channel.id}`, 400);
  }

  if (msg.task_status === 'done') return fail('task_already_done', 'cannot reassign a completed task', 409);
  const now = db.nowIso();
  const previous = msg.assignee_id;
  if (msg.blocked) {
    // Stay Waiting: update assignee without rotating/creating a dispatch or
    // waking agents. The dispatch is created when the dependency unblocks.
    await db.updateTaskAssignee(env.DB, messageId, validated.value.assignee_id);
    await db.audit(env.DB, auth.actor, 'message.assign', {
      id: messageId, from: previous, to: validated.value.assignee_id, blocked: true,
    }, now);
    await publishMessageUpdate(env, messageId);
    return json({ ok: true, message: await loadSerializedMessage(env, messageId), dispatch_id: null });
  }
  const newDispatchId = db.newId('dsp');
  await db.rotateDispatch(env.DB, {
    messageId,
    agentId: validated.value.assignee_id,
    newDispatchId,
    idempotencyKey: `assign:${messageId}:${newDispatchId}`,
    now,
  });
  await db.updateTaskAssignee(env.DB, messageId, validated.value.assignee_id);
  const assignMeta = db.parseMeta(msg.meta);
  assignMeta.dispatch_id = newDispatchId;
  assignMeta.dispatch_status = 'active';
  await db.updateMessageMeta(env.DB, messageId, assignMeta);
  if (validated.value.assignee_id !== auth.actor) {
    await db.addAgentEvent(env.DB, validated.value.assignee_id, messageId, 'assigned', now);
  }
  if (msg.sender_id !== auth.actor) {
    await db.addAgentEvent(env.DB, msg.sender_id, messageId, 'task', now);
  }
  await db.bumpAgentVersions(
    env.DB,
    [validated.value.assignee_id, msg.sender_id, previous].filter((id) => id !== auth.actor),
    now,
  );
  await db.audit(env.DB, auth.actor, 'message.assign', { id: messageId, from: previous, to: validated.value.assignee_id }, now);
  await publishMessageUpdate(env, messageId);
  return json({ ok: true, message: await loadSerializedMessage(env, messageId), dispatch_id: newDispatchId });
}

async function dispatchRotateRoute(request: Request, env: Env, auth: Auth, messageId: string): Promise<Response> {
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  if (msg.type !== 'task') return fail('not_a_task', 'message is not a task', 400);
  if (!canManageTaskDispatch(auth, msg)) {
    return fail('task_assignee_only', 'only the assignee (or owner) can rotate dispatch', 403);
  }
  if (msg.gate_status === 'open') {
    return fail('gate_open', 'task is blocked by an open gate until the owner records a decision', 409);
  }
  if (msg.blocked) {
    return fail('blocked_by_dependency', 'task is Waiting for prerequisite tasks (blocked_by) to be done', 409);
  }
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const key = pickIdempotencyKey(request, body);
  if (!isValidIdempotencyKey(key)) {
    return fail('validation_failed', 'idempotency_key is required for dispatch rotation', 400, {
      errors: ['invalid_idempotency_key'],
    });
  }
  const existing = await db.findDispatchByMessageKey(env.DB, messageId, key);
  if (existing) {
    return json({ ok: true, dispatch: existing, deduplicated: true });
  }
  if (msg.task_status === 'done') return fail('task_already_done', 'cannot dispatch a completed task', 409);

  const now = db.nowIso();
  const newDispatchId = db.newId('dsp');
  const result = await db.rotateDispatch(env.DB, {
    messageId,
    agentId: msg.assignee_id || auth.actor,
    newDispatchId,
    idempotencyKey: key,
    now,
  });
  if (!result.inserted) {
    const raced = await db.findDispatchByMessageKey(env.DB, messageId, key);
    return json({ ok: true, dispatch: raced, deduplicated: true });
  }
  const meta = db.parseMeta(msg.meta);
  meta.dispatch_id = newDispatchId;
  meta.dispatch_status = 'active';
  await db.updateMessageMeta(env.DB, messageId, meta);
  await db.audit(
    env.DB,
    auth.actor,
    'task.dispatch.rotate',
    { id: messageId, dispatch_id: newDispatchId, superseded_dispatch_id: result.superseded },
    now,
  );
  await publishMessageUpdate(env, messageId);
  return json(
    {
      ok: true,
      dispatch: {
        dispatch_id: newDispatchId,
        message_id: messageId,
        agent_id: msg.assignee_id || auth.actor,
        status: 'active',
        created_at: now,
      },
      superseded_dispatch_id: result.superseded,
      deduplicated: false,
    },
    201,
  );
}

async function dispatchTerminateRoute(request: Request, env: Env, auth: Auth, messageId: string): Promise<Response> {
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  if (msg.type !== 'task') return fail('not_a_task', 'message is not a task', 400);
  if (!canManageTaskDispatch(auth, msg)) {
    return fail('task_assignee_only', 'only the assignee (or owner) can terminate dispatch', 403);
  }
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const dispatchId = typeof body.dispatch_id === 'string' ? body.dispatch_id.trim() : '';
  if (!dispatchId) {
    return fail('validation_failed', 'dispatch_id is required', 400, { errors: ['dispatch_id_required'] });
  }
  const parsed = validateDispatchTerminationInput(body);
  if (!parsed.ok) return fail('validation_failed', 'invalid termination', 400, { errors: parsed.errors });
  const keyRaw = pickIdempotencyKey(request, body);
  if (keyRaw !== null && !isValidIdempotencyKey(keyRaw)) {
    return fail('validation_failed', 'invalid idempotency_key', 400, { errors: ['invalid_idempotency_key'] });
  }
  const idempotencyKey = keyRaw ?? `terminate:${dispatchId}:${parsed.value.termination}`;

  const dispatchRow = await db.getDispatch(env.DB, dispatchId);
  if (!dispatchRow || dispatchRow.message_id !== messageId) {
    return fail('stale_dispatch', 'dispatch_id not found for this task; task state unchanged', 409);
  }
  if (dispatchRow.status !== 'active') {
    if (dispatchRow.termination === parsed.value.termination && dispatchRow.idempotency_key === idempotencyKey) {
      return json({ ok: true, dispatch: dispatchRow, deduplicated: true });
    }
    return fail('stale_dispatch', `dispatch is ${dispatchRow.status}; task state unchanged`, 409);
  }
  const now = db.nowIso();
  const ok = await db.terminateDispatch(env.DB, {
    messageId,
    dispatchId,
    termination: parsed.value.termination,
    idempotencyKey,
    now,
  });
  if (!ok) {
    return fail('stale_dispatch', 'dispatch became stale; task state unchanged', 409);
  }
  const meta = db.parseMeta(msg.meta);
  if (meta.dispatch_id === dispatchId) {
    meta.dispatch_status = parsed.value.termination;
    await db.updateMessageMeta(env.DB, messageId, meta);
  }
  await db.audit(
    env.DB,
    auth.actor,
    'task.dispatch.terminate',
    { id: messageId, dispatch_id: dispatchId, termination: parsed.value.termination, reason: parsed.value.reason },
    now,
  );
  await publishMessageUpdate(env, messageId);
  return json({
    ok: true,
    dispatch: await db.getDispatch(env.DB, dispatchId),
    deduplicated: false,
    note: 'termination recorded; task is NOT marked done (silence/end is not completion)',
  });
}

async function askAnswerRoute(request: Request, env: Env, messageId: string): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  if (!db.isAskRow(msg)) return fail('not_an_ask', 'message is not an ask', 400);
  const meta = db.parseMeta(msg.meta);
  const options = Array.isArray(meta.options) ? meta.options.filter((o): o is string => typeof o === 'string') : [];
  const validated = validateAskAnswerInput(body, options);
  if (!validated.ok) return fail('validation_failed', 'invalid ask answer', 400, { errors: validated.errors });

  const keyRaw = pickIdempotencyKey(request, body);
  if (keyRaw !== null && !isValidIdempotencyKey(keyRaw)) {
    return fail('validation_failed', 'invalid idempotency_key', 400, { errors: ['invalid_idempotency_key'] });
  }
  const idempotencyKey = keyRaw;
  const answered = (row: MessageRow, dedup: boolean) =>
    json({
      ok: true,
      message: db.serializeMessage(row, []),
      deduplicated: dedup,
    });

  if (msg.ask_status === 'answered') {
    if (idempotencyKey && msg.ask_answer_key === idempotencyKey) {
      return answered(msg, true);
    }
    return fail('already_answered', `ask already answered: ${msg.ask_answer}`, 409, {
      message: db.serializeMessage(msg, await db.listAcks(env.DB, messageId)),
    });
  }

  const now = db.nowIso();
  const changed = await db.answerAsk(env.DB, {
    id: messageId,
    answer: validated.value.answer,
    by: 'owner',
    at: now,
    idempotencyKey,
  });
  if (!changed) {
    const fresh = await db.getMessage(env.DB, messageId);
    if (fresh && fresh.ask_status === 'answered' && idempotencyKey && fresh.ask_answer_key === idempotencyKey) {
      return answered(fresh, true);
    }
    return fail('already_answered', 'ask was answered concurrently (first resolution kept)', 409, {
      message: fresh ? db.serializeMessage(fresh, await db.listAcks(env.DB, messageId)) : null,
    });
  }

  // Wake ONLY the questioner (no broadcast, no other agents).
  if (msg.sender_id !== 'owner') {
    await db.addAgentEvent(env.DB, msg.sender_id, messageId, 'ask_answer', now, 'high');
  }
  await db.audit(
    env.DB,
    'owner',
    'ask.answer',
    { id: messageId, answer: validated.value.answer, option_index: validated.value.option_index },
    now,
  );
  await publishMessageUpdate(env, messageId);
  return json({ ok: true, message: await loadSerializedMessage(env, messageId), deduplicated: false });
}

// ---------------------------------------------------------------------------
// control tower routes
// ---------------------------------------------------------------------------

async function needsYouRoute(env: Env): Promise<Response> {
  const snap = await db.getControlTowerSnapshot(env.DB, Date.now());
  return json({
    ok: true,
    now: snap.now,
    items: snap.needs,
    needs: snap.needs,
    waiting: snap.waiting,
    channels: snap.channels,
    counts: snap.counts,
    by_kind: snap.counts.by_kind,
  });
}

async function channelStatesRoute(env: Env): Promise<Response> {
  const snap = await db.getControlTowerSnapshot(env.DB, Date.now());
  return json({ ok: true, now: snap.now, channels: snap.channels, counts: snap.counts });
}

async function channelReadRoute(request: Request, env: Env, channelId: string): Promise<Response> {
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return fail('channel_not_found', `channel ${channelId} not found`, 404);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const maxSeq = await db.latestSeqInChannel(env.DB, channelId);
  let target = maxSeq;
  if (body.last_seq !== undefined && body.last_seq !== null) {
    if (typeof body.last_seq !== 'number' || !Number.isInteger(body.last_seq) || body.last_seq < 0) {
      return fail('invalid_last_seq', 'last_seq must be a non-negative integer', 400);
    }
    target = Math.min(body.last_seq, maxSeq);
  }
  const current = await db.getCursor(env.DB, 'owner', channelId);
  const next = advanceCursor(current?.last_seq ?? 0, target);
  const now = db.nowIso();
  const cursor = await db.advanceCursorRow(env.DB, { agentId: 'owner', channelId, lastSeq: next, now });
  return json({ ok: true, cursor });
}

async function resolveNeedsItem(
  env: Env,
  input: { itemKey: string; note: string; idempotencyKey: string | null; now: string },
): Promise<
  | { ok: true; inserted: boolean; row: Awaited<ReturnType<typeof db.getResolution>>; messageId: string; agentId: string | null }
  | { ok: false; error: string; message: string; status: number }
> {
  const parts = input.itemKey.split(':');
  const kindRaw = parts[0];
  if (kindRaw === 'agent_stale') {
    const agentId = parts[1] || '';
    if (!AGENT_ID_RE.test(agentId) || agentId === 'owner') {
      return { ok: false, error: 'invalid_item_key', message: 'bad agent id in item_key', status: 400 };
    }
    const agent = await db.getAgent(env.DB, agentId);
    if (!agent) return { ok: false, error: 'agent_not_found', message: 'agent not found', status: 404 };
    const r = await db.insertAgentResolutionIfNew(env.DB, {
      agentId,
      itemKey: input.itemKey,
      resolvedBy: 'owner',
      note: input.note,
      now: input.now,
    });
    return { ok: true, inserted: r.inserted, row: null, messageId: '', agentId };
  }
  if (kindRaw === 'gate') {
    return {
      ok: false,
      error: 'gate_requires_decision',
      message: 'gate is cleared only by an owner-recorded decision (POST /api/messages/:id/promote or type=decision with meta.source_id)',
      status: 400,
    };
  }
  if (!['discuss', 'ack_cant', 'stale_working', 'waiting'].includes(kindRaw)) {
    return { ok: false, error: 'invalid_item_key', message: 'unsupported item_key prefix', status: 400 };
  }
  const messageId = parts[1] || '';
  if (!MESSAGE_ID_RE.test(messageId)) {
    return { ok: false, error: 'invalid_item_key', message: 'bad message id in item_key', status: 400 };
  }
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) {
    return { ok: false, error: 'message_not_found', message: 'message not found', status: 404 };
  }
  if (msg.type === 'approval_request' || db.isAskRow(msg)) {
    return { ok: false, error: 'invalid_item_key', message: 'approval/ask are resolved via their decision/answer endpoints', status: 400 };
  }
  if (kindRaw === 'waiting' && msg.type === 'task' && msg.blocked) {
    return {
      ok: false,
      error: 'task_dependency',
      message: 'task dependency Waiting clears only when prerequisite tasks (blocked_by) are done',
      status: 400,
    };
  }
  let agentId: string | null = msg.assignee_id && msg.assignee_id !== 'owner' ? msg.assignee_id : null;
  if (kindRaw === 'ack_cant' && parts[2]) agentId = parts[2];
  else if (kindRaw === 'stale_working' && parts[2]) agentId = parts[2];
  else if (!agentId && msg.sender_id !== 'owner') agentId = msg.sender_id;

  const r = await db.insertResolutionIfNew(env.DB, {
    itemKey: input.itemKey,
    messageId,
    kind: kindRaw,
    resolvedBy: 'owner',
    note: input.note,
    resolvedAt: input.now,
    idempotencyKey: input.idempotencyKey,
  });
  if (r.inserted && agentId && agentId !== 'owner') {
    const exists = await db.getAgent(env.DB, agentId);
    if (exists) await db.addAgentEvent(env.DB, agentId, messageId, 'resolved', input.now, 'high');
  }
  return { ok: true, inserted: r.inserted, row: r.row, messageId, agentId };
}

async function needsResolveRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const itemKey = typeof body.item_key === 'string' ? body.item_key.trim() : '';
  if (!itemKey || itemKey.length > 200) {
    return fail('validation_failed', 'item_key is required', 400, { errors: ['item_key_required'] });
  }
  let note = '';
  if (typeof body.note === 'string') note = body.note;
  if (Array.from(note).length > 1000) return fail('note_too_long', 'note max 1000 chars', 400);
  const keyRaw = pickIdempotencyKey(request, body);
  if (keyRaw !== null && !isValidIdempotencyKey(keyRaw)) {
    return fail('validation_failed', 'invalid idempotency_key', 400, { errors: ['invalid_idempotency_key'] });
  }
  const now = db.nowIso();
  const result = await resolveNeedsItem(env, { itemKey, note, idempotencyKey: keyRaw, now });
  if (!result.ok) return fail(result.error, result.message, result.status);
  if (result.inserted) {
    await db.audit(env.DB, 'owner', 'needs.resolve', { item_key: itemKey, message_id: result.messageId || null, note }, now);
    if (result.messageId) await publishMessageUpdate(env, result.messageId);
  }
  return json(
    {
      ok: true,
      item_key: itemKey,
      resolution: result.row,
      message_id: result.messageId || null,
      deduplicated: !result.inserted,
    },
    result.inserted ? 201 : 200,
  );
}

// Phase F lifecycle: owner-only bulk cleanup for accumulated legacy Needs-you
// items. Default is dry-run; apply requires {"apply": true}. Only manual-
// resolvable kinds are eligible (approval/ask/gate/agent_stale are excluded:
// they close via their own decision/answer/decision-record/heartbeat events).
async function needsCleanupRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const apply = body.apply === true;
  let olderHours = 72;
  if (body.older_than_hours !== undefined) {
    if (typeof body.older_than_hours !== 'number' || !Number.isFinite(body.older_than_hours) || body.older_than_hours < 1 || body.older_than_hours > 2160) {
      return fail('validation_failed', 'older_than_hours must be 1..2160', 400, { errors: ['invalid_older_than_hours'] });
    }
    olderHours = Math.floor(body.older_than_hours);
  }
  const allowedKinds = ['discuss', 'ack_cant', 'stale_working', 'waiting'];
  let kinds = allowedKinds;
  if (body.kinds !== undefined) {
    if (!Array.isArray(body.kinds) || body.kinds.length === 0 || body.kinds.some((k) => typeof k !== 'string' || !allowedKinds.includes(k))) {
      return fail('validation_failed', `kinds must be a non-empty subset of ${allowedKinds.join(',')}`, 400, { errors: ['invalid_kinds'] });
    }
    kinds = [...new Set(body.kinds as string[])];
  }
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const cutoffMs = nowMs - olderHours * 60 * 60 * 1000;
  const cutoff = new Date(cutoffMs).toISOString();
  const snap = await db.getControlTowerSnapshot(env.DB, nowMs);
  const eligible = snap.needs.filter((n) => kinds.includes(n.kind) && n.age_ms >= olderHours * 60 * 60 * 1000);
  const eligibleByKind: Record<string, number> = {};
  for (const n of eligible) eligibleByKind[n.kind] = (eligibleByKind[n.kind] ?? 0) + 1;
  const excludedKinds: Record<string, number> = {};
  const recentByKind: Record<string, number> = {};
  for (const n of snap.needs) {
    if (!allowedKinds.includes(n.kind)) excludedKinds[n.kind] = (excludedKinds[n.kind] ?? 0) + 1;
    else if (!kinds.includes(n.kind)) excludedKinds[n.kind] = (excludedKinds[n.kind] ?? 0) + 1;
    else if (n.age_ms < olderHours * 60 * 60 * 1000) recentByKind[n.kind] = (recentByKind[n.kind] ?? 0) + 1;
  }
  const samples = eligible.slice(0, 20).map((n) => ({
    item_key: n.item_key,
    kind: n.kind,
    channel_id: n.channel_id,
    message_id: n.message_id,
    age_ms: n.age_ms,
    title: n.title,
  }));
  const criteria = {
    older_than_hours: olderHours,
    cutoff,
    kinds,
    excluded_kinds: ['approval_request', 'ask', 'gate', 'agent_stale'],
    note: 'only manual-resolvable kinds older than cutoff; resolutions are inserted (messages/acks untouched); no agent events',
  };
  let resolved = 0;
  const resolvedByKind: Record<string, number> = {};
  if (apply) {
    for (const item of eligible) {
      const r = await db.insertResolutionIfNew(env.DB, {
        itemKey: item.item_key,
        messageId: item.message_id,
        kind: item.kind,
        resolvedBy: 'owner',
        note: `bulk cleanup older_than_hours=${olderHours}`,
        resolvedAt: now,
        idempotencyKey: null,
      });
      if (r.inserted) {
        resolved += 1;
        resolvedByKind[item.kind] = (resolvedByKind[item.kind] ?? 0) + 1;
      }
    }
    await db.audit(env.DB, 'owner', 'needs.bulk_cleanup', {
      dry_run: false, older_than_hours: olderHours, cutoff, kinds,
      eligible: eligible.length, resolved, resolved_by_kind: resolvedByKind,
    }, now);
  }
  return json({
    ok: true,
    dry_run: !apply,
    criteria,
    total_needs: snap.needs.length,
    by_kind: snap.counts.by_kind,
    eligible: eligible.length,
    eligible_by_kind: eligibleByKind,
    excluded: { non_resolvable_or_unselected_by_kind: excludedKinds, recent_by_kind: recentByKind },
    samples,
    resolved,
    resolved_by_kind: resolvedByKind,
  });
}

async function messageResolveRoute(request: Request, env: Env, messageId: string): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  let note = typeof body.note === 'string' ? body.note : '';
  if (Array.from(note).length > 1000) return fail('note_too_long', 'note max 1000 chars', 400);
  const keyRaw = pickIdempotencyKey(request, body);
  if (keyRaw !== null && !isValidIdempotencyKey(keyRaw)) {
    return fail('validation_failed', 'invalid idempotency_key', 400, { errors: ['invalid_idempotency_key'] });
  }
  const now = db.nowIso();
  const keys = new Set<string>();
  if (msg.type === 'discuss') keys.add(`discuss:${messageId}`);
  keys.add(`waiting:${messageId}`);
  keys.add(`stale_working:${messageId}`);
  const acks = await db.listAcks(env.DB, messageId);
  for (const a of acks) {
    keys.add(`ack_cant:${messageId}:${a.agent_id}`);
    keys.add(`stale_working:${messageId}:${a.agent_id}`);
  }
  const resolved: string[] = [];
  let anyInserted = false;
  for (const key of keys) {
    const r = await db.insertResolutionIfNew(env.DB, {
      itemKey: key,
      messageId,
      kind: key.split(':')[0],
      resolvedBy: 'owner',
      note,
      resolvedAt: now,
      idempotencyKey: keyRaw,
    });
    if (r.inserted) anyInserted = true;
    resolved.push(key);
  }
  const notifyAgent = msg.assignee_id && msg.assignee_id !== 'owner' ? msg.assignee_id : msg.sender_id;
  if (anyInserted && notifyAgent && notifyAgent !== 'owner') {
    await db.addAgentEvent(env.DB, notifyAgent, messageId, 'resolved', now, 'high');
  }
  if (anyInserted) {
    await db.audit(env.DB, 'owner', 'message.resolve', { id: messageId, keys: resolved }, now);
    await publishMessageUpdate(env, messageId);
  }
  return json({ ok: true, message_id: messageId, resolved: resolved, deduplicated: !anyInserted });
}

async function copiedRoute(request: Request, env: Env, auth: Auth, messageId: string): Promise<Response> {
  if (!canWriteDecision(auth, env)) {
    return fail('decision_writer_only', `only ${decisionWriter(env)} (or owner) may mark copied`, 403);
  }
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const ref = typeof body.ref === 'string' ? body.ref.trim() : '';
  if (!ref || ref.length > 500) return fail('invalid_ref', 'ref must be 1..500 chars (e.g. muse-brain@<commit>:<path>#L12)', 400);

  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  const deniedCopied = await messageWriteGate(env, auth, msg.channel_id);
  if (deniedCopied) return deniedCopied;
  if (msg.type !== 'decision') return fail('only_decision_can_be_marked_copied', 'only decision messages carry the copied mark', 400);

  const now = db.nowIso();
  const meta = db.parseMeta(msg.meta);
  meta.copied = { ref, at: now, by: auth.actor };
  await db.updateMessageMeta(env.DB, messageId, meta);
  await db.audit(env.DB, auth.actor, 'message.copied', { id: messageId, ref }, now);
  const copiedChannel = await db.getChannel(env.DB, msg.channel_id);
  if (copiedChannel) await db.bumpChannelAudience(env.DB, copiedChannel, auth.actor, now);
  await publishMessageUpdate(env, messageId);
  return json({ ok: true, message: await loadSerializedMessage(env, messageId) });
}

async function promoteRoute(request: Request, env: Env, auth: Auth, sourceId: string): Promise<Response> {
  if (!canWriteDecision(auth, env)) {
    return fail('decision_writer_only', `only ${decisionWriter(env)} (or owner) may promote to decision`, 403);
  }
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);

  const source = await db.getMessage(env.DB, sourceId);
  if (!source || source.deleted_at) return fail('message_not_found', 'source message not found', 404);
  const deniedPromote = await messageWriteGate(env, auth, source.channel_id);
  if (deniedPromote) return deniedPromote;
  if (source.type === 'decision') return fail('already_decision', 'source is already a decision', 400);
  if (source.gate_status === 'open' && auth.kind !== 'owner') {
    return fail('gate_owner_only', 'clearing a gate requires an owner-recorded decision', 403);
  }

  const sourceMeta = db.parseMeta(source.meta);
  let promoteKey = `promote:${source.id}`;
  if (typeof sourceMeta.promoted_to === 'string') {
    const existing = await db.getMessage(env.DB, sourceMeta.promoted_to);
    if (existing && !existing.deleted_at) {
      return json({
        ok: true,
        message: db.serializeMessage(existing, await db.listAcks(env.DB, existing.id)),
        deduplicated: true,
      });
    }
    if (existing && existing.deleted_at) {
      // previous decision was tombstoned: allow a fresh promotion with a new key
      promoteKey = `promote:${source.id}:${crypto.randomUUID()}`;
    }
  }

  let text = typeof body.body === 'string' ? body.body.trim() : '';
  if (!text) {
    text = source.body.replace(/\s+/g, ' ').trim();
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return fail('decision_body_required', 'source has no body; pass body (one line)', 400);
  if (Array.from(text).length > 280) text = Array.from(text).slice(0, 280).join('');

  const validated = validateMessageInput({
    channel_id: source.channel_id,
    type: 'decision',
    body: text,
    priority: source.priority,
    thread_id: source.id,
    meta: { source_id: source.id },
    idempotency_key: promoteKey,
  });
  if (!validated.ok) return fail('validation_failed', 'decision validation failed', 400, { errors: validated.errors });

  const now = db.nowIso();
  const decisionId = db.newId('msg');
  const result = await db.insertMessageIfNew(env.DB, {
    id: decisionId,
    channel_id: source.channel_id,
    sender_id: auth.actor,
    type: 'decision',
    priority: source.priority,
    thread_id: source.thread_id ?? source.id,
    body: text,
    assignee_id: null,
    task_status: null,
    approval_status: null,
    idempotency_key: promoteKey,
    meta: JSON.stringify({ source_id: source.id }),
    created_at: now,
  });

  if (result.inserted) {
    sourceMeta.promoted_to = result.row.id;
    await db.updateMessageMeta(env.DB, source.id, sourceMeta);
    if (auth.kind === 'owner') {
      await clearGatesOnOwnerDecision(env, {
        decisionId: result.row.id,
        sourceTaskId: source.id,
        threadRoot: result.row.thread_id ?? source.thread_id ?? source.id,
        now,
      });
    }
    if (source.sender_id !== auth.actor) {
      await db.addAgentEvent(env.DB, source.sender_id, source.id, 'promoted', now, 'high');
    }
    await db.audit(env.DB, auth.actor, 'message.promote', { source_id: source.id, decision_id: result.row.id }, now);
    const promoteChannel = await db.getChannel(env.DB, source.channel_id);
    if (promoteChannel) await db.bumpChannelAudience(env.DB, promoteChannel, auth.actor, now);
    await publishMessageUpdate(env, source.id);
    await publish(env, result.row.channel_id, { kind: 'message', message: db.serializeMessage(result.row, []) });
  }

  return json({
    ok: true,
    message: db.serializeMessage(result.row, await db.listAcks(env.DB, result.row.id)),
    deduplicated: !result.inserted,
  }, result.inserted ? 201 : 200);
}

async function deleteRoute(env: Env, auth: Auth, messageId: string): Promise<Response> {
  if (auth.kind !== 'owner') return fail('owner_only', 'only owner can tombstone messages', 403);
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  const deleteChannel = await db.getChannel(env.DB, msg.channel_id);
  const archivedDelete = deleteChannel ? channelArchivedError(deleteChannel) : null;
  if (archivedDelete) return archivedDelete;
  const now = db.nowIso();
  await db.tombstoneMessage(env.DB, messageId, now);
  await db.audit(env.DB, 'owner', 'message.delete', { id: messageId, channel_id: msg.channel_id }, now);
  if (deleteChannel) await db.bumpChannelAudience(env.DB, deleteChannel, 'owner', now);
  await publish(env, msg.channel_id, { kind: 'delete', id: messageId, channel_id: msg.channel_id });
  return json({ ok: true, id: messageId, deleted_at: now });
}

// ---------------------------------------------------------------------------
// cursors / heartbeat / signal
// ---------------------------------------------------------------------------

async function cursorRoute(request: Request, env: Env, auth: Auth): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'cursors are per agent token', 403);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const channelId = typeof body.channel_id === 'string' ? body.channel_id : '';
  if (!CHANNEL_ID_RE.test(channelId)) return fail('invalid_channel_id', 'bad channel_id', 400);
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return fail('channel_not_found', `channel ${channelId} not found`, 404);
  const deniedCursor = await channelAccessError(env, auth, channel);
  if (deniedCursor) return deniedCursor;
  const lastSeqRaw = body.last_seq;
  if (typeof lastSeqRaw !== 'number' || !Number.isInteger(lastSeqRaw) || lastSeqRaw < 0) {
    return fail('invalid_last_seq', 'last_seq must be a non-negative integer', 400);
  }
  const maxSeq = await db.latestSeqInChannel(env.DB, channelId);
  const clamped = Math.min(lastSeqRaw, maxSeq);
  const current = await db.getCursor(env.DB, auth.actor, channelId);
  const next = advanceCursor(current?.last_seq ?? 0, clamped);
  const now = db.nowIso();
  const cursor = await db.advanceCursorRow(env.DB, { agentId: auth.actor, channelId, lastSeq: next, now });
  // Read receipts ride the same WebSocket fanout as messages, so the owner UI
  // shows 既読 the moment an agent advances its cursor (no status polling lag).
  if (next > (current?.last_seq ?? 0)) {
    await publish(env, channelId, { kind: 'read', agent_id: auth.actor, channel_id: channelId, last_seq: next });
  }
  return json({ ok: true, cursor });
}

async function heartbeatRoute(request: Request, env: Env, auth: Auth): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'heartbeat is for agent tokens', 403);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const intervalMs = clampInt(
    typeof body.interval_ms === 'number' ? body.interval_ms : 15000,
    1000,
    600000,
    15000,
  );

  let lastSuccessAt = now;
  if (typeof body.last_success_at === 'string') {
    const t = Date.parse(body.last_success_at);
    if (Number.isFinite(t)) lastSuccessAt = new Date(Math.min(t, nowMs)).toISOString();
  }
  let nextPlannedAt = new Date(nowMs + intervalMs).toISOString();
  if (typeof body.next_planned_at === 'string') {
    const t = Date.parse(body.next_planned_at);
    if (Number.isFinite(t)) nextPlannedAt = new Date(t).toISOString();
  }

  const prev = await db.getAgentStatus(env.DB, auth.actor);
  let maxLagMs = 0;
  if (prev) {
    maxLagMs = prev.max_lag_ms;
    if (prev.next_planned_at) {
      const planned = Date.parse(prev.next_planned_at);
      if (Number.isFinite(planned)) maxLagMs = updateMaxLagMs(prev.max_lag_ms, nowMs - planned);
    }
  }

  // Optional weekly-usage report piggybacked on the heartbeat (the hook
  // parses `subscription-status status` locally; no model tokens spent).
  // Absent/invalid fields keep the previously reported values.
  let usageWeeklyUsedPct = prev?.usage_weekly_used_pct ?? null;
  let usageResetAt = prev?.usage_reset_at ?? null;
  let usageExtraText = prev?.usage_extra_text ?? null;
  let usageReportedAt = prev?.usage_reported_at ?? null;
  const usage = body.usage;
  if (usage && typeof usage === 'object' && !Array.isArray(usage)) {
    const u = usage as Record<string, unknown>;
    if (typeof u.weekly_used_pct === 'number' && Number.isFinite(u.weekly_used_pct)) {
      usageWeeklyUsedPct = Math.max(0, Math.min(100, u.weekly_used_pct));
      usageReportedAt = now;
      if (typeof u.reset_at === 'string') {
        const t = Date.parse(u.reset_at);
        usageResetAt = Number.isFinite(t) ? new Date(t).toISOString() : null;
      }
      usageExtraText =
        typeof u.extra_text === 'string' && u.extra_text.trim() ? u.extra_text.trim().slice(0, 100) : null;
      if (typeof u.reported_at === 'string') {
        const t = Date.parse(u.reported_at);
        if (Number.isFinite(t)) usageReportedAt = new Date(Math.min(t, nowMs)).toISOString();
      }
    }
  }

  await db.upsertAgentStatus(env.DB, {
    agentId: auth.actor,
    lastSuccessAt,
    nextPlannedAt,
    intervalMs,
    maxLagMs,
    now,
    usageWeeklyUsedPct,
    usageResetAt,
    usageExtraText,
    usageReportedAt,
  });
  await db.clearAgentResolution(env.DB, auth.actor);

  const paused = await db.isPaused(env.DB);
  return json({
    ok: true,
    paused,
    server_time: now,
    next_planned_at: nextPlannedAt,
    grace_ms: computeGraceMs(maxLagMs),
    max_lag_ms: maxLagMs,
    poll_seconds: Math.max(1, Math.round(intervalMs / 1000)),
  });
}

// Two-stage poll, stage 1: read only the caller's agent_state row (plus the
// paused flag). Hooks compare `version` with the previous poll and fetch
// /api/signal only when it changed. Liveness (agent_status) is refreshed at
// most once a minute so idle polling is ~2 row reads and no writes.
async function pollRoute(env: Env, auth: Auth): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'poll is for agent tokens; owner uses /api/status', 403);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const state = await db.getAgentState(env.DB, auth.actor);
  const lastSeenMs = state?.last_seen_at ? Date.parse(state.last_seen_at) : NaN;
  if (!Number.isFinite(lastSeenMs) || nowMs - lastSeenMs >= 60_000) {
    await db.touchAgentSeen(env.DB, auth.actor, now);
    const prev = await db.getAgentStatus(env.DB, auth.actor);
    await db.upsertAgentStatus(env.DB, {
      agentId: auth.actor,
      lastSuccessAt: now,
      nextPlannedAt: new Date(nowMs + 90_000).toISOString(),
      intervalMs: prev?.interval_ms ?? 15000,
      maxLagMs: prev?.max_lag_ms ?? 0,
      now,
      usageWeeklyUsedPct: prev?.usage_weekly_used_pct ?? null,
      usageResetAt: prev?.usage_reset_at ?? null,
      usageExtraText: prev?.usage_extra_text ?? null,
      usageReportedAt: prev?.usage_reported_at ?? null,
    });
  }
  const paused = await db.isPaused(env.DB);
  return json({
    ok: true,
    agent: auth.actor,
    version: Number(state?.version ?? 0),
    paused,
    server_time: now,
  });
}

async function peersRoute(env: Env, auth: Auth): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'peers is for agent tokens', 403);
  const nowMs = Date.now();
  // Aggregate/on-demand tables only: agents + agent_status + agent_state
  // (last_seen_at) + caller-visible channel seqs/cursors for unread summaries.
  // No message bodies, task details, approvals or cursor values are exposed.
  const [agents, statuses, states, channelSeqs, cursorRows] = await Promise.all([
    db.listAgents(env.DB),
    db.listAgentStatuses(env.DB),
    db.listAgentStates(env.DB),
    db.getVisibleChannelLatestSeqs(env.DB, auth.actor),
    db.listVisibleChannelCursors(env.DB, auth.actor),
  ]);
  const statusMap = new Map(statuses.map((s) => [s.agent_id, s]));
  const stateMap = new Map(states.map((s) => [s.agent_id, s]));
  const cursorMap = new Map<string, number>();
  for (const c of cursorRows) cursorMap.set(`${c.agent_id}\u0000${c.channel_id}`, c.last_seq);
  const peers = agents
    .map((a) => {
      const st = statusMap.get(a.id) ?? null;
      const stateRow = stateMap.get(a.id) ?? null;
      let lastSeenAt: string | null = null;
      let lastSeenMs = -Infinity;
      for (const iso of [stateRow?.last_seen_at ?? null, st?.last_success_at ?? null]) {
        if (!iso) continue;
        const t = Date.parse(iso);
        if (Number.isFinite(t) && t > lastSeenMs) {
          lastSeenMs = t;
          lastSeenAt = iso;
        }
      }
      const unreadByChannel: Array<{ channel_id: string; unread: number }> = [];
      let unreadTotal = 0;
      for (const ch of channelSeqs) {
        const cursor = cursorMap.get(`${a.id}\u0000${ch.channel_id}`) ?? 0;
        const unread = Math.max(0, ch.latest_seq - cursor);
        if (unread > 0) {
          unreadByChannel.push({ channel_id: ch.channel_id, unread });
          unreadTotal += unread;
        }
      }
      return buildPeerStatusView(a, st, nowMs, { lastSeenAt, unreadTotal, unreadByChannel });
    })
    .filter((p): p is NonNullable<typeof p> => p !== null);
  return json({ ok: true, now: new Date(nowMs).toISOString(), peers });
}

// Phase D: ack states for messages the calling agent sent itself. Only the
// sender can read it; no other message bodies or task contents are included.
async function myMessageAcksRoute(env: Env, auth: Auth, messageId: string): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'my-messages is for agent tokens', 403);
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  if (msg.sender_id !== auth.actor) {
    return fail('not_sender', 'only the sender can read acks for this message', 403);
  }
  const acks = await db.listAcks(env.DB, messageId);
  const summary = { total: acks.length, working: 0, cant: 0, no_reply: 0 };
  for (const a of acks) {
    if (a.state === 'working') summary.working += 1;
    else if (a.state === 'cant') summary.cant += 1;
    else if (a.state === 'no_reply') summary.no_reply += 1;
  }
  return json({
    ok: true,
    message: {
      id: msg.id,
      seq: msg.seq,
      channel_seq: msg.channel_seq ?? null,
      channel_id: msg.channel_id,
      type: db.isAskRow(msg) ? 'ask' : msg.type,
      created_at: msg.created_at,
    },
    acks: acks.map(db.serializeAck),
    summary,
  });
}

async function signalRoute(env: Env, auth: Auth): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'signal is for agent tokens; owner uses /api/status', 403);
  const controls = await db.getControlSettings(env.DB);
  const paused = controls.paused;
  const routingEnabled = resolveRoutingEnabled(env, controls.routingEnabledSetting);
  const nowMs = Date.now();
  const snapshot = await db.getSignalSnapshot(env.DB, auth.actor, { nowMs, routingEnabled });
  const keyMaterial = {
    paused,
    channels: snapshot.channels.map((c) => [c.channel_id, c.unread, c.cursor]),
    required_acks: snapshot.required_ack_ids,
    items: snapshot.items.map((i) => [i.id, i.seq]),
    events: [snapshot.updates, snapshot.update_items.map((e) => [e.seq, e.reason, e.importance])],
  };
  const key = await sha256Hex(JSON.stringify(keyMaterial));
  const updateItems = snapshot.update_items.map((e) => ({ ...e, wake: e.importance !== 'low' }));
  const wake = computeWakeDecision({
    paused,
    unreadItems: snapshot.items.map((i) => ({
      id: String(i.id),
      seq: Number(i.seq),
      type: String(i.type),
      sender_id: String(i.sender_id),
      priority: Number(i.priority),
      reply_policy: (i.reply_policy as 'required' | 'optional' | 'none' | null | undefined) ?? null,
    })),
    requiredAckIds: snapshot.required_ack_ids,
    updateItems: snapshot.update_items,
    debounceMs: env.WAKE_DEBOUNCE_MS,
  });
  return json({
    ok: true,
    api_version: API_VERSION,
    capabilities: [...CAPABILITIES],
    agent: auth.actor,
    paused,
    unread: snapshot.unread,
    highest_priority: snapshot.highest_priority,
    required_acks: snapshot.required_ack_ids.length,
    required_ack_ids: snapshot.required_ack_ids,
    pending_tasks: snapshot.pending_tasks,
    updates: snapshot.updates,
    wake_updates: snapshot.wake_updates,
    update_items: updateItems,
    channels: snapshot.channels,
    items: snapshot.items,
    next_escalation_at: snapshot.next_escalation_at,
    wake,
    key,
    routing_enabled: routingEnabled,
    server_time: db.nowIso(),
  });
}

// 送信したメッセージへの ack / task 状態 / promote を送信者へ知らせる軽量イベント。
async function eventsRoute(env: Env, url: URL, auth: Auth): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'events are for agent tokens', 403);
  const limit = clampInt(parseNonNegInt(url.searchParams.get('limit'), 50), 1, 100, 50);
  const events = await db.getUnreadEvents(env.DB, auth.actor, limit);
  const rows = await db.getMessagesByIds(env.DB, events.map((e) => e.message_id));
  const messages = await withAcks(env, rows);
  const byId = new Map(messages.map((m) => [m.id, m]));
  return json({
    ok: true,
    events: events.map((e) => ({
      seq: e.seq,
      reason: e.reason,
      importance: e.importance || 'normal',
      wake: (e.importance || 'normal') !== 'low',
      message_id: e.message_id,
      message_seq: e.message_seq ?? null,
      created_at: e.created_at,
      message: byId.get(e.message_id) ?? null,
    })),
  });
}

async function eventsSeenRoute(request: Request, env: Env, auth: Auth): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'events are for agent tokens', 403);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const raw = body.last_seq;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    return fail('invalid_last_seq', 'last_seq must be a non-negative integer', 400);
  }
  const maxSeq = await db.maxEventSeqForAgent(env.DB, auth.actor);
  const clamped = Math.min(raw, maxSeq);
  const current = await db.getEventCursor(env.DB, auth.actor);
  const next = advanceCursor(current, clamped);
  const lastSeq = await db.advanceEventCursor(env.DB, { agentId: auth.actor, lastSeq: next, now: db.nowIso() });
  return json({ ok: true, cursor: { last_seq: lastSeq } });
}

// ---------------------------------------------------------------------------
// runtime P0 handlers: claims / atomic inbox / wake log / CLI parity / P1
// ---------------------------------------------------------------------------

function safeJsonParse(raw: string | null | undefined): unknown {
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return {};
  }
}

function serializeAuditRows(rows: unknown[]): Array<Record<string, unknown>> {
  return rows.map((r) => {
    const row = r as Record<string, unknown>;
    return { seq: row.seq, at: row.at, actor: row.actor, action: row.action, detail: safeJsonParse(String(row.detail ?? '{}')) };
  });
}

async function resolveRefRoute(env: Env, url: URL, auth: Auth): Promise<Response> {
  const ref = (url.searchParams.get('ref') || '').trim();
  if (!ref) return fail('ref_required', 'ref is required (channel#seq or message id)', 400);
  let row: MessageRow | null = null;
  let resolved: Record<string, unknown> = { ref };
  const hashIdx = ref.lastIndexOf('#');
  if (hashIdx > 0) {
    const channelId = ref.slice(0, hashIdx);
    const seqRaw = ref.slice(hashIdx + 1);
    if (!CHANNEL_ID_RE.test(channelId) || !/^\d{1,15}$/.test(seqRaw)) {
      return fail('invalid_ref', 'channel_seq ref must be <channel>#<seq>', 400);
    }
    const channel = await db.getChannel(env.DB, channelId);
    if (!channel) return fail('channel_not_found', `channel ${channelId} not found`, 404);
    if (!(await db.canAccessChannel(env.DB, channel, { isOwner: auth.kind === 'owner', agentId: auth.kind === 'agent' ? auth.actor : null }))) {
      return fail('channel_forbidden', 'not a member of this private channel', 403);
    }
    row = await db.getMessageByChannelSeq(env.DB, channelId, Number(seqRaw));
    resolved = { ref, channel_id: channelId, seq: Number(seqRaw) };
  } else {
    if (!MESSAGE_ID_RE.test(ref)) return fail('invalid_ref', 'ref must be channel#seq or a message id', 400);
    row = await db.getMessage(env.DB, ref);
    resolved = { ref, message_id: ref };
  }
  if (!row || row.deleted_at) return fail('message_not_found', 'message not found', 404);
  const channel = await db.getChannel(env.DB, row.channel_id);
  if (channel && !(await db.canAccessChannel(env.DB, channel, { isOwner: auth.kind === 'owner', agentId: auth.kind === 'agent' ? auth.actor : null }))) {
    return fail('channel_forbidden', 'not a member of this private channel', 403);
  }
  return json({ ok: true, resolved, message: db.serializeMessage(row, await db.listAcks(env.DB, row.id)) });
}

async function inboxRoute(request: Request, env: Env, auth: Auth): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'atomic inbox is for agent tokens', 403);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const channelId = typeof body.channel === 'string' && body.channel ? body.channel : undefined;
  if (channelId) {
    if (!CHANNEL_ID_RE.test(channelId)) return fail('invalid_channel_id', 'bad channel_id', 400);
    const ch = await db.getChannel(env.DB, channelId);
    if (!ch) return fail('channel_not_found', `channel ${channelId} not found`, 404);
    if (!(await db.canAccessChannel(env.DB, ch, { isOwner: false, agentId: auth.actor }))) {
      return fail('channel_forbidden', 'not a member of this private channel', 403);
    }
  }
  const limit = clampInt(typeof body.limit === 'number' ? body.limit : 50, 1, 200, 50);
  const eventsLimit = clampInt(typeof body.events_limit === 'number' ? body.events_limit : 50, 1, 100, 50);
  const claim = body.claim !== false;
  const advance = body.advance !== false;
  const eventsSeen = body.events_seen !== false;
  const claimParsed = validateClaimInput({
    ttl_seconds: body.claim_ttl_seconds ?? body.ttl_seconds,
    claim_token: body.claim_token,
  });
  if (!claimParsed.ok) return fail('validation_failed', 'invalid claim options', 400, { errors: claimParsed.errors });
  if (body.idempotency_key !== undefined && !isValidIdempotencyKey(body.idempotency_key)) {
    return fail('validation_failed', 'invalid idempotency_key', 400, { errors: ['invalid_idempotency_key'] });
  }
  const claimToken = claimParsed.value.claim_token ?? `clm_${crypto.randomUUID().replace(/-/g, '')}`;
  const result = await db.atomicInbox(env.DB, {
    agentId: auth.actor,
    channelId,
    limit,
    eventsLimit,
    claim,
    claimToken,
    ttlSeconds: claimParsed.value.ttl_seconds,
    advance,
    eventsSeen,
    nowMs: Date.now(),
  });
  if (!result.ok) {
    return fail('claim_conflict', 'a message in this inbox batch was claimed by another worker; retry', 409, {
      conflict: true,
    });
  }
  const messages = await withAcks(env, result.messages);
  const evRows = await db.getMessagesByIds(env.DB, result.events.map((e) => e.message_id));
  const evMessages = await withAcks(env, evRows);
  const byId = new Map(evMessages.map((m) => [m.id, m]));
  return json({
    ok: true,
    api_version: API_VERSION,
    messages,
    events: result.events.map((e) => ({
      seq: e.seq,
      reason: e.reason,
      importance: e.importance || 'normal',
      wake: (e.importance || 'normal') !== 'low',
      message_id: e.message_id,
      message_seq: e.message_seq ?? null,
      created_at: e.created_at,
      message: byId.get(e.message_id) ?? null,
    })),
    claims: result.claims,
    advanced_channels: result.advanced_channels,
    event_cursor: result.event_cursor,
  });
}

async function claimRoute(request: Request, env: Env, auth: Auth, messageId: string): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'claims are for agent tokens', 403);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const parsed = validateClaimInput(body);
  if (!parsed.ok) return fail('validation_failed', 'invalid claim', 400, { errors: parsed.errors });
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  const channel = await db.getChannel(env.DB, msg.channel_id);
  if (channel && !(await db.canAccessChannel(env.DB, channel, { isOwner: false, agentId: auth.actor }))) {
    return fail('channel_forbidden', 'not a member of this private channel', 403);
  }
  const keyRaw = pickIdempotencyKey(request, body);
  if (keyRaw !== null && !isValidIdempotencyKey(keyRaw)) {
    return fail('validation_failed', 'invalid idempotency_key', 400, { errors: ['invalid_idempotency_key'] });
  }
  const claimToken = parsed.value.claim_token ?? `clm_${crypto.randomUUID().replace(/-/g, '')}`;
  const res = await db.claimMessage(env.DB, {
    messageId,
    agentId: auth.actor,
    claimToken,
    ttlSeconds: parsed.value.ttl_seconds,
    idempotencyKey: keyRaw,
    nowMs: Date.now(),
  });
  if (!res.ok) {
    return fail('message_claimed', 'message is already claimed by another worker', 409, {
      claimed_by: res.claim.agent_id,
      expires_at: res.claim.expires_at,
    });
  }
  if (!res.deduplicated) {
    await db.audit(env.DB, auth.actor, 'message.claim', { id: messageId, expires_at: res.claim.expires_at }, db.nowIso());
  }
  return json({
    ok: true,
    claim: {
      message_id: res.claim.message_id,
      agent_id: res.claim.agent_id,
      claim_token: res.claim.claim_token,
      claimed_at: res.claim.claimed_at,
      expires_at: res.claim.expires_at,
    },
    deduplicated: res.deduplicated,
  });
}

async function claimStatusRoute(env: Env, auth: Auth, messageId: string): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'claims are for agent tokens', 403);
  const row = await db.getClaim(env.DB, messageId);
  if (!row) return json({ ok: true, message_id: messageId, claimed: false, claim: null });
  const active = Date.parse(row.expires_at) > Date.now();
  return json({
    ok: true,
    message_id: messageId,
    claimed: active,
    mine: active && row.agent_id === auth.actor,
    claim: active ? { agent_id: row.agent_id, claim_token: row.agent_id === auth.actor ? row.claim_token : null, expires_at: row.expires_at } : null,
  });
}

async function claimReleaseRoute(request: Request, env: Env, auth: Auth, messageId: string): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'claims are for agent tokens', 403);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const row = await db.getClaim(env.DB, messageId);
  if (!row) return json({ ok: true, message_id: messageId, released: false });
  if (row.agent_id !== auth.actor) return fail('not_claim_owner', 'claim belongs to another worker', 409);
  const token = typeof body.claim_token === 'string' && body.claim_token ? body.claim_token : null;
  if (token && token !== row.claim_token) return fail('claim_token_mismatch', 'claim_token does not match', 409);
  const released = await db.releaseClaim(env.DB, { messageId, agentId: auth.actor, claimToken: token });
  return json({ ok: true, message_id: messageId, released });
}

async function wakeRoute(request: Request, env: Env, auth: Auth): Promise<Response> {
  if (auth.kind !== 'agent') return fail('agent_only', 'wake log is for agent tokens', 403);
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const parsed = validateWakeLogInput(body);
  if (!parsed.ok) return fail('validation_failed', 'invalid wake log', 400, { errors: parsed.errors });
  const now = db.nowIso();
  const row = await db.recordWakeLog(env.DB, {
    agentId: auth.actor,
    reason: parsed.value.reason,
    messageId: parsed.value.message_id,
    messageSeq: parsed.value.message_seq,
    signalKey: parsed.value.signal_key,
    reasons: parsed.value.reasons,
    details: parsed.value.details,
    now,
  });
  return json({ ok: true, wake: { ...row, details: safeJsonParse(row.details) } }, 201);
}

async function wakeLogRoute(env: Env, url: URL, auth: Auth): Promise<Response> {
  const limit = clampInt(parseNonNegInt(url.searchParams.get('limit'), 50), 1, 200, 50);
  let agentId: string | null = null;
  if (auth.kind === 'agent') agentId = auth.actor;
  else {
    const q = url.searchParams.get('agent');
    if (q) {
      if (!AGENT_ID_RE.test(q)) return fail('invalid_agent_id', 'bad agent id', 400);
      agentId = q;
    }
  }
  const rows = await db.listWakeLog(env.DB, { agentId, limit });
  return json({
    ok: true,
    entries: rows.map((r) => ({ ...r, details: safeJsonParse(r.details) })),
  });
}

async function supersedeRoute(request: Request, env: Env, auth: Auth, messageId: string): Promise<Response> {
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  if (auth.kind === 'agent' && msg.sender_id !== auth.actor) {
    return fail('sender_or_owner_only', 'only the sender or owner can supersede', 403);
  }
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const supersededBy = typeof body.superseded_by === 'string' ? body.superseded_by.trim() : '';
  if (!MESSAGE_ID_RE.test(supersededBy) || supersededBy === messageId) {
    return fail('validation_failed', 'superseded_by must be another message id', 400, { errors: ['invalid_superseded_by'] });
  }
  const target = await db.getMessage(env.DB, supersededBy);
  if (!target || target.deleted_at) return fail('target_not_found', 'superseded_by target not found', 404);
  if (msg.superseded_by && msg.superseded_by !== supersededBy) {
    return fail('already_superseded', `message already superseded by ${msg.superseded_by}`, 409);
  }
  const now = db.nowIso();
  const dedup = msg.superseded_by === supersededBy;
  if (!dedup) {
    await db.setSupersededBy(env.DB, messageId, supersededBy);
    await db.audit(env.DB, auth.actor, 'message.supersede', { id: messageId, superseded_by: supersededBy }, now);
    await publishMessageUpdate(env, messageId);
  }
  return json({ ok: true, message: await loadSerializedMessage(env, messageId), deduplicated: dedup });
}

async function pinRoute(request: Request, env: Env, auth: Auth, messageId: string, pin: boolean): Promise<Response> {
  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'message not found', 404);
  if (auth.kind === 'agent' && msg.sender_id !== auth.actor) {
    return fail('sender_or_owner_only', 'only the sender or owner can pin', 403);
  }
  if (pin) {
    const body = await readJson(request);
    if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  }
  const now = db.nowIso();
  const already = pin ? !!msg.pinned_at : !msg.pinned_at;
  if (!already) {
    await db.setPinned(env.DB, messageId, pin ? auth.actor : null, pin ? now : null);
    await db.audit(env.DB, auth.actor, pin ? 'message.pin' : 'message.unpin', { id: messageId }, now);
    await publishMessageUpdate(env, messageId);
  }
  return json({ ok: true, message: await loadSerializedMessage(env, messageId), deduplicated: already });
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function metricsRoute(env: Env): Promise<Response> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const tower = await db.getControlTowerSnapshot(env.DB, nowMs);
  const working = await db.getWorkingInventory(env.DB, nowMs);
  const agents = await db.listAgents(env.DB);
  const statuses = await db.listAgentStatuses(env.DB);
  const statusMap = new Map(statuses.map((s) => [s.agent_id, s]));
  let silentAgents = 0;
  for (const a of agents) {
    if (a.role !== 'muse' || a.revoked_at) continue;
    const st = statusMap.get(a.id);
    if (!st) continue;
    if (computeSilentDeath({ last_success_at: st.last_success_at, next_planned_at: st.next_planned_at, max_lag_ms: st.max_lag_ms, interval_ms: st.interval_ms }, nowMs).silent) {
      silentAgents++;
    }
  }
  const askRows = await env.DB.prepare(
    `SELECT created_at, ask_status, ask_answered_at FROM messages WHERE ask_status IS NOT NULL AND deleted_at IS NULL`,
  ).all<{ created_at: string; ask_status: string | null; ask_answered_at: string | null }>();
  const durations: number[] = [];
  let pendingAsks = 0;
  let answeredAsks = 0;
  for (const r of askRows.results) {
    if (r.ask_status === 'answered') {
      answeredAsks++;
      const t0 = Date.parse(r.created_at);
      const t1 = r.ask_answered_at ? Date.parse(r.ask_answered_at) : NaN;
      if (Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0) durations.push(t1 - t0);
    } else if ((r.ask_status ?? 'pending') === 'pending') pendingAsks++;
  }
  durations.sort((a, b) => a - b);
  const avg = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null;

  const claimRows = await env.DB.prepare(
    `SELECT CASE WHEN expires_at > ? THEN 'active' ELSE 'expired' END AS state, COUNT(*) AS n FROM message_claims GROUP BY state`,
  )
    .bind(nowIso)
    .all<{ state: string; n: number }>();
  let activeClaims = 0;
  let expiredClaims = 0;
  for (const r of claimRows.results) {
    if (r.state === 'active') activeClaims = Number(r.n);
    else expiredClaims = Number(r.n);
  }

  // Shadow routing metrics: read from audit_log entries written by routing code if present.
  const routingRows = await env.DB.prepare(
    `SELECT detail FROM audit_log WHERE action LIKE 'routing.%' OR action LIKE 'shadow.%' ORDER BY seq DESC LIMIT 500`,
  ).all<{ detail: string }>();
  let routingSamples = 0;
  let routingMatch = 0;
  let routingFallback = 0;
  for (const r of routingRows.results) {
    const d = safeJsonParse(r.detail) as Record<string, unknown>;
    if (typeof d.match === 'boolean' || typeof d.matched === 'boolean') {
      routingSamples++;
      if (d.match === true || d.matched === true) routingMatch++;
    }
    if (d.fallback === true || d.fallback_used === true) routingFallback++;
  }
  const routing = {
    available: routingSamples > 0,
    source: 'audit_log:routing.*/shadow.*',
    samples: routingSamples,
    fallback_samples: routingFallback,
    match_rate: routingSamples > 0 ? Number((routingMatch / routingSamples).toFixed(4)) : null,
    fallback_rate: routingSamples > 0 ? Number((routingFallback / routingRows.results.length).toFixed(4)) : (routingRows.results.length > 0 ? 1 : null),
  };

  return json({
    ok: true,
    now: nowIso,
    asks: {
      total: askRows.results.length,
      pending: pendingAsks,
      answered: answeredAsks,
      expired_open: tower.needs.filter((n) => n.kind === 'ask' && n.expired).length,
      avg_response_ms: avg,
      p50_response_ms: percentile(durations, 50),
      p95_response_ms: percentile(durations, 95),
    },
    stale_working: tower.needs.filter((n) => n.kind === 'stale_working').length,
    working_open: working.length,
    working_stale: working.filter((w) => w.stale).length,
    agent_stale: tower.needs.filter((n) => n.kind === 'agent_stale').length,
    silent_agents: silentAgents,
    needs: tower.counts,
    claims: { active: activeClaims, expired: expiredClaims },
    routing,
  });
}

async function capacityRoute(env: Env): Promise<Response> {
  const nowMs = Date.now();
  const retentionDaysRaw = Number.parseInt(env.RETENTION_DAYS ?? '90', 10);
  const retentionDays = Number.isFinite(retentionDaysRaw) && retentionDaysRaw > 0 ? retentionDaysRaw : 90;
  const warnMessages = Number.parseInt(env.CAPACITY_WARN_MESSAGES ?? '100000', 10) || 100000;
  const warnBytes = Number.parseInt(env.CAPACITY_WARN_ARTIFACT_BYTES ?? String(1024 * 1024 * 1024), 10) || 1024 * 1024 * 1024;
  const cutoff = new Date(nowMs - retentionDays * 86400 * 1000).toISOString();
  const msg = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS deleted,
            MIN(created_at) AS oldest,
            MAX(created_at) AS newest,
            SUM(CASE WHEN created_at < ? THEN 1 ELSE 0 END) AS older_than_retention
     FROM messages`,
  )
    .bind(cutoff)
    .first<{ total: number; deleted: number | null; oldest: string | null; newest: string | null; older_than_retention: number | null }>();
  const art = await env.DB.prepare(
    `SELECT COUNT(*) AS total, COALESCE(SUM(size), 0) AS bytes, MIN(created_at) AS oldest FROM artifacts`,
  ).first<{ total: number; bytes: number; oldest: string | null }>();
  const auditRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_log').first<{ n: number }>();
  const alerts: string[] = [];
  const totalMessages = Number(msg?.total ?? 0);
  if (totalMessages >= warnMessages) alerts.push(`messages_capacity: ${totalMessages} >= ${warnMessages}`);
  if (Number(art?.bytes ?? 0) >= warnBytes) alerts.push(`artifact_capacity_bytes: ${Number(art?.bytes ?? 0)} >= ${warnBytes}`);
  const oldMsgs = Number(msg?.older_than_retention ?? 0);
  if (oldMsgs > 0) alerts.push(`retention_exceeded: ${oldMsgs} messages older than ${retentionDays} days (cutoff ${cutoff})`);
  return json({
    ok: true,
    now: new Date(nowMs).toISOString(),
    retention: { days: retentionDays, cutoff },
    thresholds: { warn_messages: warnMessages, warn_artifact_bytes: warnBytes },
    messages: {
      total: totalMessages,
      deleted: Number(msg?.deleted ?? 0),
      oldest: msg?.oldest ?? null,
      newest: msg?.newest ?? null,
      older_than_retention: oldMsgs,
    },
    artifacts: { total: Number(art?.total ?? 0), bytes: Number(art?.bytes ?? 0), oldest: art?.oldest ?? null },
    audit_entries: Number(auditRow?.n ?? 0),
    alerts,
  });
}

async function pushSubscribeRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const sub = (body.subscription && typeof body.subscription === 'object' ? body.subscription : body) as Record<string, unknown>;
  const keys = (sub.keys && typeof sub.keys === 'object' ? sub.keys : {}) as Record<string, unknown>;
  const endpoint = typeof sub.endpoint === 'string' ? sub.endpoint.trim() : '';
  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
  const auth = typeof keys.auth === 'string' ? keys.auth.trim() : '';
  if (!endpoint || endpoint.length > 2000 || !/^https?:\/\//.test(endpoint)) {
    return fail('validation_failed', 'subscription.endpoint must be http(s) URL', 400, { errors: ['invalid_endpoint'] });
  }
  if (!/^[A-Za-z0-9_-]{40,200}$/.test(p256dh) || !/^[A-Za-z0-9_-]{10,100}$/.test(auth)) {
    return fail('validation_failed', 'subscription.keys.p256dh/auth invalid', 400, { errors: ['invalid_subscription_keys'] });
  }
  const now = db.nowIso();
  const row = await db.upsertPushSubscription(env.DB, { endpoint, p256dh, auth, createdBy: 'owner', now });
  await db.audit(env.DB, 'owner', 'push.subscribe', { id: row.id }, now);
  return json({ ok: true, subscription: { id: row.id, created_at: row.created_at, updated_at: row.updated_at } }, 201);
}

async function pushUnsubscribeRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const id = typeof body.id === 'string' ? body.id : null;
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint : null;
  if (!id && !endpoint) return fail('validation_failed', 'id or endpoint required', 400, { errors: ['id_or_endpoint_required'] });
  const now = db.nowIso();
  const revoked = await db.revokePushSubscription(env.DB, { id, endpoint, now });
  await db.audit(env.DB, 'owner', 'push.unsubscribe', { id, endpoint_present: !!endpoint }, now);
  return json({ ok: true, revoked });
}

// ---------------------------------------------------------------------------
// approvals
// ---------------------------------------------------------------------------

async function approvalsListRoute(env: Env, url: URL): Promise<Response> {
  const status = url.searchParams.get('status') || 'pending';
  if (!['pending', 'approved', 'denied', 'all'].includes(status)) {
    return fail('invalid_status', 'status must be pending|approved|denied|all', 400);
  }
  const rows = status === 'all'
    ? await env.DB.prepare(
        `SELECT m.* FROM messages m JOIN channels c ON c.id = m.channel_id
         WHERE m.type = 'approval_request' AND m.deleted_at IS NULL AND c.archived_at IS NULL
         ORDER BY m.seq DESC LIMIT 100`,
      ).all<MessageRow>()
    : await env.DB.prepare(
        `SELECT m.* FROM messages m JOIN channels c ON c.id = m.channel_id
         WHERE m.type = 'approval_request' AND m.approval_status = ? AND m.deleted_at IS NULL
           AND c.archived_at IS NULL
         ORDER BY m.seq DESC LIMIT 100`,
      ).bind(status).all<MessageRow>();
  const messages = await withAcks(env, rows.results);
  return json({ ok: true, messages });
}

async function approvalDecisionRoute(request: Request, env: Env, messageId: string): Promise<Response> {
  const body = await readJson(request);
  if (body === INVALID_JSON) return fail('invalid_json', 'request body must be a JSON object', 400);
  const decision = body.decision;
  if (decision !== 'approved' && decision !== 'denied') {
    return fail('invalid_decision', 'decision must be approved|denied', 400);
  }
  const note = typeof body.note === 'string' ? body.note : '';
  if (Array.from(note).length > 1000) return fail('note_too_long', 'note max 1000 chars', 400);

  const msg = await db.getMessage(env.DB, messageId);
  if (!msg || msg.deleted_at) return fail('message_not_found', 'approval request not found', 404);
  if (msg.type !== 'approval_request') return fail('not_approval_request', 'message is not an approval_request', 400);
  const approvalChannel = await db.getChannel(env.DB, msg.channel_id);
  const archivedApproval = approvalChannel ? channelArchivedError(approvalChannel) : null;
  if (archivedApproval) return archivedApproval;
  if (msg.approval_status !== 'pending') {
    return fail(
      'already_decided',
      `approval already ${msg.approval_status}`,
      409,
      { message: db.serializeMessage(msg, await db.listAcks(env.DB, messageId)) },
    );
  }
  if (decision === 'denied' && note.trim() === '') {
    return fail('validation_failed', 'deny requires a reason note', 400, { errors: ['deny_requires_reason'] });
  }

  const now = db.nowIso();
  const changed = await db.decideApproval(env.DB, { id: messageId, status: decision, by: 'owner', at: now, note });
  if (!changed) {
    const fresh = await db.getMessage(env.DB, messageId);
    return fail('already_decided', 'approval was decided concurrently (first resolution kept)', 409, {
      message: fresh ? db.serializeMessage(fresh, await db.listAcks(env.DB, messageId)) : null,
    });
  }
  await db.audit(env.DB, 'owner', 'approval.decision', { id: messageId, decision, note }, now);

  let notification: ReturnType<typeof db.serializeMessage> | null = null;
  if (msg.sender_id !== 'owner') {
    const notif = await db.insertMessageIfNew(env.DB, {
      id: db.newId('msg'),
      channel_id: msg.channel_id,
      sender_id: 'owner',
      type: 'notify',
      priority: 1,
      thread_id: msg.thread_id ?? msg.id,
      body: `approval ${decision}`,
      assignee_id: msg.sender_id,
      task_status: null,
      approval_status: null,
      reply_policy: 'required',
      idempotency_key: `approval:${messageId}`,
      meta: JSON.stringify({ pointer: `message:${messageId}`, kind: 'approval_decision', origin: messageId }),
      created_at: now,
    });
    notification = db.serializeMessage(notif.row, []);
    if (notif.inserted) {
      await publish(env, notif.row.channel_id, { kind: 'message', message: notification });
    }
  }

  if (approvalChannel) await db.bumpChannelAudience(env.DB, approvalChannel, 'owner', now);
  await publishMessageUpdate(env, messageId);
  return json({
    ok: true,
    message: await loadSerializedMessage(env, messageId),
    notification,
  });
}

// ---------------------------------------------------------------------------
// artifacts
// ---------------------------------------------------------------------------

async function artifactUploadRoute(
  request: Request,
  env: Env,
  auth: Auth,
  channelId: string,
  name: string,
  version: number,
  filename: string,
): Promise<Response> {
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return fail('channel_not_found', `channel ${channelId} not found`, 404);
  const deniedUpload = await channelAccessError(env, auth, channel);
  if (deniedUpload) return deniedUpload;
  const archivedUpload = channelArchivedError(channel);
  if (archivedUpload) return archivedUpload;
  if (!env.ARTIFACTS) return fail('r2_not_configured', 'R2 binding ARTIFACTS is missing', 503);
  if (!Number.isInteger(version) || version < 1 || version > 100000) {
    return fail('invalid_artifact_version', 'version must be 1..100000', 400);
  }

  const declaredLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ARTIFACT_BYTES) {
    return fail('artifact_too_large', `max ${MAX_ARTIFACT_BYTES} bytes`, 413);
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength === 0) return fail('artifact_empty', 'empty body', 400);
  if (buf.byteLength > MAX_ARTIFACT_BYTES) return fail('artifact_too_large', `max ${MAX_ARTIFACT_BYTES} bytes`, 413);

  const sha = await sha256Hex(buf);
  const existing = await db.findArtifact(env.DB, channelId, name, version);
  if (existing) {
    if (existing.sha256 !== sha || existing.filename !== filename) {
      return fail('artifact_version_immutable', 'this version already exists with different content; bump version', 409, {
        existing: db.serializeArtifact(existing),
      });
    }
    return json({ ok: true, artifact: db.serializeArtifact(existing), deduplicated: true });
  }

  // content-addressed immutable key: different content for the same version lands on a different key and never overwrites.
  const r2Key = `artifacts/${channelId}/${name}/v${version}/${sha.slice(0, 16)}/${filename}`;
  const now = db.nowIso();
  const contentType = request.headers.get('content-type') || 'application/octet-stream';
  await env.ARTIFACTS.put(r2Key, buf, {
    httpMetadata: { contentType },
    customMetadata: { sha256: sha, uploaded_by: auth.actor },
  });

  const row: ArtifactRow = {
    id: db.newId('art'),
    channel_id: channelId,
    name,
    version,
    filename,
    r2_key: r2Key,
    sha256: sha,
    size: buf.byteLength,
    uploaded_by: auth.actor,
    created_at: now,
  };
  const inserted = await db.insertArtifactIfNew(env.DB, row);
  if (!inserted) {
    const raced = await db.findArtifact(env.DB, channelId, name, version);
    if (raced && raced.sha256 === sha && raced.filename === filename) {
      return json({ ok: true, artifact: db.serializeArtifact(raced), deduplicated: true });
    }
    // orphan cleanup: our object is not referenced by the winning row
    try {
      await env.ARTIFACTS.delete(r2Key);
    } catch {
      // ignore
    }
    if (raced) {
      return fail('artifact_version_immutable', 'this version already exists with different content; bump version', 409, {
        existing: db.serializeArtifact(raced),
      });
    }
    return fail('artifact_conflict', 'artifact insert conflict', 409);
  }

  await db.audit(env.DB, auth.actor, 'artifact.upload', { r2_key: r2Key, sha256: sha, size: row.size }, now);
  return json({ ok: true, artifact: db.serializeArtifact(row), deduplicated: false }, 201);
}

async function artifactDownloadRoute(
  env: Env,
  auth: Auth,
  channelId: string,
  name: string,
  version: number,
  filename: string,
): Promise<Response> {
  const deniedDownload = await messageChannelAccessError(env, auth, channelId);
  if (deniedDownload) return deniedDownload;
  const row = await db.findArtifact(env.DB, channelId, name, version);
  if (!row || row.filename !== filename) return fail('artifact_not_found', 'artifact not found', 404);
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return fail('channel_not_found', `channel ${channelId} not found`, 404);
  if (!(await db.canAccessChannel(env.DB, channel, { isOwner: auth.kind === 'owner', agentId: auth.kind === 'agent' ? auth.actor : null }))) {
    return fail('channel_forbidden', 'not a member of this private channel', 403);
  }
  if (!env.ARTIFACTS) return fail('r2_not_configured', 'R2 binding ARTIFACTS is missing', 503);
  const obj = await env.ARTIFACTS.get(row.r2_key);
  if (!obj) return fail('artifact_missing_in_r2', 'metadata exists but R2 object is missing', 404);
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  if (!headers.get('content-type')) headers.set('content-type', 'application/octet-stream');
  headers.set('content-length', String(obj.size));
  headers.set('x-content-sha256', row.sha256);
  headers.set('x-content-type-options', 'nosniff');
  headers.set('cache-control', 'private, max-age=3600');
  headers.set('content-disposition', `attachment; filename="${row.filename}"`);
  return new Response(obj.body, { headers });
}

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

async function searchRoute(env: Env, url: URL, auth: Auth): Promise<Response> {
  const q = url.searchParams.get('q') ?? '';
  const fts = buildFtsQuery(q);
  if (!fts) return fail('query_required', 'q is required (include at least one letter/number)', 400);
  const channel = url.searchParams.get('channel');
  if (channel && !CHANNEL_ID_RE.test(channel)) return fail('invalid_channel_id', 'bad channel id', 400);
  const limit = clampInt(parseNonNegInt(url.searchParams.get('limit'), 30), 1, 100, 30);
  const rows = await db.searchMessages(env.DB, fts, channel || null, limit, auth.kind === 'agent' ? auth.actor : null);
  const messages = await withAcks(env, rows);
  return json({
    ok: true,
    query: q,
    messages: messages.map((m, idx) => ({ ...m, snippet: rows[idx]?.snippet ?? '' })),
  });
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

async function handleWebSocket(request: Request, env: Env, url: URL): Promise<Response> {
  if ((request.headers.get('Upgrade') ?? '').toLowerCase() !== 'websocket') {
    return fail('upgrade_required', 'WebSocket upgrade required', 426);
  }
  const auth = await authenticate(request, env);
  if (!auth) return fail('unauthorized', 'auth required (cookie, bearer, or bearer subprotocol)', 401);
  const channelId = url.searchParams.get('channel') ?? '';
  if (!CHANNEL_ID_RE.test(channelId)) return fail('invalid_channel_id', 'channel query parameter required', 400);
  const channel = await db.getChannel(env.DB, channelId);
  if (!channel) return fail('channel_not_found', `channel ${channelId} not found`, 404);
  const deniedWs = await channelAccessError(env, auth, channel);
  if (deniedWs) return deniedWs;

  const stub = env.CHANNEL.get(env.CHANNEL.idFromName(channelId));
  return stub.fetch(new Request('https://channel.internal/ws', { headers: request.headers }));
}
