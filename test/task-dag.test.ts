import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { sha256Hex } from '../src/auth';
import { renderAppHtml } from '../src/web';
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

const TOKENS: Record<string, string> = {
  owner: 'test-owner-token',
  'agent-a': 'test-token-a',
  'agent-b': 'test-token-b',
  'agent-c': 'test-token-c',
};

async function makeBus() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(schemaSql);
  for (const id of ['agent-a', 'agent-b', 'agent-c']) {
    raw
      .prepare("INSERT INTO agents (id, name, role, token_hash) VALUES (?, ?, 'muse', ?)")
      .run(id, id, await sha256Hex(TOKENS[id]));
  }
  const env = {
    DB: d1(raw),
    OWNER_TOKEN: TOKENS.owner,
    DECISION_WRITER: 'agent-a',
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
    try { jsonObj = JSON.parse(text); } catch { jsonObj = null; }
    return { status: res.status, json: jsonObj, text };
  }
  async function createTask(over: Record<string, unknown> = {}, actor = 'owner') {
    const r = await call('POST', '/api/messages', actor, {
      channel_id: 'general',
      type: 'task',
      body: 'task body',
      assignee_id: 'agent-b',
      task_status: 'todo',
      idempotency_key: `task-${crypto.randomUUID()}`,
      ...over,
    });
    return r;
  }
  async function completeTask(id: string, dispatchId: string, actor = 'agent-b') {
    return call('POST', `/api/messages/${id}/task`, actor, {
      status: 'done',
      dispatch_id: dispatchId,
      worker_done: {
        outcome: 'succeeded',
        summary: 'done',
        files_modified: ['x'],
        test_results: 'ok',
        remaining: '',
      },
    });
  }
  async function setCursor(actor: string, lastSeq: number) {
    return call('POST', '/api/cursors', actor, { channel_id: 'general', last_seq: lastSeq });
  }
  return { raw, call, createTask, completeTask, setCursor };
}

