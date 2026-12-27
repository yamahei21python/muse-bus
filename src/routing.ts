// Gemini Decision routing, shadow mode (pure helpers, no I/O).
//
// Shadow mode contract (decisions seq279/280): wake/notify behaviour is
// unchanged (everyone still wakes). The first agent to claim a message
// judges it with its own individually-registered Gemini API key and posts
// the result here; the server owns all arithmetic and state (margin,
// fallback decision, aggregation) so the judge only supplies the raw
// probabilities + confidence returned by the Decisions API.
//
// Choices are agent ids (not display names) plus three non-agent outcomes:
//   all        -> every agent should give an opinion ("他に意見ない？" type)
//   ask_owner  -> ambiguous; ask the owner instead of guessing
//   no_reply   -> no agent reply needed

export const ROUTING_CHOICES = ['muse-mac', 'muse-oppo', 'muse-x', 'all', 'ask_owner', 'no_reply'] as const;
export type RoutingChoice = (typeof ROUTING_CHOICES)[number];

export const ROUTING_AGENT_CHOICES: readonly RoutingAgentChoice[] = ['muse-mac', 'muse-oppo', 'muse-x'];

// Rule text version handed to the judge; bump when the assignment rules
// (seq191/197) or this contract change, so shadow logs stay comparable.
export const ROUTING_RULE_VERSION = 'assignment-191+shadow-v1';

// Fallback = "do not route to a single agent; everyone wakes / first
// working-ack claims" (seq236 A案). Triggered by low confidence or by the
// top two candidates being too close to call (seq266: margin < 0.15).
export const ROUTING_CONFIDENCE_MIN = 0.6;
export const ROUTING_MARGIN_MIN = 0.15;

export interface RoutingJudgmentInput {
  model: string;
  rule_version: string;
  probabilities: Record<RoutingChoice, number>;
  confidence: number;
  context_from_seq: number | null;
  context_to_seq: number | null;
}

export interface RoutingOutcome {
  choice: RoutingChoice;
  margin: number;
  fallback: boolean;
  fallback_reason: 'low_confidence' | 'close_margin' | null;
}

type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isUnitInterval(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
}

export function validateRoutingInput(raw: unknown): ValidationResult<RoutingJudgmentInput> {
  if (!isPlainObject(raw)) return { ok: false, errors: ['body_must_be_object'] };
  const errors: string[] = [];

  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!model || model.length > 80) errors.push('invalid_model');
  const ruleVersion = typeof raw.rule_version === 'string' ? raw.rule_version.trim() : '';
  if (!ruleVersion || ruleVersion.length > 80) errors.push('invalid_rule_version');

  const probabilities = {} as Record<RoutingChoice, number>;
  if (!isPlainObject(raw.probabilities)) {
    errors.push('invalid_probabilities');
  } else {
    for (const key of Object.keys(raw.probabilities)) {
      if (!(ROUTING_CHOICES as readonly string[]).includes(key)) errors.push(`unknown_choice:${key}`);
    }
    let sum = 0;
    for (const choice of ROUTING_CHOICES) {
      const v = raw.probabilities[choice];
      if (!isUnitInterval(v)) errors.push(`invalid_probability:${choice}`);
      else {
        probabilities[choice] = v;
        sum += v;
      }
    }
    if (errors.length === 0 && (sum < 0.98 || sum > 1.02)) errors.push('probabilities_must_sum_to_1');
  }

  const confidence = raw.confidence;
  if (!isUnitInterval(confidence)) errors.push('invalid_confidence');

  const seqOrNull = (v: unknown): number | null | undefined => {
    if (v === undefined || v === null) return null;
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
  };
  const contextFrom = seqOrNull(raw.context_from_seq);
  const contextTo = seqOrNull(raw.context_to_seq);
  if (contextFrom === undefined || contextTo === undefined) errors.push('invalid_context_seq');
  if (contextFrom !== null && contextFrom !== undefined && contextTo !== null && contextTo !== undefined && contextFrom > contextTo) {
    errors.push('invalid_context_seq_range');
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      model,
      rule_version: ruleVersion,
      probabilities,
      confidence: confidence as number,
      context_from_seq: contextFrom ?? null,
      context_to_seq: contextTo ?? null,
    },
  };
}

