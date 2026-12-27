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
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      return Promise.all(stmts.map((st) => st.run()));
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

function iso(msFromNow: number) {
  return new Date(Date.now() + msFromNow).toISOString();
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
  async function post(actor: string, over: Record<string, unknown> = {}) {
    return call('POST', '/api/messages', actor, {
      channel_id: 'general',
      type: 'discuss',
      body: `${actor} msg`,
      idempotency_key: `m-${crypto.randomUUID()}`,
      ...over,
    });
  }
  async function needs() {
    const r = await call('GET', '/api/needs-you', 'owner');
    return { status: r.status, ...(r.json || {}) } as Record<string, any>;
  }
  async function heartbeat(agent: string, over: Record<string, unknown> = {}) {
    return call('POST', '/api/heartbeat', agent, {
      interval_ms: 15000,
      last_success_at: new Date().toISOString(),
      next_planned_at: iso(10 * 60 * 1000),
      ...over,
    });
  }
  async function heartbeatAlive() {
    for (const id of AGENT_IDS) await heartbeat(id);
  }
  async function backdateMessage(id: string, msAgo: number) {
    const isoOld = new Date(Date.now() - msAgo).toISOString();
    raw.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(isoOld, id);
    return isoOld;
  }
  return { raw, call, post, needs, heartbeat, heartbeatAlive, backdateMessage };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Needs you lifecycle (auto disappearance per kind)', () => {
  it('approval waits for owner decision and disappears on approve/deny', async () => {
    const { call, post, needs } = await makeBus();
    const ap = await post('muse-mac', { type: 'approval_request', body: 'approve me?' });
    expect(ap.status).toBe(201);
    const id = ap.json!.message.id;
    let ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'approval_request' && n.message_id === id)).toBe(true);
    const decided = await call('POST', `/api/approvals/${id}/decision`, 'owner', { decision: 'approved' });
    expect(decided.status).toBe(200);
    ny = await needs();
    expect(ny.needs.some((n: any) => n.message_id === id)).toBe(false);
  });

  it('ask disappears on answer; multiple expired asks aggregate to 1 per channel and shrink as answered', async () => {
    const { call, post, needs } = await makeBus();
    const ask = await post('muse-mac', { type: 'ask', body: 'choose', meta: { options: ['A', 'B'] } });
    const askId = ask.json!.message.id;
    let ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'ask' && n.message_id === askId && !n.expired)).toBe(true);
    await call('POST', `/api/asks/${askId}/answer`, 'owner', { option_index: 0 });
    ny = await needs();
    expect(ny.needs.some((n: any) => n.message_id === askId)).toBe(false);

    const expiredIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await post('muse-mac', {
        type: 'ask',
        body: `old ask ${i}`,
        meta: { options: ['yes', 'no'], deadline: '2020-01-01T00:00:00Z' },
      });
      expiredIds.push(r.json!.message.id);
    }
    ny = await needs();
    const expired = ny.needs.filter((n: any) => n.kind === 'ask' && n.expired === true);
    expect(expired.length).toBe(1); // aggregated per channel
    expect(expired[0].meta.aggregated_count).toBe(3);
    expect(expired[0].meta.aggregated_message_ids.sort()).toEqual([...expiredIds].sort());
    expect(ny.by_kind.ask).toBe(1);

    // answer the representative -> count shrinks 3 -> 2 -> 1 -> gone
    await call('POST', `/api/asks/${expired[0].message_id}/answer`, 'owner', { option_index: 0 });
    ny = await needs();
    let exp2 = ny.needs.filter((n: any) => n.kind === 'ask' && n.expired === true);
    expect(exp2.length).toBe(1);
    expect(exp2[0].meta.aggregated_count).toBe(2);
    await call('POST', `/api/asks/${exp2[0].message_id}/answer`, 'owner', { option_index: 0 });
    ny = await needs();
    exp2 = ny.needs.filter((n: any) => n.kind === 'ask' && n.expired === true);
    expect(exp2.length).toBe(1);
    expect(exp2[0].message_id).toBe(expiredIds[0]); // single remains as original item
    await call('POST', `/api/asks/${exp2[0].message_id}/answer`, 'owner', { option_index: 0 });
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'ask' && n.expired === true)).toBe(false);
  });

  it('gate disappears when owner decision is recorded in the same thread (or via source_id)', async () => {
    const { call, post, needs } = await makeBus();
    const root = await post('owner', { body: 'thread root' });
    const rootId = root.json!.message.id;
    const task = await post('muse-mac', { type: 'task', body: 'gated task', assignee_id: 'muse-oppo', task_status: 'todo', thread_id: rootId });
    const taskId = task.json!.message.id;
    const gate = await call('POST', `/api/messages/${taskId}/gate`, 'owner', { reason: 'wait decision' });
    expect(gate.status).toBe(201);
    let ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'gate' && n.message_id === taskId)).toBe(true);
    // owner decision as a thread reply (no meta.source_id) clears the thread gate
    const dec = await post('owner', { type: 'decision', body: 'owner decision in thread', thread_id: rootId });
    expect(dec.status).toBe(201);
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'gate' && n.message_id === taskId)).toBe(false);
    const msg = await call('GET', `/api/messages/${taskId}`, 'owner');
    expect(msg.json!.message.gate.status).toBe('cleared');
    expect(msg.json!.message.gate.decision_id).toBe(dec.json!.message.id);
    const ack = await call('POST', `/api/messages/${taskId}/ack`, 'muse-oppo', { state: 'working' });
    expect(ack.status).toBe(200);
  });

  it('ack_cant disappears when same agent changes ack or task is reassigned to another agent', async () => {
    const { call, post, needs } = await makeBus();
    const t1 = await post('muse-mac', { type: 'task', body: 'cant then no_reply', assignee_id: 'muse-oppo', task_status: 'todo' });
    const id1 = t1.json!.message.id;
    await call('POST', `/api/messages/${id1}/ack`, 'muse-oppo', { state: 'cant', note: 'blocked' });
    let ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'ack_cant' && n.message_id === id1)).toBe(true);
    await call('POST', `/api/messages/${id1}/ack`, 'muse-oppo', { state: 'no_reply', note: '' });
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'ack_cant' && n.message_id === id1)).toBe(false);

    const t2 = await post('muse-mac', { type: 'task', body: 'cant then reassigned', assignee_id: 'muse-oppo', task_status: 'todo' });
    const id2 = t2.json!.message.id;
    await call('POST', `/api/messages/${id2}/ack`, 'muse-oppo', { state: 'cant', note: 'blocked' });
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'ack_cant' && n.message_id === id2)).toBe(true);
    const reass = await call('POST', `/api/messages/${id2}/assign`, 'owner', { assignee_id: 'muse-x' });
    expect(reass.status).toBe(200);
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'ack_cant' && n.message_id === id2)).toBe(false);
  });

  it('stale_working clears on fresh working/other ack or task done; non-task stale clears on ack update', async () => {
    const { call, post, needs, raw, backdateMessage } = await makeBus();
    const task = await post('muse-mac', { type: 'task', body: 'long task', assignee_id: 'muse-oppo', task_status: 'todo' });
    const id = task.json!.message.id;
    const dispatchId = task.json!.message.dispatch_id;
    await call('POST', `/api/messages/${id}/ack`, 'muse-oppo', { state: 'working' });
    const oldIso = await backdateMessage(id, 2 * 3600 * 1000);
    raw.prepare("UPDATE acks SET updated_at = ? WHERE message_id = ? AND agent_id = 'muse-oppo'").run(oldIso, id);
    raw.prepare("UPDATE task_dispatches SET created_at = ?, updated_at = ? WHERE message_id = ?").run(oldIso, oldIso, id);
    let ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'stale_working' && n.message_id === id)).toBe(true);
    // fresh working ack clears stale
    await call('POST', `/api/messages/${id}/ack`, 'muse-oppo', { state: 'working' });
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'stale_working' && n.message_id === id)).toBe(false);
    // backdate again -> returns, then assignee acks no_reply -> clears (cant/no_reply closes stale)
    const oldIso2 = await backdateMessage(id, 2 * 3600 * 1000);
    raw.prepare("UPDATE acks SET updated_at = ? WHERE message_id = ? AND agent_id = 'muse-oppo'").run(oldIso2, id);
    raw.prepare("UPDATE task_dispatches SET created_at = ?, updated_at = ? WHERE message_id = ?").run(oldIso2, oldIso2, id);
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'stale_working' && n.message_id === id)).toBe(true);
    await call('POST', `/api/messages/${id}/ack`, 'muse-oppo', { state: 'no_reply', note: '' });
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'stale_working' && n.message_id === id)).toBe(false);

    // task done clears stale
    const task2 = await post('muse-mac', { type: 'task', body: 'done task', assignee_id: 'muse-oppo', task_status: 'todo' });
    const id2 = task2.json!.message.id;
    const dsp2 = task2.json!.message.dispatch_id;
    await call('POST', `/api/messages/${id2}/ack`, 'muse-oppo', { state: 'working' });
    const oldIso3 = await backdateMessage(id2, 2 * 3600 * 1000);
    raw.prepare("UPDATE acks SET updated_at = ? WHERE message_id = ? AND agent_id = 'muse-oppo'").run(oldIso3, id2);
    raw.prepare("UPDATE task_dispatches SET created_at = ?, updated_at = ? WHERE message_id = ?").run(oldIso3, oldIso3, id2);
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'stale_working' && n.message_id === id2)).toBe(true);
    const done = await call('POST', `/api/messages/${id2}/task`, 'muse-oppo', {
      status: 'done', dispatch_id: dsp2,
      worker_done: { outcome: 'succeeded', summary: 'done', files_modified: ['x'], test_results: 'ok', remaining: '' },
    });
    expect(done.status).toBe(200);
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'stale_working' && n.message_id === id2)).toBe(false);

    // non-task working ack stale -> refresh clears; ack change clears
    const disc = await post('owner', { body: 'discuss working' });
    const discId = disc.json!.message.id;
    await call('POST', `/api/messages/${discId}/ack`, 'muse-oppo', { state: 'working' });
    const oldIso4 = await backdateMessage(discId, 2 * 3600 * 1000);
    raw.prepare("UPDATE acks SET updated_at = ? WHERE message_id = ? AND agent_id = 'muse-oppo'").run(oldIso4, discId);
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'stale_working' && n.message_id === discId)).toBe(true);
    await call('POST', `/api/messages/${discId}/ack`, 'muse-oppo', { state: 'working' });
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'stale_working' && n.message_id === discId)).toBe(false);
    const oldIso5 = await backdateMessage(discId, 2 * 3600 * 1000);
    raw.prepare("UPDATE acks SET updated_at = ? WHERE message_id = ? AND agent_id = 'muse-oppo'").run(oldIso5, discId);
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'stale_working' && n.message_id === discId)).toBe(true);
    await call('POST', `/api/messages/${discId}/ack`, 'muse-oppo', { state: 'no_reply', note: '' });
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'stale_working' && n.message_id === discId)).toBe(false);
    void dispatchId;
  });

  it('agent_stale disappears on heartbeat recovery; archived channel items disappear; discuss clears on owner reply', async () => {
    const { call, post, needs, heartbeat } = await makeBus();
    await heartbeat('muse-mac', { last_success_at: iso(-10 * 60 * 1000), next_planned_at: iso(-5 * 60 * 1000) });
    let ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'agent_stale' && n.waiting_on === 'muse-mac')).toBe(true);
    await heartbeat('muse-mac');
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'agent_stale' && n.waiting_on === 'muse-mac')).toBe(false);

    // archived channel excluded
    const ch = await call('POST', '/api/channels', 'owner', { id: 'arch-needs', name: 'arch', access: 'open' });
    expect(ch.status).toBe(201);
    const ask = await post('muse-mac', { channel_id: 'arch-needs', type: 'ask', body: 'in archive', meta: { options: ['a', 'b'] } });
    expect(ask.status).toBe(201);
    ny = await needs();
    expect(ny.needs.some((n: any) => n.message_id === ask.json!.message.id)).toBe(true);
    const arch = await call('POST', '/api/channels/arch-needs/archive', 'owner', {});
    expect(arch.status).toBe(200);
    ny = await needs();
    expect(ny.needs.some((n: any) => n.message_id === ask.json!.message.id)).toBe(false);

    // owner-assigned discuss disappears when owner replies in thread
    const disc = await post('muse-mac', { body: 'owner please reply', assignee_id: 'owner' });
    const discId = disc.json!.message.id;
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'discuss' && n.message_id === discId)).toBe(true);
    const reply = await post('owner', { body: 'answered', thread_id: discId });
    expect(reply.status).toBe(201);
    ny = await needs();
    expect(ny.needs.some((n: any) => n.kind === 'discuss' && n.message_id === discId)).toBe(false);
  });

  it('channel states / badge / pane counts are consistent including agent_stale without messages', async () => {
    const { call, post, needs, heartbeat } = await makeBus();
    await heartbeat('muse-mac');
    await heartbeat('muse-oppo');
    // muse-x silent with no messages -> fallback general
    await heartbeat('muse-x', { last_success_at: iso(-10 * 60 * 1000), next_planned_at: iso(-5 * 60 * 1000) });
    await post('muse-mac', { type: 'ask', body: 'q', meta: { options: ['a', 'b'] } });
    await post('muse-mac', { body: 'to owner', assignee_id: 'owner' });
    const ny = await needs();
    const status = await call('GET', '/api/status', 'owner');
    const cs = await call('GET', '/api/channel-states', 'owner');
    const sumChannelNeeds = (cs.json!.channels || []).reduce((a: number, c: any) => a + Number(c.needs_count || 0), 0);
    const sumStatusChannelNeeds = (status.json!.channel_states || []).reduce((a: number, c: any) => a + Number(c.needs_count || 0), 0);
    expect(ny.counts.needs).toBe(ny.items.length);
    expect(ny.counts.needs).toBe(Object.values(ny.by_kind).reduce((a: number, v: any) => a + Number(v), 0));
    expect(sumChannelNeeds).toBe(ny.counts.needs);
    expect(sumStatusChannelNeeds).toBe(status.json!.counts.needs_you);
    expect(status.json!.counts.needs_you).toBe(ny.counts.needs);
    expect(status.json!.counts.needs_you_by_kind).toEqual(ny.by_kind);
    expect(status.json!.needs_you.length).toBe(ny.items.length);
  });
});

