import { describe, it, expect } from 'vitest';
import {
  GRACE_MAX_MS,
  GRACE_MIN_MS,
  advanceCursor,
  computeGraceMs,
  computeSilentDeath,
  updateMaxLagMs,
  type StatusLike,
} from '../src/validate';

const NOW = Date.parse('2026-12-26T00:00:00.000Z');

function status(over: Partial<StatusLike>): StatusLike {
  return {
    last_success_at: new Date(NOW - 15_000).toISOString(),
    next_planned_at: new Date(NOW + 15_000).toISOString(),
    max_lag_ms: 0,
    interval_ms: 15_000,
    ...over,
  };
}

describe('computeGraceMs', () => {
  it('clamps to [30s, 300s]', () => {
    expect(computeGraceMs(0)).toBe(GRACE_MIN_MS);
    expect(computeGraceMs(-5)).toBe(GRACE_MIN_MS);
    expect(computeGraceMs(90_000)).toBe(90_000);
    expect(computeGraceMs(10 ** 9)).toBe(GRACE_MAX_MS);
    expect(computeGraceMs(Number.NaN)).toBe(GRACE_MIN_MS);
  });
});

describe('updateMaxLagMs', () => {
  it('tracks peak and decays old peaks by 0.9', () => {
    expect(updateMaxLagMs(0, 5_000)).toBe(5_000);
    expect(updateMaxLagMs(100_000, 1_000)).toBe(90_000);
    expect(updateMaxLagMs(100_000, 120_000)).toBe(120_000);
    expect(updateMaxLagMs(0, -50)).toBe(0);
  });
});

describe('computeSilentDeath', () => {
  it('null status is "not connected", never silent', () => {
    const r = computeSilentDeath(null, NOW);
    expect(r.silent).toBe(false);
    expect(r.next_planned_at).toBeNull();
  });

  it('on-time agent is alive', () => {
    const r = computeSilentDeath(status({}), NOW);
    expect(r.silent).toBe(false);
    expect(r.overdue_ms).toBe(0);
  });

  it('overdue within min grace is not silent', () => {
    const r = computeSilentDeath(status({ next_planned_at: new Date(NOW - 20_000).toISOString() }), NOW);
    expect(r.overdue_ms).toBe(20_000);
    expect(r.grace_ms).toBe(30_000);
    expect(r.silent).toBe(false);
  });

  it('overdue beyond grace is silent', () => {
    const r = computeSilentDeath(status({ next_planned_at: new Date(NOW - 45_000).toISOString() }), NOW);
    expect(r.silent).toBe(true);
    expect(r.overdue_ms).toBe(45_000);
    expect(r.grace_ms).toBe(30_000);
  });

  it('uses past lag as grace (capped)', () => {
    const r = computeSilentDeath(
      status({ next_planned_at: new Date(NOW - 100_000).toISOString(), max_lag_ms: 90_000 }),
      NOW,
    );
    expect(r.grace_ms).toBe(90_000);
    expect(r.silent).toBe(true); // 100s overdue > 90s grace
    const r2 = computeSilentDeath(
      status({ next_planned_at: new Date(NOW - 80_000).toISOString(), max_lag_ms: 90_000 }),
      NOW,
    );
    expect(r2.silent).toBe(false);
  });

  it('invalid next_planned_at is treated as unknown, not silent', () => {
    const r = computeSilentDeath(status({ next_planned_at: 'not-a-date' }), NOW);
    expect(r.silent).toBe(false);
  });
});

describe('advanceCursor', () => {
  it('is monotonic forward only', () => {
    expect(advanceCursor(0, 5)).toBe(5);
    expect(advanceCursor(5, 3)).toBe(5);
    expect(advanceCursor(5, 0)).toBe(5);
    expect(advanceCursor(Number.NaN, 4)).toBe(4);
    expect(advanceCursor(2, Number.NaN)).toBe(2);
    expect(advanceCursor(-3, 7)).toBe(7);
  });
});