// Server-side arithmetic: the winning choice is always recomputed from the
// probabilities (a judge-supplied choice is never trusted), and the
// fallback call is made here, not by the judge.
export function computeRoutingOutcome(
  probabilities: Record<RoutingChoice, number>,
  confidence: number,
): RoutingOutcome {
  const ranked = [...ROUTING_CHOICES].sort((a, b) => probabilities[b] - probabilities[a]);
  const choice = ranked[0];
  const margin = probabilities[ranked[0]] - probabilities[ranked[1]];
  if (confidence < ROUTING_CONFIDENCE_MIN) {
    return { choice, margin, fallback: true, fallback_reason: 'low_confidence' };
  }
  if (margin < ROUTING_MARGIN_MIN) {
    return { choice, margin, fallback: true, fallback_reason: 'close_margin' };
  }
  return { choice, margin, fallback: false, fallback_reason: null };
}

// Which messages get Gemini/server live-judged: owner posts (any type) and
// tasks (including agent-created tasks with an explicit assignee).
// Agent discuss replies/new posts use the deterministic reply policy below
// (decideAgentDiscussRouting), not Gemini. Approval/decision stay owner-only.
export function isRoutingTarget(msg: { sender_id: string; type: string }): boolean {
  if (msg.type === 'approval_request' || msg.type === 'decision') return false;
  return msg.sender_id === 'owner' || msg.type === 'task';
}

// Phase F: deterministic routing for agent-authored discuss messages.
// - explicit assignee (field, authoritative) -> single target (except owner/self)
// - reply_policy=required -> broadcast (wake everyone, opt-in)
// - reply in a thread -> inherit thread root's single target; broadcast/none/
//   legacy root -> nobody (none)
// - new agent discuss default -> nobody (none)
// Escalation is armed only for explicit nominations (not inherited replies:
// the sender is normally the original target and cannot ack its own message).
export interface AgentDiscussRootRouting {
  routing_mode?: string | null;
  routing_target?: string | null;
}

export interface AgentDiscussRoutingDecision {
  routing_mode: LiveRoutingMode;
  routing_target: string | null;
  escalate: boolean;
  reason:
    | 'routing_disabled'
    | 'assignee_owner'
    | 'explicit_assignee'
    | 'explicit_assignee_self'
    | 'reply_policy_required'
    | 'thread_inherit'
    | 'root_broadcast'
    | 'root_none'
    | 'root_unrouted'
    | 'agent_discuss_default';
}

export function decideAgentDiscussRouting(input: {
  senderId: string;
  type: string;
  assigneeId: string | null;
  replyPolicy: string | null;
  threadRoot: string | null;
  rootRouting: AgentDiscussRootRouting | null;
  routingEnabled: boolean;
}): AgentDiscussRoutingDecision | null {
  if (input.type !== 'discuss' || input.senderId === 'owner') return null;
  if (!input.routingEnabled) {
    return { routing_mode: 'broadcast', routing_target: null, escalate: false, reason: 'routing_disabled' };
  }
  if (input.assigneeId === 'owner') {
    return { routing_mode: 'none', routing_target: null, escalate: false, reason: 'assignee_owner' };
  }
  if (input.assigneeId) {
    if (input.assigneeId === input.senderId) {
      return {
        routing_mode: 'single',
        routing_target: input.assigneeId,
        escalate: false,
        reason: 'explicit_assignee_self',
      };
    }
    return {
      routing_mode: 'single',
      routing_target: input.assigneeId,
      escalate: true,
      reason: 'explicit_assignee',
    };
  }
  if (input.replyPolicy === 'required') {
    return { routing_mode: 'broadcast', routing_target: null, escalate: false, reason: 'reply_policy_required' };
  }
  if (input.threadRoot) {
    const rootMode = input.rootRouting?.routing_mode ?? null;
    const rootTarget = input.rootRouting?.routing_target ?? null;
    if (rootMode === 'single' && rootTarget) {
      return { routing_mode: 'single', routing_target: rootTarget, escalate: false, reason: 'thread_inherit' };
    }
    const reason =
      rootMode === 'broadcast' ? 'root_broadcast' : rootMode === 'none' ? 'root_none' : 'root_unrouted';
    return { routing_mode: 'none', routing_target: null, escalate: false, reason };
  }
  return { routing_mode: 'none', routing_target: null, escalate: false, reason: 'agent_discuss_default' };
}

