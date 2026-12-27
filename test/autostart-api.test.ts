import { describe, expect, it } from 'vitest';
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

const TOKENS: Record<string, string> = {
  owner: 'test-owner-token',
  'agent-a': 'test-token-a',
  'agent-b': 'test-token-b',
};

async function makeBus() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(schemaSql);
  for (const id of ['agent-a', 'agent-b']) {
    raw.prepare("INSERT INTO agents (id, name, role, token_hash) VALUES (?, ?, 'muse', ?)").run(id, id, await sha256Hex(TOKENS[id]));
  }
  const env = {
    DB: d1(raw),
    OWNER_TOKEN: TOKENS.owner,
    DECISION_WRITER: 'agent-a',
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
    let json: Record<string, any> | null = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json };
  }
  return { raw, call };
}

function resetIso(msFromNow = 2 * 3600 * 1000) {
  return new Date(Date.now() + msFromNow).toISOString();
}

async function setUsage(
  call: (m: string, p: string, a: string, b?: unknown) => Promise<{ status: number; json: any }>,
  agent: string,
  opts: { used?: number; reset_at?: string; reported_at?: string } = {},
) {
  return call('POST', '/api/heartbeat', agent, {
    interval_ms: 15000,
    usage: {
      weekly_used_pct: opts.used ?? 90,
      reset_at: opts.reset_at ?? resetIso(),
      ...(opts.reported_at ? { reported_at: opts.reported_at } : {}),
    },
  });
}

async function createIdea(
  call: (m: string, p: string, a: string, b?: unknown) => Promise<{ status: number; json: any }>,
  over: Record<string, unknown> = {},
) {
  const res = await call('POST', '/api/ideas', 'owner', {
    title: 'auto candidate',
    state: 'ready',
    auto_ok: true,
    external_irreversible: false,
    risk: 'low',
    expected_usage_pct: 1,
    ...over,
  });
  expect(res.status).toBe(201);
  return res.json!.idea.id as string;
}

