import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { sha256Hex } from '../src/auth';
import { canArchiveChannel, isChannelArchived, parseExportFormat } from '../src/validate';
import { renderAppHtml } from '../src/web';
import type { Env } from '../src/types';

// Channel archive + export, exercised end to end: real SQLite (node:sqlite)
// behind a minimal D1 facade, real Worker fetch handler, bearer auth.
//  - archive/unarchive permission (owner only), general/decisions 400
//  - archived = read-only (post/ack/task/assign/promote/member/upload 423)
//  - archived excluded from signal / search / unread / events / approvals
//  - export md|json with attachment metadata, invite non-members 403
//  - migration 0005 on a legacy channels table; schema.sql fresh shape

// @ts-ignore -- node:sqlite types are not in this project's tsconfig types
import { DatabaseSync } from 'node:sqlite';
// @ts-ignore -- raw SQL imports are resolved by vitest/vite
import migrationSql from '../migrations/0005_channel_archive.sql?raw';
// @ts-ignore -- raw SQL imports are resolved by vitest/vite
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
  'muse-x': 'test-token-x',
  'muse-mac': 'test-token-mac',
  'muse-oppo': 'test-token-oppo',
};

async function makeBus() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(schemaSql);
  for (const id of ['muse-x', 'muse-mac', 'muse-oppo']) {
    raw
      .prepare("INSERT INTO agents (id, name, role, token_hash) VALUES (?, ?, 'muse', ?)")
      .run(id, id, await sha256Hex(TOKENS[id]));
  }
  raw.exec(`
    INSERT INTO channels (id, name, topic, access, created_by) VALUES
      ('room', 'room', 'invite room', 'invite', 'muse-x'),
      ('openroom', 'openroom', '', 'open', 'muse-x');
    INSERT INTO channel_members (channel_id, agent_id, added_by, created_at) VALUES
      ('room', 'muse-x', 'muse-x', '2026-12-26T00:00:00Z'),
      ('room', 'muse-mac', 'muse-x', '2026-12-26T00:00:00Z');
  `);
  const insert = raw.prepare(
    `INSERT INTO messages (id, channel_id, sender_id, type, body, assignee_id, task_status,
       approval_status, idempotency_key, meta, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const at = '2026-12-26T01:00:00Z';
  insert.run('msg_roomtask1', 'room', 'owner', 'task', 'alpha task body', 'muse-mac', 'todo', null, 'key-room-1', '{}', at);
  insert.run('msg_roomdisc1', 'room', 'owner', 'discuss', 'needle in room', null, null, null, 'key-room-2',
    JSON.stringify({ attachments: [{ artifact_id: 'art_1', name: 'photo', version: 1, filename: 'photo.jpg', sha256: 'abc123', size: 42, path: '/api/artifacts/room/photo/v1/photo.jpg' }] }), at);
  insert.run('msg_roomnoti1', 'room', 'owner', 'notify', '', 'muse-mac', null, null, 'key-room-3',
    JSON.stringify({ pointer: 'message:msg_roomtask1' }), at);
  insert.run('msg_roomappr1', 'room', 'muse-x', 'approval_request', 'please approve', 'owner', null, 'pending', 'key-room-4', '{}', at);
  insert.run('msg_roomarti1', 'room', 'muse-x', 'artifact', 'spec v1', null, null, null, 'key-room-5',
    JSON.stringify({ name: 'spec', version: 1, filename: 'spec.md', r2_key: 'r2-secret-key', sha256: 'def456', size: 7 }), at);
  insert.run('msg_general01', 'general', 'owner', 'discuss', 'needle in general', null, null, null, 'key-gen-1', '{}', at);
  insert.run('msg_openroom1', 'openroom', 'owner', 'discuss', 'open hello', null, null, null, 'key-open-1', '{}', at);
  raw.exec(
    "INSERT INTO agent_events (agent_id, message_id, reason, created_at) VALUES ('muse-mac', 'msg_roomdisc1', 'ack', '2026-12-26T01:01:00Z')",
  );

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
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json };
  }
  return { raw, env, call };
}

describe('archive pure rules', () => {
  it('owner only; general/decisions never', () => {
    const base = { channelId: 'room', createdBy: 'muse-x' };
    expect(canArchiveChannel({ ...base, isOwner: true, actor: 'owner' })).toBe(true);
    expect(canArchiveChannel({ ...base, isOwner: false, actor: 'muse-x' })).toBe(false);
    expect(canArchiveChannel({ ...base, isOwner: false, actor: 'muse-mac' })).toBe(false);
    expect(canArchiveChannel({ channelId: 'general', isOwner: true, actor: 'owner', createdBy: 'owner' })).toBe(false);
    expect(canArchiveChannel({ channelId: 'decisions', isOwner: true, actor: 'owner', createdBy: null })).toBe(false);
    expect(canArchiveChannel({ channelId: 'room', isOwner: false, actor: 'muse-x', createdBy: null })).toBe(false);
  });
  it('isChannelArchived / parseExportFormat', () => {
    expect(isChannelArchived({ archived_at: '2026-12-26T00:00:00Z' })).toBe(true);
    expect(isChannelArchived({ archived_at: null })).toBe(false);
    expect(isChannelArchived(null)).toBe(false);
    expect(parseExportFormat(null)).toBe('md');
    expect(parseExportFormat('json')).toBe('json');
    expect(parseExportFormat('xml')).toBeNull();
  });
});

describe('migration 0005_channel_archive', () => {
  it('adds archived_at/archived_by to a legacy channels table, rows stay active', () => {
    const raw = new DatabaseSync(':memory:');
    raw.exec(`
      CREATE TABLE channels (id TEXT PRIMARY KEY, name TEXT, topic TEXT DEFAULT '',
        access TEXT DEFAULT 'open', created_by TEXT, created_at TEXT);
      INSERT INTO channels (id, name) VALUES ('general', 'general'), ('room', 'room');
    `);
    raw.exec(migrationSql);
    const rows = raw
      .prepare('SELECT id, archived_at, archived_by FROM channels ORDER BY id')
      .all() as Array<{ id: string; archived_at: string | null; archived_by: string | null }>;
    expect(rows).toEqual([
      { id: 'general', archived_at: null, archived_by: null },
      { id: 'room', archived_at: null, archived_by: null },
    ]);
    raw.close();
  });
  it('fresh schema.sql already has the columns', () => {
    const raw = new DatabaseSync(':memory:');
    raw.exec(schemaSql);
    const cols = (raw.prepare('PRAGMA table_info(channels)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('archived_at');
    expect(cols).toContain('archived_by');
    raw.close();
  });
});

describe('archive API', () => {
  it('permission, protected rooms, idempotency, unarchive', async () => {
    const { call, raw } = await makeBus();
    // agents (member, creator, non-member alike): all 403, owner only
    expect((await call('POST', '/api/channels/room/archive', 'muse-mac')).status).toBe(403);
    expect((await call('POST', '/api/channels/room/archive', 'muse-oppo')).status).toBe(403);
    expect((await call('POST', '/api/channels/room/archive', 'muse-x')).status).toBe(403);
    // protected rooms: 400 even for owner
    const gen = await call('POST', '/api/channels/general/archive', 'owner');
    expect(gen.status).toBe(400);
    expect(gen.json?.error).toBe('channel_archive_protected');
    expect((await call('POST', '/api/channels/decisions/archive', 'owner')).status).toBe(400);
    expect((await call('POST', '/api/channels/nope/archive', 'owner')).status).toBe(404);

    const archived = await call('POST', '/api/channels/room/archive', 'owner');
    expect(archived.status).toBe(200);
    expect(archived.json?.archived).toBe(true);
    expect(archived.json?.changed).toBe(true);
    const channel = archived.json?.channel as Record<string, unknown>;
    expect(channel.archived_by).toBe('owner');
    expect(typeof channel.archived_at).toBe('string');

    // idempotent retry keeps the original stamp
    const again = await call('POST', '/api/channels/room/archive', 'owner');
    expect(again.status).toBe(200);
    expect(again.json?.changed).toBe(false);
    expect((again.json?.channel as Record<string, unknown>).archived_at).toBe(channel.archived_at);
    expect((again.json?.channel as Record<string, unknown>).archived_by).toBe('owner');

    // channel list still shows it, with archived_at, for members/owner
    const list = await call('GET', '/api/channels', 'muse-mac');
    const room = (list.json?.channels as Array<Record<string, unknown>>).find((c) => c.id === 'room');
    expect(room?.archived_at).toBe(channel.archived_at);

    // unarchive: agent 403, owner 200, retry is a no-op
    expect((await call('POST', '/api/channels/room/unarchive', 'muse-mac')).status).toBe(403);
    expect((await call('POST', '/api/channels/room/unarchive', 'muse-x')).status).toBe(403);
    const restored = await call('POST', '/api/channels/room/unarchive', 'owner');
    expect(restored.status).toBe(200);
    expect(restored.json?.changed).toBe(true);
    expect((restored.json?.channel as Record<string, unknown>).archived_at).toBeNull();
    expect((await call('POST', '/api/channels/room/unarchive', 'owner')).json?.changed).toBe(false);
    raw.close();
  });

  it('archived channel is read-only but readable; unarchive reopens writes', async () => {
    const { call, raw } = await makeBus();
    await call('POST', '/api/channels/room/archive', 'owner');

    const post = await call('POST', '/api/messages', 'owner', {
      channel_id: 'room', type: 'discuss', body: 'hello?', idempotency_key: 'post-archived-1',
    });
    expect(post.status).toBe(423);
    expect(post.json).toMatchObject({ ok: false, error: 'channel_archived' });
    expect(typeof post.json?.message).toBe('string');

    expect((await call('POST', '/api/messages/msg_roomtask1/ack', 'muse-mac', { state: 'working' })).status).toBe(423);
    expect((await call('POST', '/api/messages/msg_roomtask1/task', 'muse-mac', { status: 'doing' })).status).toBe(423);
    expect((await call('POST', '/api/messages/msg_roomtask1/assign', 'owner', { assignee_id: 'muse-x' })).status).toBe(423);
    expect((await call('POST', '/api/messages/msg_roomdisc1/promote', 'muse-mac', {})).status).toBe(423);
    expect((await call('POST', '/api/channels/room/members', 'owner', { agent_id: 'muse-oppo' })).status).toBe(423);
    expect((await call('DELETE', '/api/messages/msg_roomdisc1', 'owner')).status).toBe(423);
    expect((await call('PUT', '/api/artifacts/room/spec/v2/spec.md', 'owner')).status).toBe(423);
    expect(
      (await call('POST', '/api/approvals/msg_roomappr1/decision', 'owner', { decision: 'approved' })).status,
    ).toBe(423);

    // reads still work for members
    const read = await call('GET', '/api/messages?channel=room&tail=1&limit=50', 'muse-mac');
    expect(read.status).toBe(200);
    expect((read.json?.messages as unknown[]).length).toBe(5);
    expect((await call('GET', '/api/messages/msg_roomtask1', 'muse-mac')).status).toBe(200);
    // non-member still locked out of the invite room
    expect((await call('GET', '/api/messages?channel=room', 'muse-oppo')).status).toBe(403);

    await call('POST', '/api/channels/room/unarchive', 'owner');
    const after = await call('POST', '/api/messages', 'owner', {
      channel_id: 'room', type: 'discuss', body: 'back again', idempotency_key: 'post-archived-2',
    });
    expect(after.status).toBe(201);
    expect((await call('POST', '/api/messages/msg_roomtask1/ack', 'muse-mac', { state: 'working' })).status).toBe(200);
    raw.close();
  });

  it('archived channel never wakes: signal/search/unread/events/approvals exclude it', async () => {
    const { call, raw } = await makeBus();
    const before = await call('GET', '/api/signal', 'muse-mac');
    expect(before.json?.pending_tasks).toBe(1);
    expect(before.json?.required_ack_ids).toEqual(expect.arrayContaining(['msg_roomtask1', 'msg_roomnoti1']));

    await call('POST', '/api/channels/room/archive', 'owner');

    const signal = await call('GET', '/api/signal', 'muse-mac');
    expect(signal.json?.pending_tasks).toBe(0);
    expect(signal.json?.required_ack_ids).toEqual([]);
    const chans = signal.json?.channels as Array<Record<string, unknown>>;
    expect(chans.map((c) => c.channel_id)).not.toContain('room');
    const items = signal.json?.items as Array<Record<string, unknown>>;
    expect(items.every((i) => i.channel_id !== 'room')).toBe(true);
    expect(signal.json?.updates).toBe(0);
    // only general + openroom unread remain
    expect(signal.json?.unread).toBe(2);

    const search = await call('GET', '/api/search?q=needle', 'owner');
    const hits = search.json?.messages as Array<Record<string, unknown>>;
    expect(hits.map((m) => m.channel_id)).toEqual(['general']);
    const searchRoom = await call('GET', '/api/search?q=needle&channel=room', 'owner');
    expect(searchRoom.json?.messages).toEqual([]);

    const unread = await call('GET', '/api/messages?unread=1&limit=50', 'muse-mac');
    const unreadMsgs = unread.json?.messages as Array<Record<string, unknown>>;
    expect(unreadMsgs.every((m) => m.channel_id !== 'room')).toBe(true);
    expect(unreadMsgs.length).toBe(2);

    const events = await call('GET', '/api/events', 'muse-mac');
    expect(events.json?.events).toEqual([]);

    const approvals = await call('GET', '/api/approvals?status=pending', 'owner');
    expect(approvals.json?.messages).toEqual([]);
    const status = await call('GET', '/api/status', 'owner');
    expect(status.json?.pending_approvals).toEqual([]);
    raw.close();
  });
});

describe('channel export', () => {
  it('md and json for members/owner, 403 for invite non-members, works archived', async () => {
    const { call, raw } = await makeBus();
    await call('POST', '/api/channels/room/archive', 'owner');
    // tombstone one message: export keeps it, marked deleted, body wiped
    raw.exec("UPDATE messages SET deleted_at = '2026-12-26T02:00:00Z', body = '' WHERE id = 'msg_roomnoti1'");

    const md = await call('GET', '/api/channels/room/export?format=md', 'muse-mac');
    expect(md.status).toBe(200);
    expect(md.headers.get('content-type')).toContain('text/markdown');
    expect(md.headers.get('content-disposition')).toContain('muse-bus-room-export.md');
    expect(md.text).toContain('# #room');
    expect(md.text).toContain('archived:');
    expect(md.text).toContain('## #1 owner · task');
    expect(md.text).toContain('alpha task body');
    expect(md.text).toContain('needle in room');
    expect(md.text).toContain('photo.jpg');
    expect(md.text).toContain('spec.md');
    expect(md.text).toContain('削除済み');
    expect(md.text).not.toContain('r2-secret-key');

    const jsonRes = await call('GET', '/api/channels/room/export?format=json', 'owner');
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.json?.message_count).toBe(5);
    const messages = jsonRes.json?.messages as Array<Record<string, unknown>>;
    expect(messages.map((m) => m.channel_seq)).toEqual([1, 2, 3, 4, 5]);
    const withPhoto = messages.find((m) => m.id === 'msg_roomdisc1');
    expect(withPhoto?.attachments).toMatchObject([{ filename: 'photo.jpg', size: 42 }]);
    const artifact = messages.find((m) => m.id === 'msg_roomarti1');
    expect(artifact?.attachments).toMatchObject([{ name: 'spec', version: 1, filename: 'spec.md' }]);
    expect(jsonRes.text).not.toContain('r2-secret-key');
    expect(jsonRes.text).not.toContain('key-room-1');

    // default format is md
    const def = await call('GET', '/api/channels/room/export', 'muse-x');
    expect(def.headers.get('content-type')).toContain('text/markdown');

    // invite non-member: 403; open channel: any agent; bad format / missing channel
    expect((await call('GET', '/api/channels/room/export?format=md', 'muse-oppo')).status).toBe(403);
    expect((await call('GET', '/api/channels/openroom/export?format=json', 'muse-oppo')).status).toBe(200);
    expect((await call('GET', '/api/channels/room/export?format=xml', 'owner')).status).toBe(400);
    expect((await call('GET', '/api/channels/nope/export', 'owner')).status).toBe(404);
    raw.close();
  });
});

describe('web UI archive', () => {
  it('separates archived channels and shows archive controls', () => {
    const html = renderAppHtml();
    expect(html).toContain('id="archivedFold"');
    expect(html).toContain('id="archivedChannels"');
    expect(html).toContain('id="archivedBadge"');
    expect(html).toContain('アーカイブ中（閲覧のみ）');
    expect(html).toContain('id="archiveToggleBtn"');
    expect(html).toContain('id="exportMdBtn"');
    expect(html).toContain('id="exportJsonBtn"');
    expect(html).toContain("/export?format=");
    expect(html).toContain("archived ? '/unarchive' : '/archive'");
    const js = html.split('<script>')[1].split('</script>')[0];
    expect(() => new Function(js)).not.toThrow();
  });
});