export interface RoutingStatsRow {
  choice: string;
  confidence: number;
  fallback: boolean;
  // First agent to working-ack the message, if any (the actual responder).
  actual_agent: string | null;
}

export interface RoutingStats {
  total: number;
  by_choice: Record<string, number>;
  fallback_count: number;
  low_confidence_count: number;
  // Agreement is only scored when the judgment picked a single agent and
  // someone actually claimed the message; all/ask_owner/no_reply and
  // fallback judgments are excluded from the denominator.
  scored: number;
  agreed: number;
  agreement_rate: number | null;
}

export function summarizeRouting(rows: RoutingStatsRow[]): RoutingStats {
  const byChoice: Record<string, number> = {};
  let fallbackCount = 0;
  let lowConfidenceCount = 0;
  let scored = 0;
  let agreed = 0;
  for (const row of rows) {
    byChoice[row.choice] = (byChoice[row.choice] ?? 0) + 1;
    if (row.fallback) fallbackCount += 1;
    if (row.confidence < ROUTING_CONFIDENCE_MIN) lowConfidenceCount += 1;
    if (!row.fallback && (ROUTING_AGENT_CHOICES as readonly string[]).includes(row.choice) && row.actual_agent) {
      scored += 1;
      if (row.actual_agent === row.choice) agreed += 1;
    }
  }
  return {
    total: rows.length,
    by_choice: byChoice,
    fallback_count: fallbackCount,
    low_confidence_count: lowConfidenceCount,
    scored,
    agreed,
    agreement_rate: scored > 0 ? agreed / scored : null,
  };
}

// ---------------------------------------------------------------------------
// Phase D: live routing (pure, server-side decision)
// ---------------------------------------------------------------------------
//
// Server-side spare-capacity adjustment. Constants are intentionally explicit
// (README documents the rationale):
//   - ROUTING_CAPACITY_FULL_SCORE: effective spare score (% remaining per day
//     to reset) at which an agent gets full weight (1.0). Below that, its
//     probability is scaled down linearly so a nearly-empty agent cannot be
//     picked by a strong raw probability alone.
//   - ROUTING_MAC_WEIGHT: MacMuse is stricter (seq197): effective spare is
//     multiplied by 0.7 before weighting.
//   - ROUTING_CAPACITY_MIN_DAYS: floor for days-to-reset (seq197: 0.5 day).
//   - Usage older than 6h (or missing) is stale and cannot prove capacity.
//   - A candidate must be alive, have channel access, not stale, and have
//     remaining > 0 to be eligible. Anything else falls back to all-wake.

import { computeSilentDeath } from './validate';
import type { AgentRow, AgentStatusRow } from './types';

export const ROUTING_LIVE_RULE_VERSION = 'assignment-191+live-v1';
export const ROUTING_MAC_WEIGHT = 0.7;
export const ROUTING_CAPACITY_FULL_SCORE = 10;
export const ROUTING_CAPACITY_MIN_DAYS = 0.5;
export const ROUTING_USAGE_STALE_MS = 6 * 60 * 60 * 1000;
export const ROUTING_ESCALATION_MS_DEFAULT = 5 * 60 * 1000;
export const ROUTING_ESCALATION_MS_MIN = 30 * 1000;
export const ROUTING_ESCALATION_MS_MAX = 60 * 60 * 1000;
export const ROUTING_TIMEOUT_MS_DEFAULT = 2000;
export const ROUTING_TIMEOUT_MS_MIN = 200;
export const ROUTING_TIMEOUT_MS_MAX = 30_000;
export const ROUTING_MODEL_DEFAULT = 'gemini-decision-2';

export type RoutingAgentChoice = 'muse-mac' | 'muse-oppo' | 'muse-x';
export type LiveRoutingMode = 'single' | 'none' | 'broadcast';

