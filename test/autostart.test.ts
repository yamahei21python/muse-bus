import { describe, expect, it } from 'vitest';
import {
  AUTO_MIN_REMAINING_PCT,
  AUTO_RESET_WINDOW_MS,
  AUTO_USAGE_STALE_MS,
  computeAutoBudget,
  decideAutoStart,
  evaluateAutoStartTriggers,
  evaluateIdeaCard,
  type AutoIdeaLike,
  type AutoTriggerInput,
} from '../src/autostart';
// @ts-ignore -- plain ESM hook module has no TS declaration
import * as hookAuto from '../hooks/autostart.mjs';

const NOW = Date.parse('2026-12-27T10:00:00.000Z');
const HOUR = 3600 * 1000;

function usage(over: Record<string, unknown> = {}) {
  return {
    weekly_used_pct: 90, // remaining 10%
    reset_at: new Date(NOW + 2 * HOUR).toISOString(),
    reported_at: new Date(NOW - 60_000).toISOString(),
    ...over,
  };
}

function trigger(over: Partial<AutoTriggerInput> = {}): AutoTriggerInput {
  return {
    nowMs: NOW,
    paused: false,
    pendingTasks: 0,
    requiredAcks: 0,
    usage: usage(),
    ...over,
  };
}

function idea(over: Partial<AutoIdeaLike> = {}): AutoIdeaLike {
  return {
    id: 'idea_test01',
    title: 'safe doc idea',
    state: 'ready',
    assignee_id: null,
    auto_ok: true,
    external_irreversible: false,
    risk: 'low',
    cooldown_until: null,
    expected_usage_pct: 1,
    priority: 1,
    created_at: '2026-12-27T00:00:00.000Z',
    claim_expires_at: null,
    ...over,
  };
}

function decide(over: Record<string, unknown> = {}) {
  return decideAutoStart({
    ...trigger(),
    agentId: 'agent-a',
    ideas: [idea()],
    ...over,
  });
}

