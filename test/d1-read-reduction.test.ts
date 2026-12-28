import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { sha256Hex } from '../src/auth';
import * as notify from '../src/notify';
import { renderAppHtml } from '../src/web';
import type { Env } from '../src/types';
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

function resetCounters(c: Counters) {
  c.queries = 0;
  c.rows = 0;
  c.writes = 0;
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
  return { raw, env, counters, call };
}


function insertMessage(
  raw: InstanceType<typeof DatabaseSync>,
  row: {
    id: string;
    channel_id?: string;
    sender_id?: string;
    type?: string;
    body?: string;
    assignee_id?: string | null;
    task_status?: string | null;
    approval_status?: string | null;
    ask_status?: string | null;
    meta?: string;
    created_at?: string;
    routing_mode?: string | null;
    routing_target?: string | null;
    routing_escalate_at?: string | null;
  },
) {
  raw
    .prepare(
      `INSERT INTO messages (id, channel_id, sender_id, type, body, assignee_id, task_status, approval_status, ask_status,
         routing_mode, routing_target, routing_escalate_at, meta, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.channel_id ?? 'general',
      row.sender_id ?? 'muse-mac',
      row.type ?? 'discuss',
      row.body ?? 'body',
      row.assignee_id ?? null,
      row.task_status ?? null,
      row.approval_status ?? null,
      row.ask_status ?? null,
      row.routing_mode ?? null,
      row.routing_target ?? null,
      row.routing_escalate_at ?? null,
      row.meta ?? '{}',
      `idem-${row.id}`,
      row.created_at ?? '2026-12-20T00:00:00.000Z',
    );
}

describe('D1 read reduction: /api/status bounded row reads', () => {
  it('does not scan old messages/tasks/waiting inventory when computing /api/status', async () => {
    const { raw, call, counters } = await makeBus({ SNAPSHOT_CACHE_MS: '0' });
    raw.exec('BEGIN');
    // Large history: 600 old chats + 120 old done tasks (must not be scanned).
    for (let i = 0; i < 600; i++) {
      insertMessage(raw, { id: `msg_old_chat_${i}`, body: 'old chat ' + i });
    }
    for (let i = 0; i < 120; i++) {
      insertMessage(raw, {
        id: `msg_old_done_${i}`,
        type: 'task',
        task_status: 'done',
        assignee_id: 'muse-oppo',
      });
    }
    // Active small working set.
    for (let i = 0; i < 12; i++) {
      insertMessage(raw, {
        id: `msg_open_task_${i}`,
        type: 'task',
        task_status: i < 3 ? 'doing' : 'todo',
        assignee_id: 'muse-oppo',
      });
    }
    for (let i = 0; i < 2; i++) {
      insertMessage(raw, { id: `msg_pending_appr_${i}`, type: 'approval_request', approval_status: 'pending' });
    }
    insertMessage(raw, { id: 'msg_pending_ask_0', type: 'discuss', ask_status: 'pending' });
    insertMessage(raw, { id: 'msg_owner_disc_0', type: 'discuss', assignee_id: 'owner' });
    insertMessage(raw, { id: 'msg_waiting_0', meta: JSON.stringify({ waiting: 'external' }) });
    // 200 waiting-looking keys with unrelated meta in old chat? waiting meta only 1 matches.
    for (let i = 0; i < 12; i++) {
      raw
        .prepare(
          "INSERT INTO acks (message_id, agent_id, state, note, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)",
        )
        .run(`msg_open_task_${i}`, i < 4 ? 'muse-oppo' : 'muse-x', i < 4 ? 'working' : 'no_reply', '2026-12-26T00:00:00Z', '2026-12-26T00:00:00Z');
    }
    for (const id of AGENT_IDS) {
      raw
        .prepare(
          `INSERT INTO agent_status (agent_id, last_success_at, next_planned_at, interval_ms, max_lag_ms, updated_at)
           VALUES (?, ?, ?, 60000, 0, ?)`,
        )
        .run(id, '2026-12-27T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '2026-12-27T00:00:00.000Z');
    }
    const maxSeq = Number((raw.prepare('SELECT MAX(seq) AS s FROM messages').get() as { s: number }).s);
    raw
      .prepare("INSERT INTO cursors (agent_id, channel_id, last_seq, updated_at) VALUES ('owner', 'general', ?, '2026-12-27T00:00:00Z')")
      .run(maxSeq);
    raw.exec('COMMIT');

    resetCounters(counters);
    const res = await call('GET', '/api/status', 'owner');
    expect(res.status).toBe(200);
    expect(res.json!.counts.needs_you).toBeGreaterThanOrEqual(4);
    // Before optimization this scanned every message row (>700) multiple times.
    expect(counters.rows).toBeLessThan(500);
  });

  it('short snapshot cache absorbs repeated /api/status and a write invalidates it', async () => {
    const { call, counters, env } = await makeBus({ SNAPSHOT_CACHE_MS: '20000' });
    // First status populates the cache.
    resetCounters(counters);
    let res = await call('GET', '/api/status', 'owner');
    expect(res.status).toBe(200);
    const firstRows = counters.rows;
    const firstQueries = counters.queries;

    resetCounters(counters);
    res = await call('GET', '/api/status', 'owner');
    expect(res.status).toBe(200);
    // Snapshot build (needs/waiting/channel-state) is skipped on the cached hit.
    expect(counters.rows).toBeLessThan(firstRows);
    expect(counters.queries).toBeLessThan(firstQueries);

    // A state-changing write invalidates the cache (version also bumps).
    const before = await call('GET', '/api/status/version', 'owner');
    const posted = await call('POST', '/api/messages', 'owner', {
      channel_id: 'general',
      type: 'discuss',
      body: 'cache invalidate',
      assignee_id: 'owner',
      idempotency_key: 'cache-invalidate-1',
    });
    expect(posted.status).toBe(201);
    const after = await call('GET', '/api/status/version', 'owner');
    expect(after.json!.version).toBeGreaterThan(before.json!.version);

    resetCounters(counters);
    res = await call('GET', '/api/status', 'owner');
    expect(res.status).toBe(200);
    expect(res.json!.needs_you.some((n: any) => n.message_id === posted.json!.message.id)).toBe(true);
    expect(counters.rows).toBeGreaterThanOrEqual(firstRows - 5);
    expect(env.SNAPSHOT_CACHE_MS).toBe('20000');
  });

  it('working inventory shares the snapshot cache; an owner write is fresh despite the 60s TTL', async () => {
    const { raw, call, counters } = await makeBus({ SNAPSHOT_CACHE_MS: '60000' });
    for (let i = 0; i < 20; i++) {
      insertMessage(raw, {
        id: `msg_working_task_${i}`,
        type: 'task',
        task_status: 'doing',
        assignee_id: 'muse-oppo',
      });
    }

    resetCounters(counters);
    let res = await call('GET', '/api/status', 'owner');
    expect(res.status).toBe(200);
    expect(res.json!.working_inventory).toHaveLength(20);
    const firstRows = counters.rows;

    // Second poll: snapshot AND working inventory are cache hits, so the
    // 20-row open-task join is not re-read.
    resetCounters(counters);
    res = await call('GET', '/api/status', 'owner');
    expect(res.status).toBe(200);
    expect(res.json!.working_inventory).toHaveLength(20);
    expect(counters.rows).toBeLessThan(firstRows - 10);

    // Owner action (task create) bumps bus_version + invalidates locally:
    // the next status is fresh immediately, not after the 60s TTL.
    const posted = await call('POST', '/api/messages', 'owner', {
      channel_id: 'general',
      type: 'task',
      body: 'fresh working task',
      assignee_id: 'muse-oppo',
      task_status: 'todo',
      idempotency_key: 'fresh-working-1',
    });
    expect(posted.status).toBe(201);
    res = await call('GET', '/api/status', 'owner');
    expect(res.status).toBe(200);
    expect(
      res.json!.working_inventory.some((w: any) => w.message_id === posted.json!.message.id),
    ).toBe(true);
  });

  it('/api/status/version is owner-only, cheap, bumped by writes, not by heartbeats', async () => {
    const { call, counters } = await makeBus();
    const denied = await call('GET', '/api/status/version', 'muse-mac');
    expect(denied.status).toBe(403);
    resetCounters(counters);
    const v1 = await call('GET', '/api/status/version', 'owner');
    expect(v1.status).toBe(200);
    expect(counters.rows).toBeLessThanOrEqual(2);
    const posted = await call('POST', '/api/messages', 'owner', {
      channel_id: 'general',
      type: 'discuss',
      body: 'bump version',
      idempotency_key: 'bump-version-1',
    });
    expect(posted.status).toBe(201);
    const v2 = await call('GET', '/api/status/version', 'owner');
    expect(v2.json!.version).toBeGreaterThan(v1.json!.version);
    const hb = await call('POST', '/api/heartbeat', 'muse-mac', {
      interval_ms: 60000,
      last_success_at: new Date().toISOString(),
      next_planned_at: new Date(Date.now() + 60000).toISOString(),
    });
    expect(hb.status).toBe(200);
    const v3 = await call('GET', '/api/status/version', 'owner');
    expect(v3.json!.version).toBe(v2.json!.version);
  });
});

describe('D1 read reduction: routing escalation hand-off to poll-first hooks', () => {
  it('signal returns next_escalation_at to non-targets without an extra query; item appears once due', async () => {
    const { raw, call } = await makeBus({ SNAPSHOT_CACHE_MS: '0' });
    const future = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    insertMessage(raw, {
      id: 'msg_routed_1',
      sender_id: 'owner',
      body: 'routed single',
      routing_mode: 'single',
      routing_target: 'muse-x',
      routing_escalate_at: future,
      created_at: new Date().toISOString(),
    });
    const nonTarget = await call('GET', '/api/signal', 'muse-oppo');
    expect(nonTarget.status).toBe(200);
    expect(nonTarget.json!.items.some((i: any) => i.id === 'msg_routed_1')).toBe(false);
    expect(nonTarget.json!.next_escalation_at).toBe(future);

    const target = await call('GET', '/api/signal', 'muse-x');
    expect(target.json!.items.some((i: any) => i.id === 'msg_routed_1')).toBe(true);
    expect(target.json!.next_escalation_at).toBeNull();

    raw.prepare('UPDATE messages SET routing_escalate_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), 'msg_routed_1');
    const due = await call('GET', '/api/signal', 'muse-oppo');
    expect(due.json!.items.some((i: any) => i.id === 'msg_routed_1')).toBe(true);
    expect(due.json!.wake.should_wake).toBe(true);
    expect(due.json!.next_escalation_at).toBeNull();
  });
});

describe('D1 read reduction: owner notification pre-gate', () => {
  it('unconfigured delivery reads 0 rows; configured scans are gated by interval + bus version', async () => {
    const unconfigured = await makeBus();
    resetCounters(unconfigured.counters);
    const off = await notify.maybeNotifyOwner(unconfigured.env, Date.now());
    expect(off.configured).toBe(false);
    expect(unconfigured.counters.queries).toBe(0);
    expect(unconfigured.counters.rows).toBe(0);

    const bus = await makeBus({ OWNER_NOTIFY_WEBHOOK: 'https://example.invalid/hook' });
    const t0 = Date.parse('2026-12-27T00:00:00.000Z');
    resetCounters(bus.counters);
    const first = await notify.maybeNotifyOwner(bus.env, t0);
    expect(first.configured).toBe(true);
    expect(first.skipped).toBeUndefined();
    const scanQueries = bus.counters.queries;
    expect(scanQueries).toBeGreaterThan(2);

    // 1 minute later (cron tick): cheap gate only, no snapshot.
    resetCounters(bus.counters);
    const tick = await notify.maybeNotifyOwner(bus.env, t0 + 60_000);
    expect(tick.skipped).toBe(true);
    expect(tick.reason).toBe('interval');
    expect(bus.counters.queries).toBeLessThanOrEqual(3);
    expect(bus.counters.rows).toBeLessThanOrEqual(3);

    // Bus version changes -> next gate window (>=5min) scans.
    const bump = await bus.call('POST', '/api/messages', 'owner', {
      channel_id: 'general',
      type: 'discuss',
      body: 'notify gate bump',
      idempotency_key: 'notify-gate-bump-1',
    });
    expect(bump.status).toBe(201);
    resetCounters(bus.counters);
    const changed = await notify.maybeNotifyOwner(bus.env, t0 + 6 * 60_000);
    expect(changed.skipped).toBeUndefined();
    expect(bus.counters.queries).toBeGreaterThanOrEqual(scanQueries - 2);

    // Same version, elapsed >= min interval but < idle interval -> unchanged skip.
    resetCounters(bus.counters);
    const unchanged = await notify.maybeNotifyOwner(bus.env, t0 + 11 * 60_000);
    expect(unchanged.skipped).toBe(true);
    expect(unchanged.reason).toBe('unchanged');
    expect(bus.counters.queries).toBeLessThanOrEqual(3);

    // Idle interval reached -> periodic time-based scan runs again.
    resetCounters(bus.counters);
    const idle = await notify.maybeNotifyOwner(bus.env, t0 + 22 * 60_000);
    expect(idle.skipped).toBeUndefined();
    expect(bus.counters.queries).toBeGreaterThanOrEqual(scanQueries - 2);
  });
});

describe('D1 read reduction: Web UI two-stage polling + thread diff', () => {
  const html = renderAppHtml();
  const script = html.split('<script>')[1].split('</script>')[0];

  it('inline JS parses', () => {
    expect(() => new Function(script)).not.toThrow();
  });

  it('uses cheap /api/status/version stage 1, 60s safety net, and visibility pause/resume', () => {
    expect(script).not.toContain('setInterval(refreshStatus, 5000)');
    expect(script).toContain('setInterval(statusVersionPoll, 5000)');
    expect(script).toContain("api('/api/status/version')");
    expect(script).toContain('STATUS_MAX_INTERVAL_MS = 60000');
    expect(script).toContain('document.addEventListener(\'visibilitychange\', onVisibilityChange)');
    expect(script).toContain('if (document.hidden || state.statusPolling) return;');
    expect(script).toContain('if (document.hidden) return;');
    expect(script).toContain('function onVisibilityChange()');
    expect(script).toContain('refreshStatus();\n    safetyPoll();');
    expect(script).toContain('state.statusVersion');
    expect(script).toContain('state.lastStatusFetch');
  });

  it('thread safetyPoll is incremental (after_seq), not a full thread refetch', () => {
    const start = script.indexOf('async function safetyPoll(){');
    const end = script.indexOf('function upsertState', start);
    const code = script.slice(start, end);
    expect(code).toContain("api('/api/messages?thread=' + encodeURIComponent(root) + (after ? '&after_seq=' + after : ''))");
    expect(code).not.toContain("api('/api/messages?thread=' + encodeURIComponent(root))");
    expect(code).not.toContain('state.messages = [];');
    expect(code).toContain('var after = state.lastSeq || 0;');
    expect(script).toContain("api('/api/messages?channel=' + encodeURIComponent(ch) + '&after_seq=' + state.lastSeq + '&limit=200')");
  });
});

describe('D1 read reduction: schema/migration indexes', () => {
  it('schema includes the new partial indexes and bus_version table', () => {
    const raw = new DatabaseSync(':memory:');
    raw.exec(schemaSql);
    const names = new Set(
      (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name),
    );
    for (const idx of [
      'idx_acks_state_updated',
      'idx_messages_approval_pending',
      'idx_messages_ask_pending',
      'idx_messages_discuss_owner',
      'idx_messages_open_tasks',
      'idx_messages_task_doing_channel',
      'idx_messages_waiting',
      'idx_messages_sender_seq',
    ]) {
      expect(names.has(idx)).toBe(true);
    }
    const tables = new Set(
      (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name),
    );
    expect(tables.has('bus_version')).toBe(true);
    expect((raw.prepare('SELECT version FROM bus_version WHERE id = 1').get() as { version: number }).version).toBe(0);
  });
});