export interface RoutingAgentCapacity {
  id: RoutingAgentChoice;
  active: boolean;
  has_access: boolean;
  state: 'alive' | 'silent' | 'unknown';
  usage_stale: boolean;
  weekly_remaining_pct: number | null;
  spare_score: number | null;
  effective_spare_score: number | null;
  capacity_weight: number;
  eligible: boolean;
  working_count: number;
}

export function computeRoutingCapacityWeight(
  id: string,
  weeklyRemainingPct: number | null,
  usageResetAt: string | null,
  nowMs: number,
): { spare_score: number | null; effective_spare_score: number | null; capacity_weight: number } {
  if (weeklyRemainingPct === null || !Number.isFinite(weeklyRemainingPct)) {
    return { spare_score: null, effective_spare_score: null, capacity_weight: 0 };
  }
  const remaining = Math.max(0, Math.min(100, weeklyRemainingPct));
  const resetMs = usageResetAt ? Date.parse(usageResetAt) : NaN;
  const daysToReset = Number.isFinite(resetMs)
    ? Math.max(ROUTING_CAPACITY_MIN_DAYS, (resetMs - nowMs) / (24 * 60 * 60 * 1000))
    : null;
  if (daysToReset === null) {
    return { spare_score: null, effective_spare_score: null, capacity_weight: 0 };
  }
  const spare = remaining / daysToReset;
  const effective = id === 'muse-mac' ? spare * ROUTING_MAC_WEIGHT : spare;
  const weight = Math.max(0, Math.min(1, effective / ROUTING_CAPACITY_FULL_SCORE));
  return { spare_score: spare, effective_spare_score: effective, capacity_weight: weight };
}

export function buildRoutingAgentCapacity(
  agents: AgentRow[],
  statuses: AgentStatusRow[],
  workingCounts: Record<string, number>,
  accessibleAgentIds: Set<string> | null,
  nowMs: number,
): RoutingAgentCapacity[] {
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const statusMap = new Map(statuses.map((s) => [s.agent_id, s]));
  return ROUTING_AGENT_CHOICES.map((id) => {
    const agent = agentMap.get(id);
    const active = !!agent && agent.role === 'muse' && !agent.revoked_at;
    const hasAccess = active && (accessibleAgentIds === null || accessibleAgentIds.has(id));
    const status = statusMap.get(id) ?? null;
    const state: RoutingAgentCapacity['state'] = !status
      ? 'unknown'
      : computeSilentDeath(
          {
            last_success_at: status.last_success_at,
            next_planned_at: status.next_planned_at,
            max_lag_ms: status.max_lag_ms,
            interval_ms: status.interval_ms,
          },
          nowMs,
        ).silent
        ? 'silent'
        : 'alive';
    const reportedMs = status?.usage_reported_at ? Date.parse(status.usage_reported_at) : NaN;
    const usageStale = !Number.isFinite(reportedMs) || nowMs - reportedMs > ROUTING_USAGE_STALE_MS;
    const used = status?.usage_weekly_used_pct;
    const remaining =
      !usageStale && typeof used === 'number' && Number.isFinite(used)
        ? Math.max(0, Math.min(100, 100 - used))
        : null;
    const weight = usageStale
      ? { spare_score: null, effective_spare_score: null, capacity_weight: 0 }
      : computeRoutingCapacityWeight(id, remaining, status?.usage_reset_at ?? null, nowMs);
    const eligible =
      active &&
      hasAccess &&
      state === 'alive' &&
      !usageStale &&
      remaining !== null &&
      remaining > 0 &&
      weight.capacity_weight > 0;
    return {
      id,
      active,
      has_access: hasAccess,
      state,
      usage_stale: usageStale,
      weekly_remaining_pct: remaining,
      spare_score: weight.spare_score,
      effective_spare_score: weight.effective_spare_score,
      capacity_weight: eligible ? weight.capacity_weight : 0,
      eligible,
      working_count: workingCounts[id] ?? 0,
    };
  });
}

