import { describe, it, expect } from 'vitest';
import { bumpAgentVersions, channelAudience } from '../src/db';
import type { ChannelRow } from '../src/types';

// Minimal D1 fake: records batch binds, answers listAgents/listChannelMembers.
function fakeDb(opts: { agents?: Array<Record<string, unknown>>; members?: Array<Record<string, unknown>> } = {}) {
  const batches: unknown[][] = [];
  const runs: unknown[][] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            args,
            async all() {
              if (sql.includes('FROM agents')) return { results: opts.agents ?? [] };
              if (sql.includes('FROM channel_members')) return { results: opts.members ?? [] };
              return { results: [] };
            },
            async first() {
              return null;
            },
            async run() {
              runs.push(args);
              return { meta: { changes: 1 } };
            },
          };
        },
        async all() {
          if (sql.includes('FROM agents')) return { results: opts.agents ?? [] };
          if (sql.includes('FROM channel_members')) return { results: opts.members ?? [] };
          return { results: [] };
        },
      };
    },
    async batch(stmts: Array<{ args: unknown[] }>) {
      batches.push(stmts.map((s) => s.args));
      return stmts.map(() => ({ meta: { changes: 1 } }));
    },
  };
  return { db: db as unknown as D1Database, batches, runs };
}

const agents = [
  { id: 'owner', role: 'owner', revoked_at: null },
  { id: 'muse-mac', role: 'muse', revoked_at: null },
  { id: 'muse-oppo', role: 'muse', revoked_at: null },
  { id: 'muse-x', role: 'muse', revoked_at: null },
  { id: 'muse-old', role: 'muse', revoked_at: '2026-01-01T00:00:00Z' },
];

function channel(id: string, access: 'open' | 'invite'): ChannelRow {
  return {
    id,
    name: id,
    topic: '',
    access,
    created_by: 'owner',
    created_at: '2026-01-01T00:00:00Z',
    archived_at: null,
    archived_by: null,
  };
}

describe('bumpAgentVersions', () => {
  it('dedupes and drops owner/null', async () => {
    const { db, runs } = fakeDb();
    await bumpAgentVersions(db, ['muse-x', 'muse-x', 'owner', null, undefined, 'muse-mac'], 'now');
    expect(runs).toEqual([['muse-x', 'now'], ['muse-mac', 'now']]);
  });
  it('no-ops on empty audience', async () => {
    const { db, runs } = fakeDb();
    await bumpAgentVersions(db, ['owner', null], 'now');
    expect(runs).toEqual([]);
  });
});

describe('channelAudience', () => {
  it('open channels reach every active muse, not owner/revoked', async () => {
    const { db } = fakeDb({ agents });
    expect(await channelAudience(db, channel('tools', 'open'))).toEqual(['muse-mac', 'muse-oppo', 'muse-x']);
  });
  it('general/decisions count as open even if stored invite', async () => {
    const { db } = fakeDb({ agents });
    expect(await channelAudience(db, channel('general', 'invite'))).toEqual(['muse-mac', 'muse-oppo', 'muse-x']);
  });
  it('invite channels reach members only (unrelated agents unchanged)', async () => {
    const { db } = fakeDb({ agents, members: [{ agent_id: 'muse-x' }, { agent_id: 'muse-mac' }] });
    expect(await channelAudience(db, channel('secret', 'invite'))).toEqual(['muse-x', 'muse-mac']);
  });
});