describe('Task DAG: blocked_by dependency waiting and automatic unblock', () => {
  it('blocked successor has no dispatch/wake, appears in Waiting (not Needs you), unblocks when blocker is done', async () => {
    const { raw, call, createTask, completeTask, setCursor } = await makeBus();
    // Blocker task A: owned by owner, assigned to agent-a.
    const a = await createTask({ body: 'prerequisite A', assignee_id: 'agent-a' });
    expect(a.status).toBe(201);
    const aId = a.json!.message.id as string;
    const aDispatch = a.json!.message.dispatch_id as string;
    expect(typeof aDispatch).toBe('string');
    expect(a.json!.message.blocked).toBe(false);
    expect(a.json!.message.blocked_by).toEqual([]);
    // Agent-b reads up to A so only the blocked successor is in question.
    await setCursor('agent-b', a.json!.message.seq);

    // Successor B depends on A.
    const b = await createTask({ body: 'successor B', blocked_by: [aId], assignee_id: 'agent-b' });
    expect(b.status).toBe(201);
    const bId = b.json!.message.id as string;
    expect(b.json!.message.blocked).toBe(true);
    expect(b.json!.message.blocked_by).toEqual([aId]);
    expect(b.json!.message.task_status).toBe('todo');
    expect(b.json!.message.dispatch_id).toBeNull();
    const activeB = raw.prepare("SELECT COUNT(*) AS n FROM task_dispatches WHERE message_id = ? AND status = 'active'").get(bId) as any;
    expect(activeB.n).toBe(0);

    // Signal must not dispatch/wake agent-b for the blocked successor.
    const sigBefore = await call('GET', '/api/signal', 'agent-b');
    expect(sigBefore.status).toBe(200);
    expect(sigBefore.json!.pending_tasks).toBe(0);
    expect(sigBefore.json!.required_ack_ids).toEqual([]);
    expect(sigBefore.json!.unread).toBe(0);
    expect((sigBefore.json!.items || []).some((i: any) => i.id === bId)).toBe(false);
    expect(sigBefore.json!.wake.should_wake).toBe(false);

    // Waiting pane shows the dependency and which task is awaited; Needs you does not.
    const ny = await call('GET', '/api/needs-you', 'owner');
    expect(ny.status).toBe(200);
    const waitItem = (ny.json!.waiting || []).find((w: any) => w.message_id === bId);
    expect(waitItem).toBeTruthy();
    expect(waitItem.wait_type).toBe('task_dependency');
    expect(waitItem.blocked_by).toEqual([aId]);
    expect(waitItem.waiting_on).toContain(aId);
    expect(waitItem.waiting_on_tasks[0]).toMatchObject({ id: aId, status: 'todo' });
    expect(String(waitItem.title)).toContain('依存待ち');
    expect(String(waitItem.detail)).toContain(aId);
    expect(String(waitItem.detail)).toContain('prerequisite A');
    expect((ny.json!.needs || []).some((n: any) => n.message_id === bId)).toBe(false);

    // Working/doing/dispatch are blocked with a dependency error (not gate_open).
    const ack = await call('POST', `/api/messages/${bId}/ack`, 'agent-b', { state: 'working' });
    expect(ack.status).toBe(409);
    expect(ack.json!.error).toBe('blocked_by_dependency');
    expect(ack.json!.error).not.toBe('gate_open');
    const doing = await call('POST', `/api/messages/${bId}/task`, 'agent-b', { status: 'doing' });
    expect(doing.status).toBe(409);
    expect(doing.json!.error).toBe('blocked_by_dependency');
    const rotate = await call('POST', `/api/messages/${bId}/dispatch`, 'agent-b', {
      idempotency_key: `rot-${crypto.randomUUID()}`,
    });
    expect(rotate.status).toBe(409);
    expect(rotate.json!.error).toBe('blocked_by_dependency');
    const working = await call('GET', '/api/working', 'agent-b');
    expect((working.json!.items || []).some((i: any) => i.message_id === bId)).toBe(false);

    // Owner cannot bypass dependency Waiting with generic resolve.
    const resolveWait = await call('POST', '/api/needs/resolve', 'owner', { item_key: `waiting:${bId}` });
    expect(resolveWait.status).toBe(400);
    expect(resolveWait.json!.error).toBe('task_dependency');

    // Complete A -> B automatically unblocks with a fresh active dispatch.
    const doneA = await completeTask(aId, aDispatch, 'agent-a');
    expect(doneA.status).toBe(200);
    expect(doneA.json!.unblocked).toEqual([bId]);
    const bAfter = await call('GET', `/api/messages/${bId}`, 'owner');
    expect(bAfter.json!.message.blocked).toBe(false);
    expect(bAfter.json!.message.blocked_by).toEqual([aId]);
    expect(typeof bAfter.json!.message.dispatch_id).toBe('string');
    expect(bAfter.json!.message.dispatch_id).not.toBeNull();
    const activeAfter = raw.prepare("SELECT COUNT(*) AS n FROM task_dispatches WHERE message_id = ? AND status = 'active'").get(bId) as any;
    expect(activeAfter.n).toBe(1);
    const nyAfter = await call('GET', '/api/needs-you', 'owner');
    expect((nyAfter.json!.waiting || []).some((w: any) => w.message_id === bId)).toBe(false);

    // Signal now delivers B and wakes the assignee.
    const sigAfter = await call('GET', '/api/signal', 'agent-b');
    expect(sigAfter.json!.pending_tasks).toBe(1);
    expect(sigAfter.json!.required_ack_ids).toContain(bId);
    expect((sigAfter.json!.items || []).some((i: any) => i.id === bId)).toBe(true);
    expect(sigAfter.json!.wake.should_wake).toBe(true);

    // Working ack/task progress are now allowed.
    const ackOk = await call('POST', `/api/messages/${bId}/ack`, 'agent-b', { state: 'working' });
    expect(ackOk.status).toBe(200);
    const doingOk = await call('POST', `/api/messages/${bId}/task`, 'agent-b', { status: 'doing' });
    expect(doingOk.status).toBe(200);
  });

  it('multiple blockers: only unblocks after every dependency is done; already-done deps dispatch immediately', async () => {
    const { call, createTask, completeTask } = await makeBus();
    const a = await createTask({ body: 'blocker A', assignee_id: 'agent-a' });
    const b = await createTask({ body: 'blocker B', assignee_id: 'agent-a' });
    const aId = a.json!.message.id, aDsp = a.json!.message.dispatch_id;
    const bId = b.json!.message.id, bDsp = b.json!.message.dispatch_id;

    const c = await createTask({ body: 'multi dependent', blocked_by: [aId, bId], assignee_id: 'agent-b' });
    const cId = c.json!.message.id;
    expect(c.json!.message.blocked).toBe(true);

    const doneA = await completeTask(aId, aDsp, 'agent-a');
    expect(doneA.status).toBe(200);
    expect(doneA.json!.unblocked).toEqual([]);
    let cNow = await call('GET', `/api/messages/${cId}`, 'owner');
    expect(cNow.json!.message.blocked).toBe(true);
    expect(cNow.json!.message.dispatch_id).toBeNull();

    const doneB = await completeTask(bId, bDsp, 'agent-a');
    expect(doneB.status).toBe(200);
    expect(doneB.json!.unblocked).toEqual([cId]);
    cNow = await call('GET', `/api/messages/${cId}`, 'owner');
    expect(cNow.json!.message.blocked).toBe(false);
    expect(typeof cNow.json!.message.dispatch_id).toBe('string');

    // Creating a task whose blocker is already done starts dispatchable immediately.
    const d = await createTask({ body: 'post-done dependent', blocked_by: [aId], assignee_id: 'agent-b' });
    expect(d.status).toBe(201);
    expect(d.json!.message.blocked).toBe(false);
    expect(d.json!.message.blocked_by).toEqual([aId]);
    expect(typeof d.json!.message.dispatch_id).toBe('string');
  });

  it('rejects cycles, self-dependency, missing/non-task blockers, and preserves existing dependency checks', async () => {
    const { call, createTask } = await makeBus();
    const a = await createTask({ body: 'A', assignee_id: 'agent-a' });
    const b = await createTask({ body: 'B', assignee_id: 'agent-a' });
    const aId = a.json!.message.id, bId = b.json!.message.id;
    const aDsp = a.json!.message.dispatch_id;

    // A now depends on B (valid); B -> A would create a cycle.
    const patchA = await call('PATCH', `/api/messages/${aId}`, 'owner', { blocked_by: [bId] });
    expect(patchA.status).toBe(200);
    expect(patchA.json!.message.blocked).toBe(true);
    expect(patchA.json!.message.blocked_by).toEqual([bId]);
    const cycle = await call('PATCH', `/api/messages/${bId}`, 'owner', { blocked_by: [aId] });
    expect(cycle.status).toBe(400);
    expect(cycle.json!.error).toBe('dependency_cycle');
    const bStill = await call('GET', `/api/messages/${bId}`, 'owner');
    expect(bStill.json!.message.blocked_by).toEqual([]);
    expect(bStill.json!.message.blocked).toBe(false);

    // Self dependency rejected on both PATCH and /dependencies.
    const self1 = await call('POST', `/api/messages/${bId}/dependencies`, 'owner', { blocked_by: [bId] });
    expect(self1.status).toBe(400);
    expect(self1.json!.error).toBe('dependency_cycle');
    const self2 = await call('PATCH', `/api/messages/${bId}`, 'owner', { blocked_by: [bId] });
    expect(self2.status).toBe(400);
    expect(self2.json!.error).toBe('dependency_cycle');

    // Clearing dependencies unblocks A and creates a fresh active dispatch.
    const clearA = await call('PATCH', `/api/messages/${aId}`, 'owner', { blocked_by: [] });
    expect(clearA.status).toBe(200);
    expect(clearA.json!.message.blocked).toBe(false);
    expect(clearA.json!.message.blocked_by).toEqual([]);
    expect(typeof clearA.json!.message.dispatch_id).toBe('string');
    const activeA = await call('GET', '/api/working', 'agent-a');
    expect((activeA.json!.items || []).some((i: any) => i.message_id === aId)).toBe(true);
    void aDsp;

    // Missing / non-task blockers.
    const missing = await call('POST', `/api/messages/${bId}/dependencies`, 'owner', { blocked_by: ['msg_doesnotexist'] });
    expect(missing.status).toBe(400);
    expect(missing.json!.error).toBe('dependency_not_found');
    const disc = await call('POST', '/api/messages', 'owner', {
      channel_id: 'general', type: 'discuss', body: 'not a task', idempotency_key: `d-${crypto.randomUUID()}`,
    });
    const discId = disc.json!.message.id;
    const notTask = await call('PATCH', `/api/messages/${bId}`, 'owner', { blocked_by: [discId] });
    expect(notTask.status).toBe(400);
    expect(notTask.json!.error).toBe('dependency_not_task');
    const createNotTask = await createTask({ blocked_by: [discId] });
    expect(createNotTask.status).toBe(400);
    expect(createNotTask.json!.error).toBe('dependency_not_task');
    const nonTaskBlocked = await call('POST', '/api/messages', 'owner', {
      channel_id: 'general', type: 'discuss', body: 'x', blocked_by: [bId], idempotency_key: `d2-${crypto.randomUUID()}`,
    });
    expect(nonTaskBlocked.status).toBe(400);
    expect(nonTaskBlocked.json!.errors).toContain('blocked_by_only_for_task');

    // Unauthorized actor cannot change dependencies.
    const forbidden = await call('PATCH', `/api/messages/${bId}`, 'agent-b', { blocked_by: [aId] });
    expect(forbidden.status).toBe(403);
    expect(forbidden.json!.error).toBe('task_dependency_forbidden');
  });

  it('gate and dependency Waiting remain separate categories; UI renders dependency relation and Waiting reason', async () => {
    const { call, createTask } = await makeBus();
    const blocker = await createTask({ body: 'blocker', assignee_id: 'agent-a' });
    const blocked = await createTask({
      body: 'blocked successor', blocked_by: [blocker.json!.message.id], assignee_id: 'agent-b',
    });
    const gated = await createTask({ body: 'gated task', assignee_id: 'agent-a' });
    const gate = await call('POST', `/api/messages/${gated.json!.message.id}/gate`, 'owner', { reason: 'owner decision' });
    expect(gate.status).toBe(201);

    const ny = await call('GET', '/api/needs-you', 'owner');
    const needs = ny.json!.needs || [];
    const waiting = ny.json!.waiting || [];
    expect(needs.some((n: any) => n.kind === 'gate' && n.message_id === gated.json!.message.id)).toBe(true);
    expect(needs.some((n: any) => n.message_id === blocked.json!.message.id)).toBe(false);
    expect(waiting.some((w: any) => w.message_id === blocked.json!.message.id && w.wait_type === 'task_dependency')).toBe(true);
    expect(waiting.some((w: any) => w.message_id === gated.json!.message.id)).toBe(false);
    const states = await call('GET', '/api/channel-states', 'owner');
    const gen = (states.json!.channels || []).find((c: any) => c.channel_id === 'general');
    expect(gen.state).toBe('needs_decision');
    expect(gen.waiting_count).toBeGreaterThanOrEqual(1);
    expect(gen.needs_count).toBeGreaterThanOrEqual(1);

    const html = renderAppHtml();
    const script = html.split('<script>')[1].split('</script>')[0];
    expect(() => new Function(script)).not.toThrow();
    for (const marker of ['blocked_by', 'task_dependency', 'DEPENDENCY WAIT', '依存待ち', '待ちtask', '.badge.dep-wait']) {
      expect(html).toContain(marker);
    }
    expect(html).toContain('手動resolve不可（依存先taskのdoneで自動解除）');
  });
});