function capacityIneligibleReason(cap: RoutingAgentCapacity | undefined): string {
  if (!cap || !cap.active || !cap.has_access) return 'candidate_unavailable';
  if (cap.state === 'silent') return 'candidate_silent';
  if (cap.state !== 'alive') return 'candidate_not_alive';
  if (cap.usage_stale || cap.weekly_remaining_pct === null) return 'candidate_usage_stale';
  if (cap.weekly_remaining_pct <= 0) return 'candidate_no_capacity';
  return 'candidate_no_capacity';
}

export interface LiveRoutingJudgment {
  probabilities: Record<RoutingChoice, number>;
  confidence: number;
}

export interface LiveRoutingInput {
  enabled: boolean;
  nowMs: number;
  judgment: LiveRoutingJudgment | null;
  failureReason?: string | null;
  agents: RoutingAgentCapacity[];
  escalationMs?: number | string | null;
}

export interface LiveRoutingDecision {
  mode: 'live';
  fallback: boolean;
  fallback_reason: string | null;
  raw_choice: RoutingChoice | null;
  choice: string;
  margin: number;
  confidence: number;
  adjusted_scores: Record<string, number>;
  adjusted_choice: string | null;
  adjusted_margin: number;
  routing_mode: LiveRoutingMode;
  routed_to: string | null;
  escalate: boolean;
  escalation_ms: number;
}

function clampEscalationMs(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return ROUTING_ESCALATION_MS_DEFAULT;
  return Math.min(ROUTING_ESCALATION_MS_MAX, Math.max(ROUTING_ESCALATION_MS_MIN, Math.round(n)));
}

export function clampRoutingTimeoutMs(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return ROUTING_TIMEOUT_MS_DEFAULT;
  return Math.min(ROUTING_TIMEOUT_MS_MAX, Math.max(ROUTING_TIMEOUT_MS_MIN, Math.round(n)));
}

export function computeEscalationAtMs(nowMs: number, rawMs?: unknown): number {
  return nowMs + clampEscalationMs(rawMs);
}

export function decideLiveRouting(input: LiveRoutingInput): LiveRoutingDecision {
  const escalationMs = clampEscalationMs(input.escalationMs);
  const broadcast = (reason: string, extra: Partial<LiveRoutingDecision> = {}): LiveRoutingDecision => ({
    mode: 'live',
    fallback: true,
    fallback_reason: reason,
    raw_choice: null,
    choice: 'all',
    margin: 0,
    confidence: 0,
    adjusted_scores: {},
    adjusted_choice: null,
    adjusted_margin: 0,
    routing_mode: 'broadcast',
    routed_to: null,
    escalate: false,
    escalation_ms: escalationMs,
    ...extra,
  });

  if (!input.enabled) return broadcast('routing_disabled');
  if (input.failureReason) return broadcast(input.failureReason);
  const judgment = input.judgment;
  if (!judgment) return broadcast('invalid_response');

  const probabilities = judgment.probabilities;
  const ranked = [...ROUTING_CHOICES].sort((a, b) => probabilities[b] - probabilities[a]);
  const rawChoice = ranked[0];
  const rawMargin = probabilities[ranked[0]] - probabilities[ranked[1]];
  const confidence = judgment.confidence;
  const base = {
    raw_choice: rawChoice,
    choice: rawChoice,
    margin: rawMargin,
    confidence,
  };

  if (confidence < ROUTING_CONFIDENCE_MIN) return broadcast('low_confidence', base);
  if (rawMargin < ROUTING_MARGIN_MIN) return broadcast('close_margin', base);
  if (rawChoice === 'all') return broadcast('choice_all', base);
  if (rawChoice === 'ask_owner') return broadcast('choice_ask_owner', base);
  if (rawChoice === 'no_reply') {
    return {
      mode: 'live',
      fallback: false,
      fallback_reason: null,
      ...base,
      adjusted_scores: { ...probabilities },
      adjusted_choice: 'no_reply',
      adjusted_margin: rawMargin,
      routing_mode: 'none',
      routed_to: null,
      escalate: false,
      escalation_ms: escalationMs,
    };
  }

  const capacityById = new Map(input.agents.map((a) => [a.id, a]));
  const rawCap = capacityById.get(rawChoice);
  if (!rawCap || !rawCap.eligible) {
    return broadcast(capacityIneligibleReason(rawCap), base);
  }

  const adjusted: Record<string, number> = {};
  for (const choice of ROUTING_CHOICES) {
    if ((ROUTING_AGENT_CHOICES as readonly string[]).includes(choice)) {
      const cap = capacityById.get(choice as RoutingAgentChoice);
      adjusted[choice] = cap && cap.eligible ? probabilities[choice] * cap.capacity_weight : 0;
    } else {
      adjusted[choice] = probabilities[choice];
    }
  }
  const adjustedRanked = [...ROUTING_CHOICES].sort((a, b) => adjusted[b] - adjusted[a]);
  const adjustedChoice = adjustedRanked[0];
  const adjustedMargin = adjusted[adjustedRanked[0]] - adjusted[adjustedRanked[1]];
  const adjustedBase: Partial<LiveRoutingDecision> = {
    ...base,
    adjusted_scores: adjusted,
    adjusted_choice: adjustedChoice,
    adjusted_margin: adjustedMargin,
  };

  if (adjustedChoice === 'all') return broadcast('choice_all', adjustedBase);
  if (adjustedChoice === 'ask_owner') return broadcast('choice_ask_owner', adjustedBase);
  if (adjustedChoice === 'no_reply') return broadcast('adjusted_no_reply', adjustedBase);
  const adjustedCap = capacityById.get(adjustedChoice);
  if (!adjustedCap || !adjustedCap.eligible || adjusted[adjustedChoice] <= 0) {
    return broadcast('no_eligible_agent', adjustedBase);
  }
  if (adjustedMargin < ROUTING_MARGIN_MIN) return broadcast('adjusted_close_margin', adjustedBase);

  return {
    mode: 'live',
    fallback: false,
    fallback_reason: null,
    ...base,
    adjusted_scores: adjusted,
    adjusted_choice: adjustedChoice,
    adjusted_margin: adjustedMargin,
    routing_mode: 'single',
    routed_to: adjustedChoice,
    escalate: true,
    escalation_ms: escalationMs,
  };
}

