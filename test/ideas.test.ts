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
    raw
      .prepare("INSERT INTO agents (id, name, role, token_hash) VALUES (?, ?, 'muse', ?)")
      .run(id, id, await sha256Hex(TOKENS[id]));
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

describe('Phase C1 idea board API', () => {
  it('agent cannot set auto_ok or priority (owner only 403); owner can', async () => {
    const { call } = await makeBus();
    const agentAuto = await call('POST', '/api/ideas', 'agent-a', {
      title: 'agent auto attempt', auto_ok: true, idempotency_key: 'idea-key-0001',
    });
    expect(agentAuto.status).toBe(403);
    expect(agentAuto.json?.error).toBe('owner_only');

    const agentPriority = await call('POST', '/api/ideas', 'agent-a', {
      title: 'agent priority attempt', priority: 2, idempotency_key: 'idea-key-0002',
    });
    expect(agentPriority.status).toBe(403);
    expect(agentPriority.json?.error).toBe('owner_only');

    const created = await call('POST', '/api/ideas', 'agent-a', {
      title: 'agent idea', background: 'why', minimal_deliverable: 'doc', idempotency_key: 'idea-key-0003',
    });
    expect(created.status).toBe(201);
    const id = created.json!.idea.id;
    expect(created.json!.idea.auto_ok).toBe(false);
    expect(created.json!.idea.priority).toBe(1);
    expect(created.json!.idea.state).toBe('idea');

    const patchAuto = await call('PATCH', `/api/ideas/${id}`, 'agent-a', { auto_ok: true });
    expect(patchAuto.status).toBe(403);
    expect(patchAuto.json?.error).toBe('owner_only');
    const patchPrio = await call('PATCH', `/api/ideas/${id}`, 'agent-a', { priority: 2 });
    expect(patchPrio.status).toBe(403);

    const patchOwner = await call('PATCH', `/api/ideas/${id}`, 'owner', {
      auto_ok: true, priority: 2, state: 'ready',
    });
    expect(patchOwner.status).toBe(200);
    expect(patchOwner.json!.idea.auto_ok).toBe(true);
    expect(patchOwner.json!.idea.priority).toBe(2);
    expect(patchOwner.json!.idea.state).toBe('ready');
  });

  it('list is priority sorted, state grouped counts, and limit is capped', async () => {
    const { call } = await makeBus();
    const a = await call('POST', '/api/ideas', 'owner', { title: 'low', priority: 0, state: 'ready' });
    const b = await call('POST', '/api/ideas', 'owner', { title: 'high', priority: 2, state: 'idea' });
    const c = await call('POST', '/api/ideas', 'owner', { title: 'mid', priority: 1, state: 'ready' });
    expect(a.status + b.status + c.status).toBe(603);
    const list = await call('GET', '/api/ideas', 'agent-a');
    expect(list.status).toBe(200);
    expect(list.json!.ideas.map((i: any) => i.title)).toEqual(['high', 'mid', 'low']);
    expect(list.json!.counts).toMatchObject({ ready: 2, idea: 1, claimed: 0, done: 0, dropped: 0 });
    const ready = await call('GET', '/api/ideas?state=ready', 'agent-a');
    expect(ready.json!.ideas.map((i: any) => i.title)).toEqual(['mid', 'low']);
    const bad = await call('GET', '/api/ideas?state=nope', 'agent-a');
    expect(bad.status).toBe(400);
  });

  it('parallel claim yields exactly one winner; same-actor retry dedups', async () => {
    const { call } = await makeBus();
    const created = await call('POST', '/api/ideas', 'owner', { title: 'ready work', state: 'ready' });
    const id = created.json!.idea.id;
    const [ra, rb] = await Promise.all([
      call('POST', `/api/ideas/${id}/claim`, 'agent-a', {}),
      call('POST', `/api/ideas/${id}/claim`, 'agent-b', {}),
    ]);
    const statuses = [ra.status, rb.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winner = ra.status === 200 ? 'agent-a' : 'agent-b';
    const winRes = ra.status === 200 ? ra : rb;
    const loseRes = ra.status === 200 ? rb : ra;
    expect(winRes.json!.idea.state).toBe('claimed');
    expect(winRes.json!.idea.assignee_id).toBe(winner);
    expect(typeof winRes.json!.idea.claimed_at).toBe('string');
    expect(Date.parse(winRes.json!.idea.claim_expires_at) - Date.parse(winRes.json!.idea.claimed_at)).toBe(24 * 3600 * 1000);
    expect(loseRes.json?.error).toBe('already_claimed');

    const retry = await call('POST', `/api/ideas/${id}/claim`, winner, {});
    expect(retry.status).toBe(200);
    expect(retry.json!.deduplicated).toBe(true);

    const list = await call('GET', '/api/ideas', 'owner');
    expect(list.json!.ideas.find((i: any) => i.id === id).state).toBe('claimed');
  });

  it('claim respects custom TTL, expiry reverts to ready, then another agent can claim', async () => {
    const { call, raw } = await makeBus();
    const created = await call('POST', '/api/ideas', 'owner', { title: 'expiring', state: 'ready' });
    const id = created.json!.idea.id;
    const claim = await call('POST', `/api/ideas/${id}/claim`, 'agent-a', { ttl_hours: 1 });
    expect(claim.status).toBe(200);
    const ttl = Date.parse(claim.json!.idea.claim_expires_at) - Date.parse(claim.json!.idea.claimed_at);
    expect(ttl).toBe(3600 * 1000);

    // force expiry in DB, then on-demand list/claim reverts it to ready
    raw.prepare('UPDATE ideas SET claim_expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', id);
    const list = await call('GET', '/api/ideas', 'owner');
    const reverted = list.json!.ideas.find((i: any) => i.id === id);
    expect(reverted.state).toBe('ready');
    expect(reverted.assignee_id).toBeNull();
    expect(reverted.claim_expires_at).toBeNull();

    const claimB = await call('POST', `/api/ideas/${id}/claim`, 'agent-b', {});
    expect(claimB.status).toBe(200);
    expect(claimB.json!.idea.assignee_id).toBe('agent-b');
  });

  it('expired claim can be taken over directly by another agent', async () => {
    const { call, raw } = await makeBus();
    const created = await call('POST', '/api/ideas', 'owner', { title: 'takeover', state: 'ready' });
    const id = created.json!.idea.id;
    await call('POST', `/api/ideas/${id}/claim`, 'agent-a', {});
    raw.prepare('UPDATE ideas SET claim_expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', id);
    const take = await call('POST', `/api/ideas/${id}/claim`, 'agent-b', {});
    expect(take.status).toBe(200);
    expect(take.json!.idea.assignee_id).toBe('agent-b');
  });

  it('only claimer or owner can complete; progress/usage/failure/cooldown fields persist', async () => {
    const { call } = await makeBus();
    const created = await call('POST', '/api/ideas', 'owner', { title: 'complete me', state: 'ready' });
    const id = created.json!.idea.id;
    await call('POST', `/api/ideas/${id}/claim`, 'agent-a', {});
    const denied = await call('POST', `/api/ideas/${id}/complete`, 'agent-b', { state: 'done' });
    expect(denied.status).toBe(403);
    const progress = await call('PATCH', `/api/ideas/${id}`, 'agent-a', {
      progress_link: 'https://pr.example/1', actual_usage_pct: 3.5,
    });
    expect(progress.status).toBe(200);
    expect(progress.json!.idea.progress_link).toBe('https://pr.example/1');
    expect(progress.json!.idea.actual_usage_pct).toBe(3.5);
    const done = await call('POST', `/api/ideas/${id}/complete`, 'agent-a', {
      state: 'done', progress_link: 'https://pr.example/2', actual_usage_pct: 4,
    });
    expect(done.status).toBe(200);
    expect(done.json!.idea.state).toBe('done');
    expect(done.json!.idea.claim_expires_at).toBeNull();

    const created2 = await call('POST', '/api/ideas', 'owner', { title: 'drop me', state: 'ready' });
    const id2 = created2.json!.idea.id;
    await call('POST', `/api/ideas/${id2}/claim`, 'agent-a', {});
    const dropped = await call('POST', `/api/ideas/${id2}/complete`, 'owner', {
      state: 'dropped', failure_reason: 'not viable', cooldown_until: '2027-01-03T00:00:00Z',
    });
    expect(dropped.status).toBe(200);
    expect(dropped.json!.idea.state).toBe('dropped');
    expect(dropped.json!.idea.failure_reason).toBe('not viable');
    expect(dropped.json!.idea.cooldown_until).toBe('2027-01-03T00:00:00.000Z');
  });

  it('create idempotency dedups and non-owner cannot assign or set ready on create', async () => {
    const { call } = await makeBus();
    const first = await call('POST', '/api/ideas', 'agent-a', {
      title: 'idem', idempotency_key: 'idea-idem-001',
    });
    const second = await call('POST', '/api/ideas', 'agent-a', {
      title: 'idem', idempotency_key: 'idea-idem-001',
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.json!.deduplicated).toBe(true);
    expect(second.json!.idea.id).toBe(first.json!.idea.id);

    const readyByAgent = await call('POST', '/api/ideas', 'agent-a', { title: 'ready bypass', state: 'ready' });
    expect(readyByAgent.status).toBe(403);
    const assignByAgent = await call('POST', '/api/ideas', 'agent-a', { title: 'assign bypass', assignee_id: 'agent-b' });
    expect(assignByAgent.status).toBe(403);
    const unknown = await call('GET', '/api/ideas/idea_doesnotexist999', 'agent-a');
    expect(unknown.status).toBe(404);
  });
});
