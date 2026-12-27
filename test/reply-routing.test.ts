import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { sha256Hex } from '../src/auth';
import { decideAgentDiscussRouting, ROUTING_CHOICES, type RoutingChoice } from '../src/routing';
import type { Env } from '../src/types';
// @ts-ignore -- node:sqlite types are not in this project's tsconfig types
import { DatabaseSync } from 'node:sqlite';
// @ts-ignore -- raw SQL import resolved by vitest/vite
import schemaSql from '../schema.sql?raw';

function d1(raw: InstanceType<typeof DatabaseSync>) {
  const bound = (sql: string, params: unknown[]) => ({
    async run() {
      const res = raw.prepare(sql).run(...(params as never[]));
      return { meta: { changes: Number(res.changes) } };
    },
    async first() {
      return raw.prepare(sql).get(...(params as never[])) ?? null;
    },
    async all() {
      return { results: raw.prepare(sql).all(...(params as never[])) };
    },
  });
  return {
    prepare(sql: string) {
      return { bind: (...params: unknown[]) => bound(sql, params), ...bound(sql, []) };
    },
  } as unknown as D1Database;
}

const AGENT_IDS = ['muse-mac', 'muse-oppo', 'muse-x'] as const;
const TOKENS: Record<string, string> = {
  owner: 'test-owner-token',
  'muse-mac': 'test-token-mac',
  'muse-oppo': 'test-token-oppo',
  'muse-x': 'test-token-x',
};

function probs(over: Partial<Record<RoutingChoice, number>> = {}): Record<RoutingChoice, number> {
  const base: Record<RoutingChoice, number> = {
    'muse-mac': 0.02,
    'muse-oppo': 0.02,
    'muse-x': 0.02,
    all: 0.02,
    ask_owner: 0.02,
    no_reply: 0.02,
  };
  const out = { ...base, ...over };
  const sum = ROUTING_CHOICES.reduce((acc, c) => acc + out[c], 0);
  if (Math.abs(sum - 1) > 1e-9) {
    const k = (['all', 'ask_owner', 'no_reply'] as RoutingChoice[]).find((c) => over[c] === undefined) ?? 'no_reply';
    out[k] = Math.round((out[k] + (1 - sum)) * 1e6) / 1e6;
  }
  return out;
}