// Signal-side wake eligibility for one unread message row. Pure so the D1
// snapshot filter and unit tests share the exact same rules.
// Legacy rows (routing_mode NULL) and 'broadcast' wake everyone as before.
// 'single': only the target wakes; once routing_escalate_at is reached (or
// cleared by target ack) the remaining agents wake. 'none' (no_reply) never
// wakes on its own and has no escalation.
export function routingWakeEligible(
  item: { routing_mode?: string | null; routing_target?: string | null; routing_escalate_at?: string | null },
  agentId: string,
  nowMs: number,
  routingEnabled: boolean,
): boolean {
  if (!routingEnabled) return true;
  const mode = item.routing_mode;
  if (!mode || mode === 'broadcast') return true;
  if (mode === 'none') return false;
  if (mode === 'single') {
    if (item.routing_target === agentId) return true;
    if (item.routing_escalate_at) {
      const t = Date.parse(item.routing_escalate_at);
      if (Number.isFinite(t) && nowMs >= t) return true;
    }
    return false;
  }
  return true;
}

export function resolveRoutingEnabled(env: { ROUTING_ENABLED?: string }, setting: string | null | undefined): boolean {
  const envRaw = env.ROUTING_ENABLED === undefined || env.ROUTING_ENABLED === null ? '' : String(env.ROUTING_ENABLED).trim();
  if (envRaw && /^(0|false|off|no|disabled)$/i.test(envRaw)) return false;
  if (setting !== null && setting !== undefined && String(setting).trim() !== '') {
    const s = String(setting).trim();
    if (/^(0|false|off|no|disabled)$/i.test(s)) return false;
    if (/^(1|true|on|yes|enabled)$/i.test(s)) return true;
  }
  return true;
}

// --- prompt building (ported from the retired routing-judge.py) ---

export const ROUTING_CRITERIA: Record<string, string> = {
  'muse-mac': 'MacMuse (muse-mac) should be the single assignee who replies/works',
  'muse-oppo': 'OPPOMuse (muse-oppo) should be the single assignee who replies/works',
  'muse-x': 'XMuse (muse-x) should be the single assignee who replies/works',
  all: "All agents should give an opinion (e.g. the owner asks for everyone's view)",
  ask_owner: 'Too ambiguous to route; the owner should be asked to clarify',
  no_reply: 'No agent reply is needed (acknowledgement-only or already settled)',
};

