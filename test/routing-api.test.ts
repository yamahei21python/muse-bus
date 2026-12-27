import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { sha256Hex } from '../src/auth';
import type { Env } from '../src/types';
import { ROUTING_CHOICES, type RoutingChoice } from '../src/routing';
// @ts-ignore -- node:sqlite types are not in this project's tsconfig types
import { DatabaseSync } from 'node:sqlite';
// @ts-ignore -- raw SQL import resolved by vitest/vite
import schemaSql from '../schema.sql?raw';

interface Counters {
  queries: number;
  rows: number;
  writes: number;
}

function d1(raw: InstanceType<typeof DatabaseSync>, counters: Counters) {
  const bound = (sql: string, params: unknown[]) => ({
    async run() {
      counters.queries++;
      counters.writes++;
      const res = raw.prepare(sql).run(...(params as never[]));
      return { meta: { changes: Number(res.changes) } };
    },
    async first() {
      counters.queries++;
      const row = raw.prepare(sql).get(...(params as never[])) ?? null;
      if (row) counters.rows++;
      return row;
    },
    async all() {
      counters.queries++;
      const rows = raw.prepare(sql).all(...(params as never[]));
      counters.rows += rows.length;
      return { results: rows };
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

function geminiResponse(probabilities: Record<string, number>, confidence: number) {
  return new Response(JSON.stringify({ answers: { assignee: { probabilities, confidence } } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function mockGemini(probabilities: Record<string, number> | null, confidence = 0.9) {
  const fn = vi.fn(async () => {
    if (!probabilities) return new Response('{}', { status: 500 });
    return geminiResponse(probabilities, confidence);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function mockGeminiStatus(status: number) {
  const fn = vi.fn(async () => new Response('{}', { status }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

function mockGeminiRaw(raw: unknown) {
  const fn = vi.fn(async () => new Response(JSON.stringify(raw), { status: 200 }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

function mockGeminiTimeout() {
  const fn = vi.fn(
    async (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      }),
  );
  vi.stubGlobal('fetch', fn);
  return fn;
}

function iso(msFromNow: number) {
  return new Date(Date.now() + msFromNow).toISOString();
}

async function makeBus(envOverrides: Record<string, string | undefined> = {}) {
  const raw = new DatabaseSync(':memory:');
  raw.exec(schemaSql);
  for (const id of AGENT_IDS) {
    raw
      .prepare("INSERT INTO agents (id, name, role, token_hash) VALUES (?, ?, 'muse', ?)")
      .run(id, id, await sha256Hex(TOKENS[id]));
  }
  const counters: Counters = { queries: 0, rows: 0, writes: 0 };
  const env = {
    DB: d1(raw, counters),
    OWNER_TOKEN: TOKENS.owner,
    DECISION_WRITER: 'muse-mac',
    GEMINI_API_KEY: 'test-gemini-key',
    CHANNEL: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response('{}') }),
    },
    ...envOverrides,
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
    return { status: res.status, json: jsonObj, text };
  }
  async function heartbeat(
    agent: string,
    opts: { used?: number; reset_at?: string; next_planned_at?: string; last_success_at?: string } = {},
  ) {
    return call('POST', '/api/heartbeat', agent, {
      interval_ms: 15000,
      last_success_at: opts.last_success_at ?? new Date().toISOString(),
      next_planned_at: opts.next_planned_at ?? iso(10 * 60 * 1000),
      usage: {
        weekly_used_pct: opts.used ?? 20,
        reset_at: opts.reset_at ?? iso(2 * 24 * 3600 * 1000),
      },
    });
  }
  async function heartbeatAll(opts: { used?: number; reset_at?: string } = {}) {
    for (const agent of AGENT_IDS) await heartbeat(agent, opts);
  }
  async function ownerPost(over: Record<string, unknown> = {}) {
    return call('POST', '/api/messages', 'owner', {
      channel_id: 'general',
      type: 'discuss',
      body: 'routing test message',
      idempotency_key: `routing-${crypto.randomUUID()}`,
      ...over,
    });
  }
  return { raw, env, counters, call, heartbeat, heartbeatAll, ownerPost };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Phase D live routing API', () => {
  it('confident judgment wakes only the chosen agent (others stay unread, no wake)', async () => {
    const { call, heartbeatAll, ownerPost } = await makeBus();
    await heartbeatAll();
    const fetchMock = mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
    const posted = await ownerPost();
    expect(posted.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const id = posted.json!.message.id;

    const routing = await call('GET', `/api/messages/${id}/routing`, 'owner');
    expect(routing.status).toBe(200);
    expect(routing.json!.routing.mode).toBe('live');
    expect(routing.json!.routing.source).toBe('server');
    expect(routing.json!.routing.fallback).toBe(false);
    expect(routing.json!.routing.routed_to).toBe('muse-x');
    expect(routing.json!.routing.fallback_reason).toBeNull();
    expect(routing.json!.routing.adjusted_choice).toBe('muse-x');
    expect(routing.json!.routing.adjusted_scores['muse-x']).toBeCloseTo(0.8, 5);
    expect(routing.json!.routing.probabilities['muse-x']).toBeCloseTo(0.8, 5);
    // default escalation window is 5 minutes (constant, configurable via env)
    const createdMs = Date.parse(posted.json!.message.created_at);
    const escMs = Date.parse(routing.json!.routing.escalation_due_at);
    expect(escMs - createdMs).toBe(5 * 60 * 1000);

    const sigX = await call('GET', '/api/signal', 'muse-x');
    expect(sigX.json!.wake.should_wake).toBe(true);
    expect((sigX.json!.items || []).some((i: any) => i.id === id)).toBe(true);
    const sigOppo = await call('GET', '/api/signal', 'muse-oppo');
    expect(sigOppo.json!.wake.should_wake).toBe(false);
    expect(sigOppo.json!.unread).toBe(1);
    expect((sigOppo.json!.items || []).some((i: any) => i.id === id)).toBe(false);
    expect(sigOppo.json!.routing_enabled).toBe(true);
    const sigMac = await call('GET', '/api/signal', 'muse-mac');
    expect(sigMac.json!.wake.should_wake).toBe(false);
    expect(sigMac.json!.unread).toBe(1);

    // prompt input sent to Gemini contains the message, no key
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    const bodyText = String(init.body);
    expect(bodyText).toContain('routing test message');
    expect(bodyText).not.toContain('test-gemini-key');
    expect(String((init.headers as Record<string, string>)['x-goog-api-key'])).toBe('test-gemini-key');
  });

  it('fallback table: missing key / 429 / 500 / invalid / timeout / low conf / close margin / all / ask_owner / silent / no capacity / adjusted close', async () => {
    const cases: Array<{
      name: string;
      reason: string;
      setup: (bus: Awaited<ReturnType<typeof makeBus>>) => Promise<void>;
    }> = [
      {
        name: 'no key',
        reason: 'missing_api_key',
        setup: async () => {},
      },
      {
        name: 'rate limited',
        reason: 'gemini_rate_limited',
        setup: async () => {
          mockGeminiStatus(429);
        },
      },
      {
        name: 'gemini 500',
        reason: 'gemini_error',
        setup: async () => {
          mockGeminiStatus(500);
        },
      },
      {
        name: 'invalid response',
        reason: 'invalid_response',
        setup: async () => {
          mockGeminiRaw({ answers: { assignee: { probabilities: { 'muse-x': 1 }, confidence: 0.9 } } });
        },
      },
      {
        name: 'timeout',
        reason: 'gemini_timeout',
        setup: async () => {
          mockGeminiTimeout();
        },
      },
      {
        name: 'low confidence',
        reason: 'low_confidence',
        setup: async () => {
          mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.59);
        },
      },
      {
        name: 'close margin',
        reason: 'close_margin',
        setup: async () => {
          mockGemini(probs({ 'muse-x': 0.4, 'muse-oppo': 0.35 }), 0.9);
        },
      },
      {
        name: 'choice all',
        reason: 'choice_all',
        setup: async () => {
          mockGemini(probs({ all: 0.8, 'muse-x': 0.04 }), 0.9);
        },
      },
      {
        name: 'choice ask_owner',
        reason: 'choice_ask_owner',
        setup: async () => {
          mockGemini(probs({ ask_owner: 0.8, 'muse-x': 0.04 }), 0.9);
        },
      },
      {
        name: 'candidate silent',
        reason: 'candidate_silent',
        setup: async (bus) => {
          mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
          await bus.heartbeat('muse-x', { next_planned_at: iso(-10 * 60 * 1000) });
        },
      },
      {
        name: 'candidate no capacity',
        reason: 'candidate_no_capacity',
        setup: async (bus) => {
          mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
          await bus.heartbeat('muse-x', { used: 100 });
        },
      },
      {
        name: 'adjusted close margin (spare excluded)',
        reason: 'adjusted_close_margin',
        setup: async (bus) => {
          mockGemini(probs({ 'muse-x': 0.8, 'muse-oppo': 0.12, all: 0.04, ask_owner: 0.02, no_reply: 0.01, 'muse-mac': 0.01 }), 0.9);
          // remaining 10%, reset in 5 days -> spare 2 -> weight 0.2
          await bus.heartbeat('muse-x', { used: 90, reset_at: iso(5 * 24 * 3600 * 1000) });
        },
      },
    ];
    for (const c of cases) {
      const bus = await makeBus(
        c.name === 'no key'
          ? { GEMINI_API_KEY: '' }
          : c.name === 'timeout'
            ? { ROUTING_TIMEOUT_MS: '200' }
            : {},
      );
      await bus.heartbeatAll();
      await c.setup(bus);
      const posted = await bus.ownerPost({ body: `fallback ${c.name}` });
      expect(posted.status, c.name).toBe(201);
      const id = posted.json!.message.id;
      const routing = await bus.call('GET', `/api/messages/${id}/routing`, 'owner');
      const dec = routing.json!.routing;
      expect(dec.fallback, c.name).toBe(true);
      expect(dec.fallback_reason, c.name).toBe(c.reason);
      expect(dec.routed_to, c.name).toBeNull();
      for (const agent of AGENT_IDS) {
        const sig = await bus.call('GET', '/api/signal', agent);
        expect(sig.json!.wake.should_wake, `${c.name}:${agent}`).toBe(true);
        expect(
          (sig.json!.items || []).some((i: any) => i.id === id),
          `${c.name}:${agent}`,
        ).toBe(true);
      }
    }
  });

  it('timeout fallback with short ROUTING_TIMEOUT_MS still wakes everyone', async () => {
    const bus = await makeBus({ ROUTING_TIMEOUT_MS: '200' });
    await bus.heartbeatAll();
    mockGeminiTimeout();
    const t0 = Date.now();
    const posted = await bus.ownerPost({ body: 'timeout fallback' });
    const elapsed = Date.now() - t0;
    expect(posted.status).toBe(201);
    expect(elapsed).toBeLessThan(3000);
    const id = posted.json!.message.id;
    const routing = await bus.call('GET', `/api/messages/${id}/routing`, 'owner');
    expect(routing.json!.routing.fallback_reason).toBe('gemini_timeout');
    const sig = await bus.call('GET', '/api/signal', 'muse-oppo');
    expect(sig.json!.wake.should_wake).toBe(true);
  });

  it('explicit assignee nomination routes deterministically without Gemini call', async () => {
    const bus = await makeBus();
    await bus.heartbeatAll();
    const fetchMock = vi.fn(async () => {
      throw new Error('gemini must not be called for explicit assignee');
    });
    vi.stubGlobal('fetch', fetchMock);
    const posted = await bus.ownerPost({ type: 'notify', body: 'for oppo', assignee_id: 'muse-oppo', pointer: 'message:ref' });
    expect(posted.status).toBe(201);
    expect(fetchMock).not.toHaveBeenCalled();
    const id = posted.json!.message.id;
    const routing = await bus.call('GET', `/api/messages/${id}/routing`, 'owner');
    expect(routing.json!.routing.source).toBe('assignee');
    expect(routing.json!.routing.routed_to).toBe('muse-oppo');
    expect(routing.json!.routing.fallback).toBe(false);
    const sigOppo = await bus.call('GET', '/api/signal', 'muse-oppo');
    expect(sigOppo.json!.wake.should_wake).toBe(true);
    const sigX = await bus.call('GET', '/api/signal', 'muse-x');
    expect(sigX.json!.wake.should_wake).toBe(false);
  });

  it('escalation: target no ack -> other agents wake after 5 minutes; target ack stops; cant escalates now', async () => {
    // (a) no ack -> escalate after deadline
    {
      const bus = await makeBus();
      await bus.heartbeatAll();
      mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
      const posted = await bus.ownerPost({ body: 'needs escalation' });
      const id = posted.json!.message.id;
      const before = await bus.call('GET', '/api/signal', 'muse-oppo');
      expect(before.json!.wake.should_wake).toBe(false);
      const keyBefore = before.json!.key;
      const base = Date.now();
      // Move past the 5-minute escalation deadline via the stored message time
      // and a controlled clock for the signal request.
      bus.raw.prepare('UPDATE messages SET routing_escalate_at = ? WHERE id = ?').run(new Date(base - 1000).toISOString(), id);
      const after = await bus.call('GET', '/api/signal', 'muse-oppo');
      expect(after.json!.wake.should_wake).toBe(true);
      expect((after.json!.items || []).some((i: any) => i.id === id)).toBe(true);
      expect(after.json!.key).not.toBe(keyBefore);
      const target = await bus.call('GET', '/api/signal', 'muse-x');
      expect(target.json!.wake.should_wake).toBe(true);
    }
    // (b) target working ack stops escalation forever
    {
      const bus = await makeBus();
      await bus.heartbeatAll();
      mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
      const posted = await bus.ownerPost({ body: 'acked message' });
      const id = posted.json!.message.id;
      const ack = await bus.call('POST', `/api/messages/${id}/ack`, 'muse-x', { state: 'working', note: 'on it' });
      expect(ack.status).toBe(200);
      const row = bus.raw.prepare('SELECT routing_escalate_at FROM messages WHERE id = ?').get(id) as any;
      expect(row.routing_escalate_at).toBeNull();
      const base = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(base + 30 * 60 * 1000);
      const sig = await bus.call('GET', '/api/signal', 'muse-oppo');
      expect(sig.json!.wake.should_wake).toBe(false);
      expect((sig.json!.items || []).some((i: any) => i.id === id)).toBe(false);
      vi.restoreAllMocks();
    }
    // (c) target cant -> immediate escalation to everyone
    {
      const bus = await makeBus();
      await bus.heartbeatAll();
      mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
      const posted = await bus.ownerPost({ body: 'cant do it' });
      const id = posted.json!.message.id;
      const before = await bus.call('GET', '/api/signal', 'muse-oppo');
      expect(before.json!.wake.should_wake).toBe(false);
      const ack = await bus.call('POST', `/api/messages/${id}/ack`, 'muse-x', { state: 'cant', note: 'busy' });
      expect(ack.status).toBe(200);
      const after = await bus.call('GET', '/api/signal', 'muse-oppo');
      expect(after.json!.wake.should_wake).toBe(true);
      expect((after.json!.items || []).some((i: any) => i.id === id)).toBe(true);
    }
  });

  it('kill switches: env ROUTING_ENABLED=0 and owner control toggle broadcast immediately, skip Gemini', async () => {
    const bus = await makeBus();
    await bus.heartbeatAll();
    const gemini = mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
    const posted = await bus.ownerPost({ body: 'routed before kill' });
    const id = posted.json!.message.id;
    expect(gemini).toHaveBeenCalledTimes(1);
    const oppoBefore = await bus.call('GET', '/api/signal', 'muse-oppo');
    expect(oppoBefore.json!.wake.should_wake).toBe(false);

    // owner toggles routing off: existing routed message wakes everyone now
    const off = await bus.call('POST', '/api/control/routing', 'owner', { enabled: false });
    expect(off.status).toBe(200);
    expect(off.json!.routing_enabled).toBe(false);
    const getOff = await bus.call('GET', '/api/control/routing', 'owner');
    expect(getOff.json!.routing_enabled).toBe(false);
    const opponent = await bus.call('GET', '/api/signal', 'muse-oppo');
    expect(opponent.json!.wake.should_wake).toBe(true);
    expect((opponent.json!.items || []).some((i: any) => i.id === id)).toBe(true);
    expect(opponent.json!.routing_enabled).toBe(false);

    // new message while disabled does not call Gemini and records routing_disabled
    const disabledPost = await bus.ownerPost({ body: 'while disabled' });
    expect(gemini).toHaveBeenCalledTimes(1);
    const dec = await bus.call('GET', `/api/messages/${disabledPost.json!.message.id}/routing`, 'owner');
    expect(dec.json!.routing.fallback).toBe(true);
    expect(dec.json!.routing.fallback_reason).toBe('routing_disabled');
    const allWake = await bus.call('GET', '/api/signal', 'muse-x');
    expect(allWake.json!.wake.should_wake).toBe(true);

    // agent token cannot toggle; owner re-enables
    const denied = await bus.call('POST', '/api/control/routing', 'muse-x', { enabled: false });
    expect(denied.status).toBe(403);
    expect(denied.json!.error).toBe('owner_only');
    const on = await bus.call('POST', '/api/control/routing', 'owner', { enabled: true });
    expect(on.json!.routing_enabled).toBe(true);

    // env hard kill disables even with setting=1
    const bus2 = await makeBus({ ROUTING_ENABLED: '0' });
    await bus2.heartbeatAll();
    const gemini2 = mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
    const p2 = await bus2.ownerPost({ body: 'env disabled' });
    expect(gemini2).not.toHaveBeenCalled();
    const d2 = await bus2.call('GET', `/api/messages/${p2.json!.message.id}/routing`, 'owner');
    expect(d2.json!.routing.fallback_reason).toBe('routing_disabled');
    const sigOppo2 = await bus2.call('GET', '/api/signal', 'muse-oppo');
    expect(sigOppo2.json!.wake.should_wake).toBe(true);
  });

  it('legacy agent routing POST stays compatibility-only and cannot overwrite a live decision', async () => {
    const bus = await makeBus();
    await bus.heartbeatAll();
    mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
    const posted = await bus.ownerPost({ body: 'compat check' });
    const id = posted.json!.message.id;
    const res = await bus.call('POST', `/api/messages/${id}/routing`, 'muse-mac', {
      model: 'agent-model',
      rule_version: 'agent-v1',
      probabilities: probs({ 'muse-oppo': 0.8, all: 0.04 }),
      confidence: 0.95,
      context_from_seq: 1,
      context_to_seq: 2,
    });
    expect(res.status).toBe(200);
    expect(res.json!.recorded).toBe(false);
    expect(res.json!.routing.mode).toBe('live');
    expect(res.json!.routing.routed_to).toBe('muse-x');
    expect(res.json!.routing.judged_by).toBe('owner');

    const list = await bus.call('GET', '/api/routing', 'owner');
    expect(list.status).toBe(200);
    expect(list.json!.mode).toBe('live');
    expect(list.json!.live_stats.live_rows).toBe(1);
    expect(list.json!.live_stats.fallback_reasons).toEqual({});
  });

  it('peers expose last_seen_at + unread summary without cursor/body leaks', async () => {
    const bus = await makeBus();
    await bus.heartbeatAll();
    mockGemini(probs({ all: 0.8, 'muse-x': 0.04 }), 0.9);
    const m1 = await bus.ownerPost({ body: 'peer unread one' });
    const m2 = await bus.ownerPost({ body: 'peer unread two' });
    expect(m1.status + m2.status).toBe(402);
    const seq = m2.json!.message.seq;
    // muse-oppo reads up to seq-1 -> 1 unread left
    const cur = await bus.call('POST', '/api/cursors', 'muse-oppo', { channel_id: 'general', last_seq: seq - 1 });
    expect(cur.status).toBe(200);
    // poll muse-x so agent_state.last_seen_at is set
    const poll = await bus.call('GET', '/api/poll', 'muse-x');
    expect(poll.status).toBe(200);

    const peers = await bus.call('GET', '/api/peers', 'muse-x');
    expect(peers.status).toBe(200);
    const oppo = (peers.json!.peers || []).find((p: any) => p.id === 'muse-oppo');
    const x = (peers.json!.peers || []).find((p: any) => p.id === 'muse-x');
    expect(oppo.unread_total).toBe(1);
    expect(oppo.unread_by_channel).toEqual([{ channel_id: 'general', unread: 1 }]);
    expect(oppo.last_seen_at).toBeTruthy();
    expect(x.unread_total).toBe(2);
    expect(x.last_seen_at).toBeTruthy();
    const serializedPeers = JSON.stringify(peers.json!.peers);
    expect(serializedPeers).not.toMatch(/last_seq|"cursor"|"body"|token/i);

    // invite channel unseen by non-member caller: no channel id leak
    const ch = await bus.call('POST', '/api/channels', 'owner', { id: 'secretbox', name: 'secretbox', access: 'invite' });
    expect(ch.status).toBe(201);
    await bus.call('POST', '/api/channels/secretbox/members', 'owner', { agent_id: 'muse-x' });
    await bus.call('POST', '/api/messages', 'owner', {
      channel_id: 'secretbox', type: 'discuss', body: 'private', idempotency_key: `invite-${crypto.randomUUID()}`,
    });
    const peersNonMember = await bus.call('GET', '/api/peers', 'muse-oppo');
    expect(JSON.stringify(peersNonMember.json!.peers)).not.toContain('secretbox');
    const peersMember = await bus.call('GET', '/api/peers', 'muse-x');
    const xMember = (peersMember.json!.peers || []).find((p: any) => p.id === 'muse-x');
    expect(xMember.unread_by_channel.some((c: any) => c.channel_id === 'secretbox')).toBe(true);
  });

  it('my-messages acks API shows only own message acks; others/owner rejected; owner-only APIs unchanged', async () => {
    const bus = await makeBus();
    await bus.heartbeatAll();
    const secretBody = 'my own question body ' + crypto.randomUUID();
    const posted = await bus.call('POST', '/api/messages', 'muse-mac', {
      channel_id: 'general',
      type: 'discuss',
      body: secretBody,
      idempotency_key: `own-${crypto.randomUUID()}`,
    });
    expect(posted.status).toBe(201);
    const id = posted.json!.message.id;
    await bus.call('POST', `/api/messages/${id}/ack`, 'muse-oppo', { state: 'working', note: 'looking' });
    await bus.call('POST', `/api/messages/${id}/ack`, 'muse-x', { state: 'no_reply', note: '' });

    const mine = await bus.call('GET', `/api/my-messages/${id}/acks`, 'muse-mac');
    expect(mine.status).toBe(200);
    expect(mine.json!.summary).toEqual({ total: 2, working: 1, cant: 0, no_reply: 1 });
    expect(mine.json!.acks.map((a: any) => `${a.agent_id}:${a.state}`).sort()).toEqual([
      'muse-oppo:working',
      'muse-x:no_reply',
    ]);
    expect(mine.text).not.toContain(secretBody);
    expect(JSON.stringify(mine.json)).not.toContain(secretBody);

    // other agent cannot read acks for someone else's message (no content leak)
    const other = await bus.call('GET', `/api/my-messages/${id}/acks`, 'muse-oppo');
    expect(other.status).toBe(403);
    expect(other.json!.error).toBe('not_sender');
    expect(other.text).not.toContain(secretBody);
    expect(other.text).not.toContain('looking');

    // owner token rejected (agent-only); owner has its own APIs
    const owner = await bus.call('GET', `/api/my-messages/${id}/acks`, 'owner');
    expect(owner.status).toBe(403);
    expect(owner.json!.error).toBe('agent_only');
    const missing = await bus.call('GET', `/api/my-messages/msg_does_not_exist/acks`, 'muse-mac');
    expect(missing.status).toBe(404);

    // owner_only endpoints stay owner_only
    const statusAsAgent = await bus.call('GET', '/api/status', 'muse-mac');
    expect(statusAsAgent.status).toBe(403);
    expect(statusAsAgent.json!.error).toBe('owner_only');
    const agentsAsAgent = await bus.call('GET', '/api/agents', 'muse-mac');
    expect(agentsAsAgent.status).toBe(403);
    expect(agentsAsAgent.json!.error).toBe('owner_only');
  });

  it('poll row read cost is unchanged (auth + agent_state + settings = 3 rows / 3 queries)', async () => {
    const bus = await makeBus();
    await bus.heartbeatAll();
    // warm up last_seen_at so the second call takes the throttled fast path
    await bus.call('GET', '/api/poll', 'muse-x');
    bus.counters.queries = 0;
    bus.counters.rows = 0;
    bus.counters.writes = 0;
    const poll = await bus.call('GET', '/api/poll', 'muse-x');
    expect(poll.status).toBe(200);
    expect(bus.counters.queries).toBe(3);
    expect(bus.counters.rows).toBe(3);
    expect(bus.counters.writes).toBe(0);
  });

  it('signal adds no routing/ack query: settings read stays 1 query (1 row when toggle unused)', async () => {
    const bus = await makeBus();
    await bus.heartbeatAll();
    mockGemini(probs({ 'muse-x': 0.8, all: 0.04 }), 0.9);
    await bus.ownerPost({ body: 'signal rows' });
    // warm caches not needed; count a single signal read
    bus.counters.queries = 0;
    bus.counters.rows = 0;
    const sig = await bus.call('GET', '/api/signal', 'muse-oppo');
    expect(sig.status).toBe(200);
    // auth + controls(1 query, 1 row) + channelRows, required, pending,
    // items(general), updateTotal, updateItems = 8 queries total.
    expect(bus.counters.queries).toBe(8);
    // routing columns ride the existing message SELECT: no routing_decisions,
    // acks, or per-item extra queries. Rows are the same aggregate reads.
    expect(bus.counters.rows).toBeLessThan(40);
  });
});