describe('Needs you bulk cleanup (owner only, dry-run -> apply)', () => {
  it('dry-run lists eligible old manual-resolvable items; apply resolves only those and preserves gate/ask/approval/agent_stale/recent', async () => {
    const { raw, call, post, needs, heartbeat, backdateMessage } = await makeBus();
    await heartbeat('muse-mac');
    await heartbeat('muse-oppo');
    await heartbeat('muse-x', { last_success_at: iso(-10 * 60 * 1000), next_planned_at: iso(-5 * 60 * 1000) });

    // old manual-resolvable items (age 100h)
    const oldDiscuss = await post('muse-mac', { body: 'old to owner', assignee_id: 'owner' });
    await backdateMessage(oldDiscuss.json!.message.id, 100 * 3600 * 1000);
    const oldCantTask = await post('muse-mac', { type: 'task', body: 'old cant', assignee_id: 'muse-oppo', task_status: 'todo' });
    await call('POST', `/api/messages/${oldCantTask.json!.message.id}/ack`, 'muse-oppo', { state: 'cant', note: 'old' });
    const cantOld = await backdateMessage(oldCantTask.json!.message.id, 100 * 3600 * 1000);
    raw.prepare("UPDATE acks SET updated_at = ? WHERE message_id = ? AND agent_id = 'muse-oppo'").run(cantOld, oldCantTask.json!.message.id);
    const oldStaleTask = await post('muse-mac', { type: 'task', body: 'old stale', assignee_id: 'muse-oppo', task_status: 'todo' });
    await call('POST', `/api/messages/${oldStaleTask.json!.message.id}/ack`, 'muse-oppo', { state: 'working' });
    const oldIso = await backdateMessage(oldStaleTask.json!.message.id, 100 * 3600 * 1000);
    raw.prepare("UPDATE acks SET updated_at = ? WHERE message_id = ? AND agent_id = 'muse-oppo'").run(oldIso, oldStaleTask.json!.message.id);
    raw.prepare('UPDATE task_dispatches SET created_at = ?, updated_at = ? WHERE message_id = ?').run(oldIso, oldIso, oldStaleTask.json!.message.id);
    // recent manual-resolvable item
    const recentDiscuss = await post('muse-mac', { body: 'recent to owner', assignee_id: 'owner' });
    // excluded kinds (old too)
    const oldApproval = await post('muse-mac', { type: 'approval_request', body: 'old approval' });
    await backdateMessage(oldApproval.json!.message.id, 100 * 3600 * 1000);
    const oldExpiredAsk = await post('muse-mac', { type: 'ask', body: 'old expired', meta: { options: ['a', 'b'], deadline: '2020-01-01T00:00:00Z' } });
    await backdateMessage(oldExpiredAsk.json!.message.id, 100 * 3600 * 1000);
    const gateTask = await post('muse-mac', { type: 'task', body: 'old gate', assignee_id: 'muse-oppo', task_status: 'todo' });
    await call('POST', `/api/messages/${gateTask.json!.message.id}/gate`, 'owner', { reason: 'old gate' });
    await backdateMessage(gateTask.json!.message.id, 100 * 3600 * 1000);

    // need to adjust stale ack timestamps too (db raw access via importing makeBus return not accessible); use separate bus raw from closure? we need raw; reconstruct via makeBus return
    // (we can't access raw from this test alias; use a fresh helper below)
    const nyBefore = await needs();
    expect(nyBefore.needs.some((n: any) => n.kind === 'discuss' && n.message_id === oldDiscuss.json!.message.id)).toBe(true);

    const dry = await call('POST', '/api/needs/cleanup', 'owner', {});
    expect(dry.status).toBe(200);
    expect(dry.json!.dry_run).toBe(true);
    expect(dry.json!.eligible).toBeGreaterThanOrEqual(3); // old discuss/cant/stale
    expect(dry.json!.eligible_by_kind.discuss).toBeGreaterThanOrEqual(1);
    expect(dry.json!.eligible_by_kind.ack_cant).toBeGreaterThanOrEqual(1);
    expect(dry.json!.excluded.non_resolvable_or_unselected_by_kind.gate).toBeGreaterThanOrEqual(1);
    expect(dry.json!.excluded.non_resolvable_or_unselected_by_kind.ask).toBeGreaterThanOrEqual(1);
    expect(dry.json!.excluded.non_resolvable_or_unselected_by_kind.approval_request).toBeGreaterThanOrEqual(1);
    expect(dry.json!.excluded.non_resolvable_or_unselected_by_kind.agent_stale).toBeGreaterThanOrEqual(1);
    expect(dry.json!.excluded.recent_by_kind.discuss).toBeGreaterThanOrEqual(1);
    expect(dry.json!.samples.some((s: any) => s.message_id === oldDiscuss.json!.message.id)).toBe(true);
    // dry-run did not change the snapshot
    const nyAfterDry = await needs();
    expect(nyAfterDry.counts.needs).toBe(nyBefore.counts.needs);

    const agentDeny = await call('POST', '/api/needs/cleanup', 'muse-mac', { apply: true });
    expect(agentDeny.status).toBe(403);
    expect(agentDeny.json!.error).toBe('owner_only');

    const apply = await call('POST', '/api/needs/cleanup', 'owner', { apply: true, older_than_hours: 72 });
    expect(apply.status).toBe(200);
    expect(apply.json!.dry_run).toBe(false);
    expect(apply.json!.resolved).toBeGreaterThanOrEqual(3);
    expect(apply.json!.resolved_by_kind.discuss).toBeGreaterThanOrEqual(1);
    expect(apply.json!.resolved_by_kind.ack_cant).toBeGreaterThanOrEqual(1);
    const nyAfter = await needs();
    expect(nyAfter.needs.some((n: any) => n.message_id === oldDiscuss.json!.message.id)).toBe(false);
    expect(nyAfter.needs.some((n: any) => n.kind === 'ack_cant' && n.message_id === oldCantTask.json!.message.id)).toBe(false);
    expect(nyAfter.needs.some((n: any) => n.kind === 'stale_working' && n.message_id === oldStaleTask.json!.message.id)).toBe(false);
    // preserved excluded/recent
    expect(nyAfter.needs.some((n: any) => n.kind === 'gate' && n.message_id === gateTask.json!.message.id)).toBe(true);
    expect(nyAfter.needs.some((n: any) => n.kind === 'approval_request' && n.message_id === oldApproval.json!.message.id)).toBe(true);
    expect(nyAfter.needs.some((n: any) => n.kind === 'ask' && n.message_id === oldExpiredAsk.json!.message.id)).toBe(true);
    expect(nyAfter.needs.some((n: any) => n.kind === 'agent_stale')).toBe(true);
    expect(nyAfter.needs.some((n: any) => n.kind === 'discuss' && n.message_id === recentDiscuss.json!.message.id)).toBe(true);

    const again = await call('POST', '/api/needs/cleanup', 'owner', { apply: true, older_than_hours: 72 });
    expect(again.json!.resolved).toBe(0);
    const bad = await call('POST', '/api/needs/cleanup', 'owner', { older_than_hours: 0 });
    expect(bad.status).toBe(400);
  });
});