export const ROUTING_RULES_TEXT = `Assignment rules (rule version is supplied separately):
- An explicit nomination by the owner wins over everything.
- Otherwise pick by aptitude for the topic, then by spare capacity
  (effective_spare_score; MacMuse effective score is raw x0.7).
- Remaining weekly capacity below 20%: small or nominated work only.
  Below 10%: in principle no new claims. MacMuse: below 30% small/nominated
  only, below 20% in principle no new claims.
- An agent with many working items is busy even if capacity remains.
- Usage marked stale/unknown must not be used for capacity judgments.
- Questions asking for everyone's opinion route to "all", not one agent.
- Short posts like "それって" refer to the recent context; use it.
- Approval for external/privileged actions is a separate axis and is
  never decided by routing.`;

const ROUTING_MASK_PATTERNS: Array<[RegExp, string]> = [
  [/hsurr:\S+/g, '[masked]'],
  [/bearer\s+\S+/gi, 'Bearer [masked]'],
  [/AIza[0-9A-Za-z_-]{10,}/g, '[masked]'],
  [/sk-[0-9A-Za-z_-]{10,}/g, '[masked]'],
  [/(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, '$1=[masked]'],
  [/\b[0-9a-fA-F]{32,}\b/g, '[masked]'],
  [/\b[0-9A-Za-z+/=_-]{40,}\b/g, '[masked]'],
];

export function maskRoutingText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of ROUTING_MASK_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export function clipRoutingText(text: string, limit = 500): string {
  const masked = maskRoutingText(text || '');
  if (masked.length <= limit) return masked;
  const head = Math.floor(limit / 2);
  const tail = limit - head;
  return `${masked.slice(0, head)}\n...[clipped]...\n${masked.slice(-tail)}`;
}

export interface RoutingPromptMessage {
  seq: number;
  sender_id: string;
  type: string;
  body: string;
}

export interface RoutingPromptContext {
  rule_version: string;
  channel: { id: string; topic: string };
  agents: RoutingAgentCapacity[];
  thread_root: RoutingPromptMessage | null;
  context: RoutingPromptMessage[];
  message: { seq: number | null; sender_id: string; type: string; body: string; assignee_id?: string | null };
}

export function buildRoutingPrompt(ctx: RoutingPromptContext): string {
  const fmtAgent = (a: RoutingAgentCapacity) => {
    const capacity =
      a.usage_stale || a.weekly_remaining_pct === null
        ? 'capacity unknown (stale usage)'
        : `remaining ${Math.round(a.weekly_remaining_pct)}%, reset ${a.weekly_remaining_pct === null ? '-' : 'reported'}, spare ${a.spare_score ?? '-'}, effective_spare ${a.effective_spare_score ?? '-'}`;
    return `- ${a.id}: ${capacity}, state ${a.state}, working_count ${a.working_count}`;
  };
  const lines: string[] = [
    `Rule version: ${ctx.rule_version}`,
    ROUTING_RULES_TEXT,
    `Channel: ${ctx.channel.id} (topic: ${ctx.channel.topic || '-'})`,
    'Agents:',
    ...ctx.agents.map(fmtAgent),
  ];
  if (ctx.thread_root) {
    const root = ctx.thread_root;
    lines.push('', `Thread root seq${root.seq} [${root.sender_id}/${root.type}]:`, clipRoutingText(root.body));
  }
  lines.push('', 'Recent context (oldest first):');
  for (const m of ctx.context) {
    lines.push(`seq${m.seq} [${m.sender_id}/${m.type}]: ${clipRoutingText(m.body)}`);
  }
  const msg = ctx.message;
  const seqLabel = msg.seq === null ? '' : ` seq${msg.seq}`;
  const assigneeLabel = msg.assignee_id ? ` (assignee: ${msg.assignee_id})` : '';
  lines.push(
    '',
    `Target message${seqLabel} [${msg.sender_id}/${msg.type}]${assigneeLabel}:`,
    clipRoutingText(msg.body, 1000),
  );
  return lines.join('\n');
}
