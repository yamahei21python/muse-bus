import { describe, it, expect } from 'vitest';
import { USAGE_REPORT_STALE_MS, buildPeerStatusView } from '../src/peers';
import type { AgentStatusRow } from '../src/types';

const NOW = Date.parse('2026-12-27T03:00:00.000Z');

function status(over: Partial<AgentStatusRow> = {}): AgentStatusRow {
  return {
    agent_id: 'muse-oppo',
    last_success_at: new Date(NOW - 10_000).toISOString(),
    next_planned_at: new Date(NOW + 10_000).toISOString(),
    interval_ms: 10_000,
    max_lag_ms: 0,
    updated_at: new Date(NOW).toISOString(),
    usage_weekly_used_pct: 23.4,
    usage_reset_at: '2027-01-01T00:00:00.000Z',
    usage_extra_text: 'secret-extra-text',
    usage_reported_at: new Date(NOW - 60_000).toISOString(),
    ...over,
  };
}

describe('buildPeerStatusView (limited agent peer status)', () => {
  it('returns only whitelisted liveness + weekly capacity fields', () => {
    const view = buildPeerStatusView(
      { id: 'muse-oppo', role: 'muse', revoked_at: null },
      status(),
      NOW,
    );
    expect(view).not.toBeNull();
    expect(Object.keys(view!).sort()).toEqual(
      [
        'id',
        'last_seen_at',
        'last_success_at',
        'next_planned_at',
        'state',
        'unread_by_channel',
        'unread_total',
        'usage_reported_at',
        'usage_stale',
        'weekly_remaining_pct',
        'weekly_reset_at',
      ].sort(),
    );
    expect(view!.last_seen_at).toBeNull();
    expect(view!.unread_total).toBe(0);
    expect(view!.unread_by_channel).toEqual([]);
    expect(view!.state).toBe('alive');
    expect(view!.weekly_remaining_pct).toBeCloseTo(76.6, 5);
    expect(view!.weekly_reset_at).toBe('2027-01-01T00:00:00.000Z');
    expect(view!.usage_stale).toBe(false);
    const serialized = JSON.stringify(view);
    for (const forbidden of ['approval', 'cursor', 'body', 'token', 'task', 'secret-extra-text']) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('marks silent using heartbeat grace and unknown without status row', () => {
    const silent = buildPeerStatusView(
      { id: 'muse-x', role: 'muse', revoked_at: null },
      status({ next_planned_at: new Date(NOW - 60_000).toISOString() }),
      NOW,
    );
    expect(silent!.state).toBe('silent');
    expect(silent!.last_success_at).not.toBeNull();
    const unknown = buildPeerStatusView({ id: 'muse-new', role: 'muse', revoked_at: null }, null, NOW);
    expect(unknown!.state).toBe('unknown');
    expect(unknown!.weekly_remaining_pct).toBeNull();
  });

  it('exposes last_seen_at + per-channel unread summary without cursor values', () => {
    const view = buildPeerStatusView({ id: 'muse-x', role: 'muse', revoked_at: null }, status(), NOW, {
      lastSeenAt: '2026-12-27T02:59:30.000Z',
      unreadTotal: 4,
      unreadByChannel: [
        { channel_id: 'general', unread: 3 },
        { channel_id: 'tools', unread: 1 },
      ],
    });
    expect(view!.last_seen_at).toBe('2026-12-27T02:59:30.000Z');
    expect(view!.unread_total).toBe(4);
    expect(view!.unread_by_channel).toEqual([
      { channel_id: 'general', unread: 3 },
      { channel_id: 'tools', unread: 1 },
    ]);
    const serialized = JSON.stringify(view);
    for (const forbidden of ['last_seq', 'cursor', '"body"', 'note']) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('excludes owner and revoked agents', () => {
    expect(buildPeerStatusView({ id: 'owner', role: 'owner', revoked_at: null }, status(), NOW)).toBeNull();
    expect(
      buildPeerStatusView({ id: 'muse-old', role: 'muse', revoked_at: '2026-12-01T00:00:00Z' }, status(), NOW),
    ).toBeNull();
  });

  it('treats usage older than 6h as stale (remaining null) and clamps 0..100', () => {
    const old = buildPeerStatusView(
      { id: 'muse-oppo', role: 'muse', revoked_at: null },
      status({ usage_reported_at: new Date(NOW - USAGE_REPORT_STALE_MS - 1).toISOString() }),
      NOW,
    );
    expect(old!.usage_stale).toBe(true);
    expect(old!.weekly_remaining_pct).toBeNull();
    expect(old!.weekly_reset_at).toBe('2027-01-01T00:00:00.000Z');

    const over = buildPeerStatusView(
      { id: 'muse-oppo', role: 'muse', revoked_at: null },
      status({ usage_weekly_used_pct: 140 }),
      NOW,
    );
    expect(over!.weekly_remaining_pct).toBe(0);
    const negative = buildPeerStatusView(
      { id: 'muse-oppo', role: 'muse', revoked_at: null },
      status({ usage_weekly_used_pct: -5 }),
      NOW,
    );
    expect(negative!.weekly_remaining_pct).toBe(100);
  });
});
