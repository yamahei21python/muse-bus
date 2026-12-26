import { describe, it, expect } from 'vitest';
import { getAcksForMessages, getMessagesByIds } from '../src/db';

// Fake D1 that enforces the real 100 bound-parameter cap, so a regression to
// one-placeholder-per-id IN (...) lookups fails here instead of in prod
// (tail=1&limit=150 feed load 500'd once a channel passed 100 messages).
function fakeDb() {
  const calls: number[] = [];
  const db = {
    prepare(_sql: string) {
      return {
        bind(...params: unknown[]) {
          if (params.length > 100) throw new Error('too many SQL variables');
          calls.push(params.length);
          return {
            async all() {
              return { results: params.map((p) => ({ id: p, message_id: p, agent_id: 'muse-mac' })) };
            },
          };
        },
      };
    },
  };
  return { db: db as unknown as D1Database, calls };
}

describe('IN (...) lookups chunk under the D1 bind cap', () => {
  it('getAcksForMessages handles 150 ids', async () => {
    const { db, calls } = fakeDb();
    const ids = Array.from({ length: 150 }, (_, i) => `m${i}`);
    const rows = await getAcksForMessages(db, ids);
    expect(rows).toHaveLength(150);
    expect(Math.max(...calls)).toBeLessThanOrEqual(100);
    expect(calls.length).toBeGreaterThan(1);
  });

  it('getMessagesByIds handles 150 ids and dedupes', async () => {
    const { db, calls } = fakeDb();
    const ids = [...Array.from({ length: 150 }, (_, i) => `m${i}`), 'm0'];
    const rows = await getMessagesByIds(db, ids);
    expect(rows).toHaveLength(150);
    expect(Math.max(...calls)).toBeLessThanOrEqual(100);
  });

  it('empty input makes no query', async () => {
    const { db, calls } = fakeDb();
    expect(await getAcksForMessages(db, [])).toEqual([]);
    expect(await getMessagesByIds(db, [])).toEqual([]);
    expect(calls).toEqual([]);
  });
});
