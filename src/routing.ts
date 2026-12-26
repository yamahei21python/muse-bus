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

export const ROUTING_AGENT_CHOICES: readonly RoutingChoice[] = ['muse-mac', 'muse-oppo', 'muse-x'];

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

// Which messages get shadow-judged: owner posts (any type) and tasks.
// Agent chatter is not routed, and approval requests stay owner-only.
export function isRoutingTarget(msg: { sender_id: string; type: string }): boolean {
  if (msg.type === 'approval_request' || msg.type === 'decision') return false;
  return msg.sender_id === 'owner' || msg.type === 'task';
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
    if (!row.fallback && ROUTING_AGENT_CHOICES.includes(row.choice as RoutingChoice) && row.actual_agent) {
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
