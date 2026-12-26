import { describe, expect, it } from 'vitest';
import { insertMessageIfNew, serializeMessage } from '../src/db';
import type { InsertMessageInput } from '../src/db';

// Per-channel display numbers (#1, #2, ... in each channel) on a real
// SQLite database (node:sqlite):
//  - insertMessageIfNew numbers interleaved channels independently from 1
//  - an idempotent retry does not consume a number
//  - migration 0004 backfills existing rows 1..N per channel in seq order
//  - the safety trigger numbers raw inserts that omit channel_seq

// @ts-ignore -- node:sqlite types are not in this project's tsconfig types
import { DatabaseSync } from 'node:sqlite';
// @ts-ignore -- raw SQL imports are resolved by vitest/vite
import migrationSql from '../migrations/0004_channel_seq.sql?raw';
// @ts-ignore -- raw SQL imports are resolved by vitest/vite
import schemaSql from '../schema.sql?raw';

// Minimal D1Database facade over node:sqlite for the prepare/bind/run/first
// surface insertMessageIfNew + getMessage use.
function d1(db: InstanceType<typeof DatabaseSync>) {
  return {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async run() {
              const res = db.prepare(sql).run(...(params as never[]));
              return { meta: { changes: Number(res.changes) } };
            },
            async first() {
              return db.prepare(sql).get(...(params as never[])) ?? null;
            },
            async all() {
              return { results: db.prepare(sql).all(...(params as never[])) };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

function input(id: string, channel: string, key: string): InsertMessageInput {
  return {
    id,
    channel_id: channel,
    sender_id: 'owner',
    type: 'discuss',
    priority: 0,
    thread_id: null,
    body: `body ${id}`,
    assignee_id: null,
    task_status: null,
    approval_status: null,
    idempotency_key: key,
    meta: '{}',
    created_at: '2026-12-26T00:00:00Z',
  };
}

describe('channel_seq per-channel numbering', () => {
  it('numbers interleaved channels independently from 1', async () => {
    const raw = new DatabaseSync(':memory:');
    raw.exec(schemaSql);
    raw.exec("INSERT INTO channels (id, name) VALUES ('tools', 'tools')");
    const db = d1(raw);

    const a1 = await insertMessageIfNew(db, input('m_a1', 'decisions', 'k1'));
    const b1 = await insertMessageIfNew(db, input('m_b1', 'tools', 'k2'));
    const a2 = await insertMessageIfNew(db, input('m_a2', 'decisions', 'k3'));
    const b2 = await insertMessageIfNew(db, input('m_b2', 'tools', 'k4'));

    expect([a1.row.channel_seq, a2.row.channel_seq]).toEqual([1, 2]);
    expect([b1.row.channel_seq, b2.row.channel_seq]).toEqual([1, 2]);
    // Global seq stays the interleaved backbone.
    expect([a1.row.seq, b1.row.seq, a2.row.seq, b2.row.seq]).toEqual([1, 2, 3, 4]);
    expect(serializeMessage(b1.row).channel_seq).toBe(1);
    raw.close();
  });

  it('idempotent retry returns the same row and consumes no number', async () => {
    const raw = new DatabaseSync(':memory:');
    raw.exec(schemaSql);
    const db = d1(raw);

    const first = await insertMessageIfNew(db, input('m_1', 'general', 'dup'));
    const retry = await insertMessageIfNew(db, input('m_1b', 'general', 'dup'));
    const next = await insertMessageIfNew(db, input('m_2', 'general', 'k-next'));

    expect(first.inserted).toBe(true);
    expect(retry.inserted).toBe(false);
    expect(retry.row.id).toBe('m_1');
    expect(retry.row.channel_seq).toBe(1);
    expect(next.row.channel_seq).toBe(2);
    raw.close();
  });

  it('migration 0004 backfills 1..N per channel and trigger numbers raw inserts', () => {
    const raw = new DatabaseSync(':memory:');
    raw.exec(`
      CREATE TABLE channels (id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT, token_hash TEXT);
      CREATE TABLE messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, channel_id TEXT, sender_id TEXT,
        type TEXT, priority INTEGER DEFAULT 0, thread_id TEXT, body TEXT DEFAULT '',
        assignee_id TEXT, task_status TEXT, approval_status TEXT, approval_decided_by TEXT,
        approval_decided_at TEXT, approval_note TEXT, idempotency_key TEXT, meta TEXT DEFAULT '{}',
        created_at TEXT, deleted_at TEXT, UNIQUE (sender_id, idempotency_key)
      );
      INSERT INTO channels (id, name) VALUES ('decisions', 'decisions'), ('tools', 'tools');
      INSERT INTO agents (id, name, token_hash) VALUES ('owner', 'owner', '');
      INSERT INTO messages (id, channel_id, sender_id, type, body, idempotency_key, created_at) VALUES
        ('m1', 'decisions', 'owner', 'discuss', 'a', 'k1', '2026-12-26T00:00:00Z'),
        ('m2', 'decisions', 'owner', 'discuss', 'b', 'k2', '2026-12-26T00:01:00Z'),
        ('m3', 'tools',     'owner', 'discuss', 'c', 'k3', '2026-12-26T00:02:00Z'),
        ('m4', 'decisions', 'owner', 'discuss', 'd', 'k4', '2026-12-26T00:03:00Z'),
        ('m5', 'tools',     'owner', 'discuss', 'e', 'k5', '2026-12-26T00:04:00Z');
    `);

    raw.exec(migrationSql);

    const rows = raw
      .prepare('SELECT id, channel_id, channel_seq FROM messages ORDER BY seq')
      .all() as Array<{ id: string; channel_id: string; channel_seq: number }>;
    expect(rows.map((r) => [r.id, r.channel_seq])).toEqual([
      ['m1', 1],
      ['m2', 2],
      ['m3', 1],
      ['m4', 3],
      ['m5', 2],
    ]);

    // Raw insert without channel_seq (old Worker during deploy window).
    raw.exec(
      "INSERT INTO messages (id, channel_id, sender_id, type, body, idempotency_key, created_at) VALUES ('m6', 'tools', 'owner', 'discuss', 'f', 'k6', '2026-12-26T00:05:00Z')",
    );
    const m6 = raw.prepare("SELECT channel_seq FROM messages WHERE id = 'm6'").get() as {
      channel_seq: number;
    };
    expect(m6.channel_seq).toBe(3);
    raw.close();
  });
});
