import { describe, expect, it } from 'vitest';
import { serializeMessage } from '../src/db';
import type { MessageRow } from '../src/types';

// P1 migration proof on a real SQLite database (node:sqlite):
//  - applies to a pre-P1 database that already has messages + artifacts
//  - re-running it is a no-op (idempotent)
//  - running it on a fresh schema.sql database is also a no-op
//  - existing rows are untouched and legacy serialization stays compatible

// @ts-ignore -- node:sqlite types are not in this project's tsconfig types
import { DatabaseSync } from 'node:sqlite';
// @ts-ignore -- raw SQL imports are resolved by vitest/vite
import migrationSql from '../migrations/0002_message_attachments.sql?raw';
// @ts-ignore -- raw SQL imports are resolved by vitest/vite
import schemaSql from '../schema.sql?raw';

function seedLegacy(db: InstanceType<typeof DatabaseSync>) {
  db.exec(`
    CREATE TABLE channels (id TEXT PRIMARY KEY, name TEXT, topic TEXT DEFAULT '', access TEXT DEFAULT 'open', created_by TEXT, created_at TEXT);
    CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT, role TEXT DEFAULT 'muse', token_hash TEXT, created_at TEXT, revoked_at TEXT);
    CREATE TABLE messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, channel_id TEXT, sender_id TEXT,
      type TEXT, priority INTEGER DEFAULT 0, thread_id TEXT, body TEXT DEFAULT '',
      assignee_id TEXT, task_status TEXT, approval_status TEXT, approval_decided_by TEXT,
      approval_decided_at TEXT, approval_note TEXT, idempotency_key TEXT, meta TEXT DEFAULT '{}',
      created_at TEXT, deleted_at TEXT, UNIQUE (sender_id, idempotency_key)
    );
    CREATE TABLE artifacts (
      id TEXT PRIMARY KEY, channel_id TEXT, name TEXT, version INTEGER, filename TEXT,
      r2_key TEXT UNIQUE, sha256 TEXT, size INTEGER, uploaded_by TEXT, created_at TEXT,
      UNIQUE (channel_id, name, version)
    );
    INSERT INTO channels (id, name) VALUES ('general', 'general');
    INSERT INTO agents (id, name, token_hash) VALUES ('owner', 'owner', '');
    INSERT INTO messages (id, channel_id, sender_id, type, body, idempotency_key, meta, created_at)
      VALUES ('msg_legacy01', 'general', 'owner', 'discuss', 'old body', 'key-legacy-1', '{}', '2026-12-26T00:00:00Z');
    INSERT INTO messages (id, channel_id, sender_id, type, body, idempotency_key, meta, created_at)
      VALUES ('msg_legacy02', 'general', 'owner', 'artifact', 'cap', 'key-legacy-2',
              '{"name":"spec","version":1,"filename":"a.md","r2_key":"k","sha256":"s","size":3}', '2026-12-26T00:00:00Z');
    INSERT INTO artifacts (id, channel_id, name, version, filename, r2_key, sha256, size, uploaded_by, created_at)
      VALUES ('art_1', 'general', 'spec', 1, 'a.md', 'k1', 's1', 3, 'owner', '2026-12-26T00:00:00Z');
    INSERT INTO artifacts (id, channel_id, name, version, filename, r2_key, sha256, size, uploaded_by, created_at)
      VALUES ('art_2', 'general', 'photo', 1, 'p.jpg', 'k2', 's2', 9, 'owner', '2026-12-26T00:00:00Z');
  `);
}

describe('migration 0002_message_attachments', () => {
  it('applies to a legacy DB, is idempotent, and preserves existing rows', () => {
    const db = new DatabaseSync(':memory:');
    seedLegacy(db);

    db.exec(migrationSql);
    db.exec(migrationSql); // second run must be a no-op, not an error

    const messages = db.prepare('SELECT id, type, body FROM messages ORDER BY seq').all() as Array<{
      id: string;
      type: string;
      body: string;
    }>;
    expect(messages).toEqual([
      { id: 'msg_legacy01', type: 'discuss', body: 'old body' },
      { id: 'msg_legacy02', type: 'artifact', body: 'cap' },
    ]);

    // attach both artifacts to the legacy discuss, in order; replay is ignored
    const insert = db.prepare(
      'INSERT INTO message_attachments (message_id, artifact_id, position, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(message_id, artifact_id) DO NOTHING',
    );
    insert.run('msg_legacy01', 'art_1', 0, '2026-12-26T01:00:00Z');
    insert.run('msg_legacy01', 'art_2', 1, '2026-12-26T01:00:00Z');
    insert.run('msg_legacy01', 'art_1', 0, '2026-12-26T01:00:00Z');
    const rows = db
      .prepare(
        `SELECT a.filename FROM message_attachments ma JOIN artifacts a ON a.id = ma.artifact_id
         WHERE ma.message_id = ? ORDER BY ma.position`,
      )
      .all('msg_legacy01') as Array<{ filename: string }>;
    expect(rows.map((r) => r.filename)).toEqual(['a.md', 'p.jpg']);
    db.close();
  });

  it('is a no-op on a fresh database built from schema.sql', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    db.exec(migrationSql);
    db.exec(migrationSql);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_attachments'")
      .all() as Array<{ name: string }>;
    expect(tables).toHaveLength(1);
    db.close();
  });

  it('legacy messages serialize with attachments: [] and artifact meta intact', () => {
    const base: MessageRow = {
      seq: 1,
      channel_seq: 1,
      id: 'msg_legacy01',
      channel_id: 'general',
      sender_id: 'owner',
      type: 'discuss',
      priority: 0,
      thread_id: null,
      body: 'old body',
      assignee_id: null,
      task_status: null,
      approval_status: null,
      approval_decided_by: null,
      approval_decided_at: null,
      approval_note: null,
      idempotency_key: 'key-legacy-1',
      meta: '{}',
      created_at: '2026-12-26T00:00:00Z',
      deleted_at: null,
    };
    expect(serializeMessage(base).attachments).toEqual([]);
    const artifact = serializeMessage({
      ...base,
      id: 'msg_legacy02',
      type: 'artifact',
      meta: '{"name":"spec","version":1,"filename":"a.md","r2_key":"k","sha256":"s","size":3}',
    });
    expect(artifact.attachments).toEqual([]);
    expect(artifact.meta.name).toBe('spec');
    const withAtt = serializeMessage({
      ...base,
      body: '',
      meta: JSON.stringify({
        attachments: [
          {
            artifact_id: 'art_2',
            name: 'photo',
            version: 1,
            filename: 'p.jpg',
            sha256: 's2',
            size: 9,
            path: '/api/artifacts/general/photo/v1/p.jpg',
          },
          { bogus: true },
        ],
      }),
    });
    expect(withAtt.attachments).toHaveLength(1);
    expect(withAtt.attachments[0].filename).toBe('p.jpg');
  });
});
