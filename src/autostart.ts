// Phase C2: pure automatic-start trigger / safety-valve evaluation.
// Shared semantics with hooks/autostart.mjs (hook side uses its own copy so
// it has zero Node/TS build dependency).

export const AUTO_MIN_REMAINING_PCT = 5;
export const AUTO_RESERVE_PCT = 2;
export const AUTO_MAX_PER_RUN_PCT = 2;
export const AUTO_RESET_WINDOW_MS = 3 * 60 * 60 * 1000;
export const AUTO_USAGE_STALE_MS = 6 * 60 * 60 * 1000;

export interface AutoBudget {
  remaining_pct: number;
  available_pct: number;
  cap_pct: number;
  max_expected_pct: number;
}

export function computeAutoBudget(remainingPct: number): AutoBudget {
  const remaining = Number.isFinite(remainingPct) ? Math.max(0, Math.min(100, remainingPct)) : 0;
  const available = Math.max(0, remaining - AUTO_RESERVE_PCT);
  const cap = Math.min(remaining / 2, AUTO_MAX_PER_RUN_PCT);
  return {
    remaining_pct: remaining,
    available_pct: available,
    cap_pct: cap,
    max_expected_pct: Math.min(available, cap),
  };
}

export interface AutoUsageInput {
  weekly_used_pct?: number | null;
  reset_at?: string | null;
  reported_at?: string | null;
}

export interface AutoTriggerInput {
  nowMs: number;
  paused: boolean;
  pendingTasks: number;
  requiredAcks: number;
  usage: AutoUsageInput | null;
}

export interface AutoTriggerOk {
  ok: true;
  remaining_pct: number;
  reset_at: string;
  reset_ms: number;
  budget: AutoBudget;
}

export interface AutoReject {
  ok: false;
  reason: string;
}

export function evaluateAutoStartTriggers(input: AutoTriggerInput): AutoTriggerOk | AutoReject {
  if (input.paused) return { ok: false, reason: 'paused' };
  if (Number(input.pendingTasks || 0) > 0) return { ok: false, reason: 'pending_tasks' };
  if (Number(input.requiredAcks || 0) > 0) return { ok: false, reason: 'required_acks' };
  const usage = input.usage;
  if (!usage || typeof usage.weekly_used_pct !== 'number' || !Number.isFinite(usage.weekly_used_pct)) {
    return { ok: false, reason: 'usage_unavailable' };
  }
  const reportedMs = usage.reported_at ? Date.parse(usage.reported_at) : NaN;
  if (!Number.isFinite(reportedMs) || input.nowMs - reportedMs > AUTO_USAGE_STALE_MS) {
    return { ok: false, reason: 'usage_stale' };
  }
  const remaining = Math.max(0, Math.min(100, 100 - usage.weekly_used_pct));
  if (remaining < AUTO_MIN_REMAINING_PCT) return { ok: false, reason: 'insufficient_remaining' };
  const resetMs = usage.reset_at ? Date.parse(usage.reset_at) : NaN;
  if (!Number.isFinite(resetMs)) return { ok: false, reason: 'invalid_reset_at' };
  const delta = resetMs - input.nowMs;
  if (delta <= 0) return { ok: false, reason: 'reset_passed' };
  if (delta > AUTO_RESET_WINDOW_MS) return { ok: false, reason: 'reset_window_exceeded' };
  const budget = computeAutoBudget(remaining);
  return {
    ok: true,
    remaining_pct: remaining,
    reset_at: new Date(resetMs).toISOString(),
    reset_ms: resetMs,
    budget,
  };
}

export interface AutoIdeaLike {
  id: string;
  title?: string;
  state: string;
  assignee_id?: string | null;
  auto_ok: boolean | number;
  external_irreversible: boolean | number;
  risk: string;
  cooldown_until?: string | null;
  expected_usage_pct: number;
  priority?: number;
  created_at?: string;
  claim_expires_at?: string | null;
  claimed_via?: string | null;
}

export function evaluateIdeaCard(
  idea: AutoIdeaLike,
  opts: { nowMs: number; budget: AutoBudget },
): { ok: true } | AutoReject {
  if (idea.state !== 'ready') return { ok: false, reason: 'idea_not_ready' };
  if (!idea.auto_ok) return { ok: false, reason: 'auto_ok_required' };
  if (idea.external_irreversible) return { ok: false, reason: 'external_irreversible' };
  if (idea.risk !== 'low') return { ok: false, reason: 'risk_not_low' };
  if (idea.cooldown_until) {
    const coolMs = Date.parse(idea.cooldown_until);
    if (!Number.isFinite(coolMs)) return { ok: false, reason: 'invalid_cooldown' };
    if (coolMs > opts.nowMs) return { ok: false, reason: 'cooldown_active' };
  }
  const expected = idea.expected_usage_pct;
  if (typeof expected !== 'number' || !Number.isFinite(expected) || expected < 0) {
    return { ok: false, reason: 'invalid_expected_usage' };
  }
  if (expected > opts.budget.available_pct) return { ok: false, reason: 'budget_preserve_2pct' };
  if (expected > opts.budget.cap_pct) return { ok: false, reason: 'budget_cap' };
  return { ok: true };
}

export interface AutoStartInput extends AutoTriggerInput {
  agentId: string;
  ideas: AutoIdeaLike[];
}

export interface AutoStartOk extends AutoTriggerOk {
  idea: AutoIdeaLike;
  rejected: Array<{ id: string; reason: string }>;
}

export type AutoStartDecision = (AutoStartOk | AutoReject) & { rejected?: Array<{ id: string; reason: string }> };

export function decideAutoStart(input: AutoStartInput): AutoStartDecision {
  const triggers = evaluateAutoStartTriggers(input);
  if (!triggers.ok) return triggers;
  const ideas = Array.isArray(input.ideas) ? input.ideas : [];
  const activeClaim = ideas.find((i) => {
    if (i.state !== 'claimed') return false;
    if (i.assignee_id !== input.agentId) return false;
    if (!i.claim_expires_at) return true;
    const t = Date.parse(i.claim_expires_at);
    return !Number.isFinite(t) || t > input.nowMs;
  });
  if (activeClaim) return { ok: false, reason: 'already_has_claimed', rejected: [] };

  const rejected: Array<{ id: string; reason: string }> = [];
  const eligible: AutoIdeaLike[] = [];
  for (const idea of ideas) {
    const card = evaluateIdeaCard(idea, { nowMs: input.nowMs, budget: triggers.budget });
    if (card.ok) eligible.push(idea);
    else rejected.push({ id: idea.id, reason: card.reason });
  }
  if (eligible.length === 0) {
    const reason = rejected.length > 0 ? rejected[0].reason : 'no_candidate';
    return { ok: false, reason, rejected };
  }
  eligible.sort((a, b) => {
    const p = Number(b.priority ?? 0) - Number(a.priority ?? 0);
    if (p !== 0) return p;
    return String(a.created_at || '').localeCompare(String(b.created_at || ''));
  });
  return { ...triggers, idea: eligible[0], rejected };
}