describe('Phase C2 autostart triggers (boundaries)', () => {
  it('accepts the baseline and exact allowed boundaries', () => {
    const r = evaluateAutoStartTriggers(trigger());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.remaining_pct).toBe(10);
      expect(r.budget).toMatchObject({ available_pct: 8, cap_pct: 2, max_expected_pct: 2 });
    }
    // remaining exactly 5% passes
    expect(evaluateAutoStartTriggers(trigger({ usage: usage({ weekly_used_pct: 95 }) })).ok).toBe(true);
    // reset exactly 3h passes
    expect(
      evaluateAutoStartTriggers(trigger({ usage: usage({ reset_at: new Date(NOW + AUTO_RESET_WINDOW_MS).toISOString() }) })).ok,
    ).toBe(true);
    // usage exactly 6h old is not stale
    expect(
      evaluateAutoStartTriggers(trigger({ usage: usage({ reported_at: new Date(NOW - AUTO_USAGE_STALE_MS).toISOString() }) })).ok,
    ).toBe(true);
  });

  it('rejects remaining just below 5% and reset 3h+1ms', () => {
    const low = evaluateAutoStartTriggers(trigger({ usage: usage({ weekly_used_pct: 100 - AUTO_MIN_REMAINING_PCT + 0.01 }) }));
    expect(low).toEqual({ ok: false, reason: 'insufficient_remaining' });
    const late = evaluateAutoStartTriggers(
      trigger({ usage: usage({ reset_at: new Date(NOW + AUTO_RESET_WINDOW_MS + 1).toISOString() }) }),
    );
    expect(late).toEqual({ ok: false, reason: 'reset_window_exceeded' });
    const passed = evaluateAutoStartTriggers(trigger({ usage: usage({ reset_at: new Date(NOW).toISOString() }) }));
    expect(passed).toEqual({ ok: false, reason: 'reset_passed' });
    const stale = evaluateAutoStartTriggers(
      trigger({ usage: usage({ reported_at: new Date(NOW - AUTO_USAGE_STALE_MS - 1).toISOString() }) }),
    );
    expect(stale).toEqual({ ok: false, reason: 'usage_stale' });
  });

  it('rejects paused / pending task / required ack / missing usage', () => {
    expect(evaluateAutoStartTriggers(trigger({ paused: true }))).toEqual({ ok: false, reason: 'paused' });
    expect(evaluateAutoStartTriggers(trigger({ pendingTasks: 1 }))).toEqual({ ok: false, reason: 'pending_tasks' });
    expect(evaluateAutoStartTriggers(trigger({ requiredAcks: 1 }))).toEqual({ ok: false, reason: 'required_acks' });
    expect(evaluateAutoStartTriggers(trigger({ usage: null }))).toEqual({ ok: false, reason: 'usage_unavailable' });
  });

  it('budget preserves 2% and caps per-run at min(half, 2%)', () => {
    expect(computeAutoBudget(10)).toMatchObject({ available_pct: 8, cap_pct: 2, max_expected_pct: 2 });
    expect(computeAutoBudget(5)).toMatchObject({ available_pct: 3, cap_pct: 2, max_expected_pct: 2 });
    expect(computeAutoBudget(3)).toMatchObject({ available_pct: 1, cap_pct: 1.5, max_expected_pct: 1 });
    const t5 = evaluateAutoStartTriggers(trigger({ usage: usage({ weekly_used_pct: 95 }) }));
    expect(t5.ok).toBe(true);
    if (t5.ok) {
      expect(evaluateIdeaCard(idea({ expected_usage_pct: 2 }), { nowMs: NOW, budget: t5.budget })).toEqual({ ok: true });
      // exceeds per-run cap (2%)
      expect(evaluateIdeaCard(idea({ expected_usage_pct: 2.01 }), { nowMs: NOW, budget: t5.budget })).toEqual({
        ok: false,
        reason: 'budget_cap',
      });
      // exceeds remaining-2% reserve (3%)
      expect(evaluateIdeaCard(idea({ expected_usage_pct: 3.5 }), { nowMs: NOW, budget: t5.budget })).toEqual({
        ok: false,
        reason: 'budget_preserve_2pct',
      });
    }
  });

  it('rejects card conditions: auto_ok/risk/external/cooldown/state', () => {
    const t = evaluateAutoStartTriggers(trigger());
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    const opts = { nowMs: NOW, budget: t.budget };
    expect(evaluateIdeaCard(idea({ auto_ok: false }), opts)).toEqual({ ok: false, reason: 'auto_ok_required' });
    expect(evaluateIdeaCard(idea({ risk: 'medium' }), opts)).toEqual({ ok: false, reason: 'risk_not_low' });
    expect(evaluateIdeaCard(idea({ risk: 'high' }), opts)).toEqual({ ok: false, reason: 'risk_not_low' });
    expect(evaluateIdeaCard(idea({ external_irreversible: true }), opts)).toEqual({ ok: false, reason: 'external_irreversible' });
    expect(evaluateIdeaCard(idea({ cooldown_until: new Date(NOW + 60_000).toISOString() }), opts)).toEqual({
      ok: false,
      reason: 'cooldown_active',
    });
    expect(evaluateIdeaCard(idea({ cooldown_until: new Date(NOW).toISOString() }), opts)).toEqual({ ok: true });
    expect(evaluateIdeaCard(idea({ state: 'idea' }), opts)).toEqual({ ok: false, reason: 'idea_not_ready' });
  });

  it('does not pick when agent already has an active claimed idea, skips ineligible, picks priority', () => {
    const selfClaimed = idea({ id: 'idea_claimed', state: 'claimed', assignee_id: 'agent-a', claim_expires_at: new Date(NOW + HOUR).toISOString() });
    expect(decide({ ideas: [selfClaimed, idea()] })).toMatchObject({ ok: false, reason: 'already_has_claimed' });
    // expired own claim does not block; it is not ready so skipped as candidate
    const expiredClaim = idea({ id: 'idea_old', state: 'claimed', assignee_id: 'agent-a', claim_expires_at: new Date(NOW - HOUR).toISOString() });
    expect(decide({ ideas: [expiredClaim, idea({ id: 'idea_ok' })] })).toMatchObject({ ok: true, idea: { id: 'idea_ok' } });
    // claimed by another agent does not block
    const otherClaimed = idea({ id: 'idea_b', state: 'claimed', assignee_id: 'agent-b', claim_expires_at: new Date(NOW + HOUR).toISOString() });
    expect(decide({ ideas: [otherClaimed, idea({ id: 'idea_ok' })] })).toMatchObject({ ok: true, idea: { id: 'idea_ok' } });

    const picked = decide({
      ideas: [
        idea({ id: 'idea_low', priority: 0 }),
        idea({ id: 'idea_high', priority: 2 }),
        idea({ id: 'idea_risky', priority: 2, risk: 'medium' }),
      ],
    });
    expect(picked.ok).toBe(true);
    if (picked.ok) expect(picked.idea.id).toBe('idea_high');
  });

  it('hook copy matches server copy on boundaries', () => {
    const cases: AutoTriggerInput[] = [
      trigger(),
      trigger({ paused: true }),
      trigger({ pendingTasks: 1 }),
      trigger({ usage: usage({ weekly_used_pct: 96 }) }),
      trigger({ usage: usage({ reset_at: new Date(NOW + AUTO_RESET_WINDOW_MS + 1).toISOString() }) }),
    ];
    for (const c of cases) {
      expect(hookAuto.evaluateAutoStartTriggers(c)).toEqual(evaluateAutoStartTriggers(c));
    }
    expect(hookAuto.computeAutoBudget(5)).toEqual(computeAutoBudget(5));
    const input = { ...trigger(), agentId: 'agent-a', ideas: [idea()] };
    expect(hookAuto.decideAutoStart(input).ok).toBe(decideAutoStart(input).ok);
  });
});
