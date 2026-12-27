import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { sha256Hex } from '../src/auth';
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
    // routing disabled so deterministic wake/needs tests don't depend on Gemini
    ROUTING_ENABLED: '0',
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
    return { status: res.status, json: jsonObj, text };
  }
  async function createTask(body = 'gated task') {
    const r = await call('POST', '/api/messages', 'muse-mac', {
      channel_id: 'general',
      type: 'task',
      body,
      assignee_id: 'muse-oppo',
      task_status: 'todo',
      idempotency_key: `task-${crypto.randomUUID()}`,
    });
    expect(r.status).toBe(201);
    return r.json!.message;
  }
  return { raw, call, createTask };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase E: minimal task gate (decision record blocks task)', () => {
  it('owner gates a task; working ack / doing / done / dispatch rotate are blocked with 409 gate_open', async () => {
    const { call, createTask } = await makeBus();
    const task = await createTask();
    const agentGate = await call('POST', `/api/messages/${task.id}/gate`, 'muse-mac', { reason: 'nope' });
    expect(agentGate.status).toBe(403);
    expect(agentGate.json!.error).toBe('owner_only');

    const gated = await call('POST', `/api/messages/${task.id}/gate`, 'owner', { reason: 'owner decision needed' });
    expect(gated.status).toBe(201);
    expect(gated.json!.message.gate.status).toBe('open');
    expect(gated.json!.message.gate.reason).toBe('owner decision needed');

    const ack = await call('POST', `/api/messages/${task.id}/ack`, 'muse-oppo', { state: 'working' });
    expect(ack.status).toBe(409);
    expect(ack.json!.error).toBe('gate_open');

    const doing = await call('POST', `/api/messages/${task.id}/task`, 'muse-oppo', { status: 'doing' });
    expect(doing.status).toBe(409);
    expect(doing.json!.error).toBe('gate_open');

    const dispatch = await call('POST', `/api/messages/${task.id}/dispatch`, 'muse-oppo', {
      idempotency_key: `rotate-${crypto.randomUUID()}`,
    });
    expect(dispatch.status).toBe(409);
    expect(dispatch.json!.error).toBe('gate_open');

    // cant ack is allowed (it is a report, not execution)
    const cant = await call('POST', `/api/messages/${task.id}/ack`, 'muse-oppo', { state: 'cant', note: 'gated' });
    expect(cant.status).toBe(200);
    // gate on non-task / completed task rejected
    const discuss = await call('POST', '/api/messages', 'muse-mac', {
      channel_id: 'general', type: 'discuss', body: 'not a task', idempotency_key: `d-${crypto.randomUUID()}`,
    });
    const gateDiscuss = await call('POST', `/api/messages/${discuss.json!.message.id}/gate`, 'owner', {});
    expect(gateDiscuss.status).toBe(400);
    expect(gateDiscuss.json!.error).toBe('not_a_task');
  });

  it('Needs you shows the gate separately from Waiting and channel state becomes needs_decision; needs/resolve cannot clear it', async () => {
    const { call, createTask } = await makeBus();
    const task = await createTask('gated task in general');
    // a Waiting item in parallel (agent task waiting on CI)
    const waiting = await call('POST', '/api/messages', 'muse-mac', {
      channel_id: 'general',
      type: 'task',
      body: 'wait for ci',
      assignee_id: 'muse-oppo',
      task_status: 'todo',
      meta: { waiting: 'ci' },
      idempotency_key: `wait-${crypto.randomUUID()}`,
    });
    expect(waiting.status).toBe(201);
    await call('POST', `/api/messages/${task.id}/gate`, 'owner', { reason: 'decide first' });

    const ny = await call('GET', '/api/needs-you', 'owner');
    expect(ny.status).toBe(200);
    const gateItem = ny.json!.needs.find((n: any) => n.kind === 'gate');
    expect(gateItem).toBeTruthy();
    expect(gateItem.item_key).toBe(`gate:${task.id}`);
    expect(gateItem.waiting_on).toBe('owner');
    expect(ny.json!.waiting.some((w: any) => w.message_id === waiting.json!.message.id)).toBe(true);
    expect(ny.json!.waiting.some((w: any) => w.message_id === task.id)).toBe(false);

    const states = await call('GET', '/api/channel-states', 'owner');
    const gen = (states.json!.channels || []).find((c: any) => c.channel_id === 'general');
    expect(gen.state).toBe('needs_decision');
    expect(gen.needs_count).toBeGreaterThanOrEqual(1);

    // agent cannot resolve anything (owner_only 403)
    const agentResolve = await call('POST', '/api/needs/resolve', 'muse-mac', { item_key: `gate:${task.id}` });
    expect(agentResolve.status).toBe(403);
    expect(agentResolve.json!.error).toBe('owner_only');
    // owner cannot bypass the gate with generic resolve either
    const ownerResolve = await call('POST', '/api/needs/resolve', 'owner', { item_key: `gate:${task.id}` });
    expect(ownerResolve.status).toBe(400);
    expect(ownerResolve.json!.error).toBe('gate_requires_decision');
    const still = await call('GET', `/api/messages/${task.id}`, 'owner');
    expect(still.json!.message.gate.status).toBe('open');
  });

  it('non-owner cannot clear a gate via promote or decision (403); owner decision clears and unblocks', async () => {
    const { call, createTask } = await makeBus();
    const task = await createTask('gated task to clear');
    await call('POST', `/api/messages/${task.id}/gate`, 'owner', { reason: 'need owner go' });

    // decision writer agent (muse-mac) cannot clear through promote or decision source_id
    const agentPromote = await call('POST', `/api/messages/${task.id}/promote`, 'muse-mac', { body: 'agent decision' });
    expect(agentPromote.status).toBe(403);
    expect(agentPromote.json!.error).toBe('gate_owner_only');
    const agentDecision = await call('POST', '/api/messages', 'muse-mac', {
      channel_id: 'general',
      type: 'decision',
      body: 'agent decision',
      meta: { source_id: task.id },
      idempotency_key: `dec-agent-${crypto.randomUUID()}`,
    });
    expect(agentDecision.status).toBe(403);
    expect(agentDecision.json!.error).toBe('gate_owner_only');
    // gate still open, still blocked
    const blocked = await call('POST', `/api/messages/${task.id}/ack`, 'muse-oppo', { state: 'working' });
    expect(blocked.status).toBe(409);

    // owner promotes -> decision recorded -> gate cleared
    const ownerPromote = await call('POST', `/api/messages/${task.id}/promote`, 'owner', { body: 'owner decided: go' });
    expect(ownerPromote.status).toBe(201);
    const decisionId = ownerPromote.json!.message.id;
    const after = await call('GET', `/api/messages/${task.id}`, 'owner');
    expect(after.json!.message.gate.status).toBe('cleared');
    expect(after.json!.message.gate.decision_id).toBe(decisionId);
    const ack = await call('POST', `/api/messages/${task.id}/ack`, 'muse-oppo', { state: 'working' });
    expect(ack.status).toBe(200);
    const doing = await call('POST', `/api/messages/${task.id}/task`, 'muse-oppo', { status: 'doing' });
    expect(doing.status).toBe(200);
  });

  it('owner direct decision message with meta.source_id also clears the gate', async () => {
    const { call, createTask } = await makeBus();
    const task = await createTask('gated direct decision');
    await call('POST', `/api/messages/${task.id}/gate`, 'owner', { reason: 'direct' });
    const dec = await call('POST', '/api/messages', 'owner', {
      channel_id: 'general',
      type: 'decision',
      body: 'owner decision recorded directly',
      meta: { source_id: task.id },
      idempotency_key: `dec-owner-${crypto.randomUUID()}`,
    });
    expect(dec.status).toBe(201);
    const after = await call('GET', `/api/messages/${task.id}`, 'owner');
    expect(after.json!.message.gate.status).toBe('cleared');
    expect(after.json!.message.gate.decision_id).toBe(dec.json!.message.id);
    const ack = await call('POST', `/api/messages/${task.id}/ack`, 'muse-oppo', { state: 'working' });
    expect(ack.status).toBe(200);
  });

  it('gate is distinct from ask: ask answer wakes the questioner and never clears a gate; decision never answers an ask', async () => {
    const { call, createTask } = await makeBus();
    const task = await createTask('gated task for ask distinction');
    await call('POST', `/api/messages/${task.id}/gate`, 'owner', { reason: 'gate holds task' });

    // ask from an agent to owner (options)
    const ask = await call('POST', '/api/messages', 'muse-oppo', {
      channel_id: 'general',
      type: 'ask',
      body: 'which option?',
      meta: { options: ['A', 'B'] },
      idempotency_key: `ask-${crypto.randomUUID()}`,
    });
    expect(ask.status).toBe(201);
    const askId = ask.json!.message.id;
    expect(ask.json!.message.type).toBe('ask');
    expect(ask.json!.message.gate).toBeNull();

    const ny = await call('GET', '/api/needs-you', 'owner');
    expect(ny.json!.needs.some((n: any) => n.kind === 'ask' && n.message_id === askId)).toBe(true);
    expect(ny.json!.needs.some((n: any) => n.kind === 'gate' && n.message_id === task.id)).toBe(true);

    // gate task is not an ask
    const notAsk = await call('POST', `/api/asks/${task.id}/answer`, 'owner', { option_index: 0 });
    expect(notAsk.status).toBe(400);
    expect(notAsk.json!.error).toBe('not_an_ask');
    // agent cannot answer ask (owner only 403)
    const agentAnswer = await call('POST', `/api/asks/${askId}/answer`, 'muse-oppo', { option_index: 0 });
    expect(agentAnswer.status).toBe(403);

    // answering the ask wakes the questioner and leaves the gate open/blocked
    const answered = await call('POST', `/api/asks/${askId}/answer`, 'owner', { option_index: 0 });
    expect(answered.status).toBe(200);
    expect(answered.json!.message.ask_status).toBe('answered');
    const sig = await call('GET', '/api/signal', 'muse-oppo');
    expect(JSON.stringify(sig.json!.wake.reasons)).toContain('update:ask_answer');
    const gateMsg = await call('GET', `/api/messages/${task.id}`, 'owner');
    expect(gateMsg.json!.message.gate.status).toBe('open');
    const blocked = await call('POST', `/api/messages/${task.id}/ack`, 'muse-oppo', { state: 'working' });
    expect(blocked.status).toBe(409);

    // a second ask stays pending; owner decision clearing the gate does not answer it
    const ask2 = await call('POST', '/api/messages', 'muse-oppo', {
      channel_id: 'general', type: 'ask', body: 'second ask', meta: { options: ['X', 'Y'] }, idempotency_key: `ask2-${crypto.randomUUID()}`,
    });
    expect(ask2.status).toBe(201);
    const dec = await call('POST', `/api/messages/${task.id}/promote`, 'owner', { body: 'gate decision only' });
    expect(dec.status).toBe(201);
    const ask2After = await call('GET', `/api/messages/${ask2.json!.message.id}`, 'owner');
    expect(ask2After.json!.message.ask_status).toBe('pending');
    const ack = await call('POST', `/api/messages/${task.id}/ack`, 'muse-oppo', { state: 'working' });
    expect(ack.status).toBe(200);
  });
});