describe('Phase C2 server auto-claim verification', () => {
  it('valid trigger auto-claims with expiry at weekly reset, logs start, and completion logs done', async () => {
    const { call } = await makeBus();
    const id = await createIdea(call);
    const reset = resetIso(2 * 3600 * 1000);
    await setUsage(call, 'agent-a', { used: 90, reset_at: reset });
    const claimed = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    expect(claimed.status).toBe(200);
    expect(claimed.json!.idea.state).toBe('claimed');
    expect(claimed.json!.idea.assignee_id).toBe('agent-a');
    expect(claimed.json!.idea.claimed_via).toBe('auto');
    expect(claimed.json!.idea.claim_expires_at).toBe(reset);
    expect(typeof claimed.json!.report_message_id).toBe('string');
    const gen1 = await call('GET', '/api/messages?channel=general&tail=1&limit=50', 'owner');
    expect((gen1.json!.messages || []).some((m: any) => m.body.includes('自動着手 開始') && m.body.includes(id))).toBe(true);

    const done = await call('POST', `/api/ideas/${id}/complete`, 'agent-a', {
      state: 'done', progress_link: 'https://pr.example/c2', actual_usage_pct: 1.2,
    });
    expect(done.status).toBe(200);
    expect(done.json!.idea.state).toBe('done');
    expect(done.json!.idea.actual_usage_pct).toBe(1.2);
    expect(typeof done.json!.report_message_id).toBe('string');
    const gen2 = await call('GET', '/api/messages?channel=general&tail=1&limit=50', 'owner');
    expect((gen2.json!.messages || []).some((m: any) => m.body.includes('自動着手 完了') && m.body.includes(id))).toBe(true);
  });

  it('existing /claim with mode=auto uses the same server checks', async () => {
    const { call } = await makeBus();
    const id = await createIdea(call);
    await setUsage(call, 'agent-a', { used: 90 });
    const res = await call('POST', `/api/ideas/${id}/claim`, 'agent-a', { mode: 'auto' });
    expect(res.status).toBe(200);
    expect(res.json!.idea.claimed_via).toBe('auto');
  });

  it('rejects card-condition failures with 409 and leaves idea ready', async () => {
    const { call } = await makeBus();
    await setUsage(call, 'agent-a', { used: 90 });
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ auto_ok: false }, 'auto_ok_required'],
      [{ risk: 'medium' }, 'risk_not_low'],
      [{ external_irreversible: true }, 'external_irreversible'],
      [{ cooldown_until: new Date(Date.now() + 3600_000).toISOString() }, 'cooldown_active'],
      [{ expected_usage_pct: 2.01 }, 'budget_cap'],
      [{ expected_usage_pct: 8.5 }, 'budget_preserve_2pct'],
      [{ state: 'idea' }, 'idea_not_ready'],
    ];
    for (const [over, err] of cases) {
      const id = await createIdea(call, over);
      const res = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
      expect(res.status, err).toBe(409);
      expect(res.json?.error, err).toBe(err);
      const check = await call('GET', `/api/ideas/${id}`, 'owner');
      expect(check.json!.idea.state, err).toBe(over.state === 'idea' ? 'idea' : 'ready');
    }
  });

  it('rejects trigger failures: pause, missing/stale usage, remaining, reset window, pending task, required ack', async () => {
    const { call } = await makeBus();
    const id = await createIdea(call);
    const noUsage = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    expect(noUsage.status).toBe(409);
    expect(noUsage.json?.error).toBe('usage_unavailable');

    await setUsage(call, 'agent-a', { used: 90, reported_at: new Date(Date.now() - 7 * 3600 * 1000).toISOString() });
    const stale = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    expect(stale.status).toBe(409);
    expect(stale.json?.error).toBe('usage_stale');

    await setUsage(call, 'agent-a', { used: 96, reset_at: resetIso(2 * 3600 * 1000) });
    const low = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    expect(low.status).toBe(409);
    expect(low.json?.error).toBe('insufficient_remaining');

    await setUsage(call, 'agent-a', { used: 90, reset_at: resetIso(4 * 3600 * 1000) });
    const window = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    expect(window.status).toBe(409);
    expect(window.json?.error).toBe('reset_window_exceeded');

    await setUsage(call, 'agent-a', { used: 90, reset_at: resetIso(-60_000) });
    const passed = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    expect(passed.status).toBe(409);
    expect(passed.json?.error).toBe('reset_passed');

    await setUsage(call, 'agent-a', { used: 90, reset_at: resetIso() });
    await call('POST', '/api/messages', 'owner', {
      channel_id: 'general', type: 'task', body: 'pending task', assignee_id: 'agent-a', task_status: 'todo', idempotency_key: 'task-block-1',
    });
    const pending = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    expect(pending.status).toBe(409);
    expect(pending.json?.error).toBe('pending_tasks');

    const bus2 = await makeBus();
    const id2 = await createIdea(bus2.call);
    await setUsage(bus2.call, 'agent-a', { used: 90 });
    await bus2.call('POST', '/api/messages', 'owner', {
      channel_id: 'general', type: 'notify', body: 'ack me', assignee_id: 'agent-a', pointer: 'message:x', reply_policy: 'required', idempotency_key: 'notify-block-1',
    });
    const ackBlock = await bus2.call('POST', `/api/ideas/${id2}/auto-claim`, 'agent-a', {});
    expect(ackBlock.status).toBe(409);
    expect(ackBlock.json?.error).toBe('required_acks');

    const bus3 = await makeBus();
    const id3 = await createIdea(bus3.call);
    await setUsage(bus3.call, 'agent-a', { used: 90 });
    await bus3.call('POST', '/api/control/pause', 'owner', { paused: true });
    const paused = await bus3.call('POST', `/api/ideas/${id3}/auto-claim`, 'agent-a', {});
    expect(paused.status).toBe(423);
    expect(paused.json?.error).toBe('agents_paused');
  });

  it('parallel auto-claim has exactly one winner and no double execution', async () => {
    const { call } = await makeBus();
    const id = await createIdea(call);
    await setUsage(call, 'agent-a', { used: 90 });
    await setUsage(call, 'agent-b', { used: 90 });
    const [ra, rb] = await Promise.all([
      call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {}),
      call('POST', `/api/ideas/${id}/auto-claim`, 'agent-b', {}),
    ]);
    expect([ra.status, rb.status].sort()).toEqual([200, 409]);
    const winner = ra.status === 200 ? ra : rb;
    expect(winner.json!.idea.state).toBe('claimed');
    const gen = await call('GET', '/api/messages?channel=general&tail=1&limit=50', 'owner');
    expect((gen.json!.messages || []).filter((m: any) => m.body.includes('自動着手 開始') && m.body.includes(id)).length).toBe(1);
  });

  it('agent with any existing claimed idea (manual included) cannot auto-claim another', async () => {
    const { call } = await makeBus();
    const first = await createIdea(call, { auto_ok: false });
    const second = await createIdea(call);
    await call('POST', `/api/ideas/${first}/claim`, 'agent-a', {});
    await setUsage(call, 'agent-a', { used: 90 });
    const blocked = await call('POST', `/api/ideas/${second}/auto-claim`, 'agent-a', {});
    expect(blocked.status).toBe(409);
    expect(blocked.json?.error).toBe('already_has_claimed');
  });


  it('same agent parallel auto-claim on two ideas succeeds at most once (1体1件 atomic)', async () => {
    const { call } = await makeBus();
    const id1 = await createIdea(call, { title: 'one' });
    const id2 = await createIdea(call, { title: 'two' });
    await setUsage(call, 'agent-a', { used: 90 });
    const [r1, r2] = await Promise.all([
      call('POST', `/api/ideas/${id1}/auto-claim`, 'agent-a', {}),
      call('POST', `/api/ideas/${id2}/auto-claim`, 'agent-a', {}),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const list = await call('GET', '/api/ideas', 'owner');
    const claimed = list.json!.ideas.filter((i: any) => i.assignee_id === 'agent-a' && i.state === 'claimed');
    expect(claimed.length).toBe(1);
  });

  it('owner token cannot auto-claim (agent_only 403)', async () => {
    const { call } = await makeBus();
    const id = await createIdea(call);
    const res = await call('POST', `/api/ideas/${id}/auto-claim`, 'owner', {});
    expect(res.status).toBe(403);
    expect(res.json?.error).toBe('agent_only');
  });

  it('auto fail returns ready with failure_reason + cooldown until reset and blocks repeat pickup', async () => {
    const { call, raw } = await makeBus();
    const id = await createIdea(call);
    const reset = resetIso(2 * 3600 * 1000);
    await setUsage(call, 'agent-a', { used: 90, reset_at: reset });
    await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    const failed = await call('POST', `/api/ideas/${id}/fail`, 'agent-a', { failure_reason: 'no progress in window' });
    expect(failed.status).toBe(200);
    expect(failed.json!.idea.state).toBe('ready');
    expect(failed.json!.idea.assignee_id).toBeNull();
    expect(failed.json!.idea.failure_reason).toBe('no progress in window');
    expect(failed.json!.idea.cooldown_until).toBe(reset);

    const blocked = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    expect(blocked.status).toBe(409);
    expect(blocked.json?.error).toBe('cooldown_active');

    raw.prepare('UPDATE ideas SET cooldown_until = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', id);
    const retry = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    expect(retry.status).toBe(200);
    expect(retry.json!.idea.state).toBe('claimed');
  });

  it('expired auto claim reverts to ready and can be picked again', async () => {
    const { call, raw } = await makeBus();
    const id = await createIdea(call);
    await setUsage(call, 'agent-a', { used: 90 });
    await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    raw.prepare('UPDATE ideas SET claim_expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', id);
    const list = await call('GET', '/api/ideas', 'owner');
    expect(list.json!.ideas.find((i: any) => i.id === id).state).toBe('ready');
    const again = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    expect(again.status).toBe(200);
  });
});