function mockGemini(probabilities: Record<string, number>, confidence = 0.9) {
  const fn = vi.fn(
    async () =>
      new Response(JSON.stringify({ answers: { assignee: { probabilities, confidence } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  vi.stubGlobal('fetch', fn);
  return fn;
}

function iso(ms: number) {
  return new Date(Date.now() + ms).toISOString();
}

async function makeBus() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(schemaSql);
  for (const id of AGENT_IDS) {
    raw
      .prepare("INSERT INTO agents (id, name, role, token_hash) VALUES (?, ?, 'muse', ?)")
      .run(id, id, await sha256Hex(TOKENS[id]));
  }
  const env = {
    DB: d1(raw),
    OWNER_TOKEN: TOKENS.owner,
    DECISION_WRITER: 'muse-mac',
    GEMINI_API_KEY: 'test-key',
    CHANNEL: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response('{}') }),
    },
  } as unknown as Env;
  async function call(method: string, path: string, actor: string, body?: unknown) {
    const res = await worker.fetch(
      new Request(`https://bus.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${TOKENS[actor]}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      env,
      {} as ExecutionContext,
    );
    const text = await res.text();
    let jsonObj: Record<string, any> | null = null;
    try {
      jsonObj = JSON.parse(text);
    } catch {
      jsonObj = null;
    }
    return { status: res.status, json: jsonObj };
  }
  async function heartbeatAll() {
    for (const agent of AGENT_IDS) {
      await call('POST', '/api/heartbeat', agent, {
        interval_ms: 15000,
        last_success_at: new Date().toISOString(),
        next_planned_at: iso(10 * 60 * 1000),
        usage: { weekly_used_pct: 20, reset_at: iso(2 * 24 * 3600 * 1000) },
      });
    }
  }
  async function post(actor: string, over: Record<string, unknown> = {}) {
    return call('POST', '/api/messages', actor, {
      channel_id: 'general',
      type: 'discuss',
      body: `${actor} message`,
      idempotency_key: `m-${crypto.randomUUID()}`,
      ...over,
    });
  }
  async function signal(agent: string) {
    const r = await call('GET', '/api/signal', agent);
    return r.json!;
  }
  return { raw, call, heartbeatAll, post, signal };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('decideAgentDiscussRouting (pure)', () => {
  it('defaults new agent discuss to nobody; owner/other types are not handled', () => {
    expect(
      decideAgentDiscussRouting({
        senderId: 'owner', type: 'discuss', assigneeId: null, replyPolicy: 'optional',
        threadRoot: null, rootRouting: null, routingEnabled: true,
      }),
    ).toBeNull();
    expect(
      decideAgentDiscussRouting({
        senderId: 'muse-mac', type: 'notify', assigneeId: null, replyPolicy: 'required',
        threadRoot: null, rootRouting: null, routingEnabled: true,
      }),
    ).toBeNull();
    expect(
      decideAgentDiscussRouting({
        senderId: 'muse-mac', type: 'discuss', assigneeId: null, replyPolicy: 'optional',
        threadRoot: null, rootRouting: null, routingEnabled: true,
      }),
    ).toEqual({ routing_mode: 'none', routing_target: null, escalate: false, reason: 'agent_discuss_default' });
  });

  it('routing disabled falls back to broadcast (kill switch)', () => {
    expect(
      decideAgentDiscussRouting({
        senderId: 'muse-mac', type: 'discuss', assigneeId: null, replyPolicy: 'optional',
        threadRoot: null, rootRouting: null, routingEnabled: false,
      }),
    ).toEqual({ routing_mode: 'broadcast', routing_target: null, escalate: false, reason: 'routing_disabled' });
  });

  it('explicit assignee wins over thread/required; owner/self do not escalate', () => {
    expect(
      decideAgentDiscussRouting({
        senderId: 'muse-mac', type: 'discuss', assigneeId: 'muse-x', replyPolicy: 'required',
        threadRoot: 'root', rootRouting: { routing_mode: 'broadcast', routing_target: null }, routingEnabled: true,
      }),
    ).toEqual({ routing_mode: 'single', routing_target: 'muse-x', escalate: true, reason: 'explicit_assignee' });
    expect(
      decideAgentDiscussRouting({
        senderId: 'muse-mac', type: 'discuss', assigneeId: 'muse-mac', replyPolicy: 'optional',
        threadRoot: null, rootRouting: null, routingEnabled: true,
      }),
    ).toEqual({ routing_mode: 'single', routing_target: 'muse-mac', escalate: false, reason: 'explicit_assignee_self' });
    expect(
      decideAgentDiscussRouting({
        senderId: 'muse-mac', type: 'discuss', assigneeId: 'owner', replyPolicy: 'required',
        threadRoot: null, rootRouting: null, routingEnabled: true,
      }),
    ).toEqual({ routing_mode: 'none', routing_target: null, escalate: false, reason: 'assignee_owner' });
  });

  it('reply_policy=required broadcasts (opt-in), before thread inheritance', () => {
    expect(
      decideAgentDiscussRouting({
        senderId: 'muse-mac', type: 'discuss', assigneeId: null, replyPolicy: 'required',
        threadRoot: 'root', rootRouting: { routing_mode: 'single', routing_target: 'muse-x' }, routingEnabled: true,
      }),
    ).toEqual({ routing_mode: 'broadcast', routing_target: null, escalate: false, reason: 'reply_policy_required' });
  });

  it('thread reply inherits single target without escalation; broadcast/none/legacy root -> nobody', () => {
    expect(
      decideAgentDiscussRouting({
        senderId: 'muse-oppo', type: 'discuss', assigneeId: null, replyPolicy: 'optional',
        threadRoot: 'root', rootRouting: { routing_mode: 'single', routing_target: 'muse-x' }, routingEnabled: true,
      }),
    ).toEqual({ routing_mode: 'single', routing_target: 'muse-x', escalate: false, reason: 'thread_inherit' });
    for (const [mode, reason] of [
      ['broadcast', 'root_broadcast'],
      ['none', 'root_none'],
      [null, 'root_unrouted'],
    ] as const) {
      expect(
        decideAgentDiscussRouting({
          senderId: 'muse-mac', type: 'discuss', assigneeId: null, replyPolicy: 'optional',
          threadRoot: 'root', rootRouting: { routing_mode: mode, routing_target: null }, routingEnabled: true,
        }),
      ).toEqual({ routing_mode: 'none', routing_target: null, escalate: false, reason });
    }
  });
});

describe('Phase F reply routing API (agent discuss)', () => {
  it('owner post -> routed target reply -> other agents do not wake; chain inherits target; owner sees all', async () => {
    const bus = await makeBus();
    await bus.heartbeatAll();
    mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
    const ownerPost = await bus.post('owner', { body: 'owner asks X' });
    expect(ownerPost.status).toBe(201);
    const ownerId = ownerPost.json!.message.id;
    expect(ownerPost.json!.message.routing.mode).toBe('single');
    expect(ownerPost.json!.message.routing.target).toBe('muse-x');

    const xReply = await bus.post('muse-x', { body: 'X reply', thread_id: ownerId });
    expect(xReply.status).toBe(201);
    const xReplyId = xReply.json!.message.id;
    const xRouting = xReply.json!.message.routing;
    expect(xRouting.mode).toBe('single');
    expect(xRouting.target).toBe('muse-x'); // inherited from owner post target
    expect(xRouting.escalate_at).toBeNull(); // inherited reply does not arm escalation
    const row = bus.raw.prepare('SELECT routing_mode, routing_target, routing_escalate_at FROM messages WHERE id = ?').get(xReplyId) as any;
    expect(row).toEqual({ routing_mode: 'single', routing_target: 'muse-x', routing_escalate_at: null });

    for (const agent of ['muse-mac', 'muse-oppo']) {
      const sig = await bus.signal(agent);
      expect(sig.wake.should_wake, agent).toBe(false);
      expect(sig.unread, agent).toBe(2); // unread/viewing count unchanged
      expect((sig.items || []).some((i: any) => i.id === xReplyId), agent).toBe(false);
    }
    const xSig = await bus.signal('muse-x');
    expect((xSig.items || []).some((i: any) => i.id === xReplyId)).toBe(false); // own message never wakes self

    // owner sees both messages in thread
    const thread = await bus.call('GET', `/api/messages?channel=general&thread=${ownerId}`, 'owner');
    expect(thread.status).toBe(200);
    expect((thread.json!.messages || []).map((m: any) => m.id)).toEqual([ownerId, xReplyId]);

    // reply chain (oppo replies to same thread) inherits target muse-x -> only muse-x wakes
    const oppoReply = await bus.post('muse-oppo', { body: 'OPPO adds context', thread_id: ownerId });
    expect(oppoReply.status).toBe(201);
    expect(oppoReply.json!.message.routing.mode).toBe('single');
    expect(oppoReply.json!.message.routing.target).toBe('muse-x');
    const oppoReplyId = oppoReply.json!.message.id;
    const macSig2 = await bus.signal('muse-mac');
    expect(macSig2.wake.should_wake).toBe(false);
    expect((macSig2.items || []).some((i: any) => i.id === oppoReplyId)).toBe(false);
    const xSig2 = await bus.signal('muse-x');
    expect(xSig2.wake.should_wake).toBe(true);
    expect((xSig2.items || []).some((i: any) => i.id === oppoReplyId)).toBe(true);

    // cant ack by the routed target escalates to everyone immediately (existing escalation)
    const cant = await bus.call('POST', `/api/messages/${oppoReplyId}/ack`, 'muse-x', { state: 'cant', note: 'not mine' });
    expect(cant.status).toBe(200);
    const macSig3 = await bus.signal('muse-mac');
    expect(macSig3.wake.should_wake).toBe(true);
    expect((macSig3.items || []).some((i: any) => i.id === oppoReplyId)).toBe(true);
  });

  it('broadcast owner post -> broadcast reply becomes nobody; cursors clear owner post first', async () => {
    const bus = await makeBus();
    await bus.heartbeatAll();
    mockGemini(probs({ all: 0.8, 'muse-x': 0.04 }), 0.9);
    const ownerPost = await bus.post('owner', { body: 'everyone please' });
    expect(ownerPost.json!.message.routing.mode).toBe('broadcast');
    const ownerId = ownerPost.json!.message.id;
    const seq = ownerPost.json!.message.seq;
    for (const agent of AGENT_IDS) {
      await bus.call('POST', '/api/cursors', agent, { channel_id: 'general', last_seq: seq });
    }
    const macReply = await bus.post('muse-mac', { body: 'mac answer', thread_id: ownerId });
    expect(macReply.status).toBe(201);
    expect(macReply.json!.message.routing.mode).toBe('none');
    const replyId = macReply.json!.message.id;
    for (const agent of ['muse-oppo', 'muse-x']) {
      const sig = await bus.signal(agent);
      expect(sig.wake.should_wake, agent).toBe(false);
      expect((sig.items || []).some((i: any) => i.id === replyId), agent).toBe(false);
      expect(sig.unread, agent).toBe(1); // reply stays unread, just no wake
    }
    const ownerView = await bus.call('GET', `/api/messages/${replyId}`, 'owner');
    expect(ownerView.status).toBe(200);
    expect(ownerView.json!.message.body).toBe('mac answer');
  });

  it('agent new discuss defaults to nobody; explicit assignee / reply_policy=required / task wake as before', async () => {
    // default agent discuss
    {
      const bus = await makeBus();
      const msg = await bus.post('muse-mac', { body: 'just noting' });
      expect(msg.status).toBe(201);
      expect(msg.json!.message.routing.mode).toBe('none');
      for (const agent of ['muse-oppo', 'muse-x']) {
        const sig = await bus.signal(agent);
        expect(sig.wake.should_wake, agent).toBe(false);
        expect((sig.items || []).some((i: any) => i.id === msg.json!.message.id), agent).toBe(false);
      }
      const ownerView = await bus.call('GET', `/api/messages/${msg.json!.message.id}`, 'owner');
      expect(ownerView.status).toBe(200);
    }
    // explicit assignee (field authoritative) -> only target wakes
    {
      const bus = await makeBus();
      const msg = await bus.post('muse-mac', { body: 'for X', assignee_id: 'muse-x' });
      expect(msg.status).toBe(201);
      expect(msg.json!.message.routing.mode).toBe('single');
      expect(msg.json!.message.routing.target).toBe('muse-x');
      expect(msg.json!.message.routing.escalate_at).toBeTruthy();
      const xSig = await bus.signal('muse-x');
      expect(xSig.wake.should_wake).toBe(true);
      expect((xSig.items || []).some((i: any) => i.id === msg.json!.message.id)).toBe(true);
      const oppoSig = await bus.signal('muse-oppo');
      expect(oppoSig.wake.should_wake).toBe(false);
      expect((oppoSig.items || []).some((i: any) => i.id === msg.json!.message.id)).toBe(false);
      // explicit owner nomination: nobody wakes
      const toOwner = await bus.post('muse-mac', { body: 'for owner', assignee_id: 'owner' });
      expect(toOwner.json!.message.routing.mode).toBe('none');
    }
    // reply_policy=required -> broadcast
    {
      const bus = await makeBus();
      const msg = await bus.post('muse-mac', { body: 'need reply', reply_policy: 'required' });
      expect(msg.status).toBe(201);
      expect(msg.json!.message.routing.mode).toBe('broadcast');
      for (const agent of ['muse-oppo', 'muse-x']) {
        const sig = await bus.signal(agent);
        expect(sig.wake.should_wake, agent).toBe(true);
        expect((sig.items || []).some((i: any) => i.id === msg.json!.message.id), agent).toBe(true);
      }
    }
    // task assignee -> assignee wakes (required ack immediate), others suppressed
    {
      const bus = await makeBus();
      const task = await bus.post('muse-mac', { type: 'task', body: 'do it', assignee_id: 'muse-oppo', task_status: 'todo' });
      expect(task.status).toBe(201);
      expect(task.json!.message.routing.mode).toBe('single');
      expect(task.json!.message.routing.target).toBe('muse-oppo');
      const oppoSig = await bus.signal('muse-oppo');
      expect(oppoSig.wake.should_wake).toBe(true);
      expect(oppoSig.required_ack_ids.includes(task.json!.message.id)).toBe(true);
      const xSig = await bus.signal('muse-x');
      expect(xSig.wake.should_wake).toBe(false);
      expect((xSig.items || []).some((i: any) => i.id === task.json!.message.id)).toBe(false);
    }
  });

  it('routing disabled kill switch wakes everyone for agent discuss (consistent with signal)', async () => {
    const bus = await makeBus();
    const off = await bus.call('POST', '/api/control/routing', 'owner', { enabled: false });
    expect(off.status).toBe(200);
    const msg = await bus.post('muse-mac', { body: 'while disabled' });
    expect(msg.status).toBe(201);
    expect(msg.json!.message.routing.mode).toBe('broadcast');
    const oppoSig = await bus.signal('muse-oppo');
    expect(oppoSig.wake.should_wake).toBe(true);
    expect((oppoSig.items || []).some((i: any) => i.id === msg.json!.message.id)).toBe(true);
  });

  it('reply routing badge exposes target / none to UI', async () => {
    const bus = await makeBus();
    await bus.heartbeatAll();
    mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
    const ownerPost = await bus.post('owner', { body: 'route me' });
    const xReply = await bus.post('muse-x', { body: 'reply', thread_id: ownerPost.json!.message.id });
    const mac = await bus.post('muse-mac', { body: 'new note' });
    // serialized routing is what /app routingBadge reads
    expect(xReply.json!.message.routing.mode).toBe('single');
    expect(xReply.json!.message.routing.target).toBe('muse-x');
    expect(mac.json!.message.routing.mode).toBe('none');
    // owner-facing list includes routing fields for replies (not null/legacy broadcast)
    const list = await bus.call('GET', '/api/messages?channel=general&limit=50', 'owner');
    const byId = new Map((list.json!.messages || []).map((m: any) => [m.id, m]));
    expect((byId.get(xReply.json!.message.id) as any).routing.mode).toBe('single');
    expect((byId.get(mac.json!.message.id) as any).routing.mode).toBe('none');
  });
});
