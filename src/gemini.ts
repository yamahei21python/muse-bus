// Server-side Gemini Decision client for live routing (Phase D).
// The API key lives only in the Worker secret GEMINI_API_KEY; it is never
// logged, returned in responses, or stored in D1. Callers treat every failure
// as a routing fallback (all agents wake), never as a delivery failure.
import type { Env } from './types';
import {
  ROUTING_CHOICES,
  ROUTING_CRITERIA,
  ROUTING_MODEL_DEFAULT,
  ROUTING_TIMEOUT_MS_DEFAULT,
  clampRoutingTimeoutMs,
  type RoutingChoice,
} from './routing';

const GEMINI_DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export interface GeminiJudgment {
  probabilities: Record<RoutingChoice, number>;
  confidence: number;
}

export type GeminiDecisionResult =
  | { ok: true; value: GeminiJudgment }
  | {
      ok: false;
      error:
        | 'missing_api_key'
        | 'gemini_timeout'
        | 'gemini_rate_limited'
        | 'gemini_error'
        | 'invalid_response';
    };

function isUnit(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
}

export function parseGeminiDecision(raw: unknown): GeminiJudgment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const answers = (raw as Record<string, unknown>).answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null;
  const assignee = (answers as Record<string, unknown>).assignee;
  if (!assignee || typeof assignee !== 'object' || Array.isArray(assignee)) return null;
  const a = assignee as Record<string, unknown>;
  const probs = a.probabilities;
  if (!probs || typeof probs !== 'object' || Array.isArray(probs)) return null;
  const p = probs as Record<string, unknown>;
  const keys = Object.keys(p).sort();
  if (keys.length !== ROUTING_CHOICES.length) return null;
  for (const choice of ROUTING_CHOICES) {
    if (!(choice in p)) return null;
  }
  const probabilities = {} as Record<RoutingChoice, number>;
  let sum = 0;
  for (const choice of ROUTING_CHOICES) {
    const v = p[choice];
    if (!isUnit(v)) return null;
    probabilities[choice] = v;
    sum += v;
  }
  if (sum < 0.98 || sum > 1.02) return null;
  if (!isUnit(a.confidence)) return null;
  return { probabilities, confidence: a.confidence };
}

export async function callGeminiDecision(
  env: Env,
  promptInput: string,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<GeminiDecisionResult> {
  const apiKey = typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  if (!apiKey) return { ok: false, error: 'missing_api_key' };
  const base = (env.ROUTING_GEMINI_BASE || GEMINI_DEFAULT_BASE).replace(/\/+$/, '');
  const model = env.ROUTING_MODEL || ROUTING_MODEL_DEFAULT;
  const timeoutMs = env.ROUTING_TIMEOUT_MS
    ? clampRoutingTimeoutMs(env.ROUTING_TIMEOUT_MS)
    : ROUTING_TIMEOUT_MS_DEFAULT;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') return { ok: false, error: 'gemini_error' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}/decisions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        model,
        input: promptInput,
        questions: {
          assignee: {
            type: 'choice',
            instructions:
              'Who should handle the target message, under the assignment rules in the input?',
            criteria: ROUTING_CRITERIA,
          },
        },
      }),
      signal: controller.signal,
    });
    if (res.status === 429) return { ok: false, error: 'gemini_rate_limited' };
    if (!res.ok) return { ok: false, error: 'gemini_error' };
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      return { ok: false, error: 'invalid_response' };
    }
    const judgment = parseGeminiDecision(parsed);
    if (!judgment) return { ok: false, error: 'invalid_response' };
    return { ok: true, value: judgment };
  } catch (err) {
    const aborted =
      controller.signal.aborted ||
      (err instanceof Error && (err.name === 'AbortError' || /aborted|timeout/i.test(err.message)));
    return { ok: false, error: aborted ? 'gemini_timeout' : 'gemini_error' };
  } finally {
    clearTimeout(timer);
  }
}
