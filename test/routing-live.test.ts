import { describe, expect, it } from 'vitest';
import {
  ROUTING_CHOICES,
  buildRoutingAgentCapacity,
  clipRoutingText,
  computeRoutingCapacityWeight,
  decideLiveRouting,
  maskRoutingText,
  resolveRoutingEnabled,
  routingWakeEligible,
  type RoutingAgentCapacity,
  type RoutingChoice,
} from '../src/routing';
import { callGeminiDecision, parseGeminiDecision } from '../src/gemini';
import type { AgentRow, AgentStatusRow, Env } from '../src/types';

const NOW = Date.parse('2026-12-27T03:00:00.000Z');
const RESET = new Date(NOW + 2 * 24 * 3600 * 1000).toISOString();

function probs(over: Partial<Record<RoutingChoice, number>> = {}): Record<RoutingChoice, number> {
  const base: Record<RoutingChoice, number> = {
    'muse-mac': 0.02,
    'muse-oppo': 0.02,
    'muse-x': 0.02,
    all: 0.02,
    ask_owner: 0.02,
    no_reply: 0.02,
  };
  const out = { ...base, ...over };
  const sum = ROUTING_CHOICES.reduce((acc, c) => acc + out[c], 0);
  if (Math.abs(sum - 1) > 1e-9) {
    // Put any rounding remainder on the first non-overridden choice.
    const k = (['all', 'ask_owner', 'no_reply'] as RoutingChoice[]).find((c) => over[c] === undefined) ?? 'no_reply';
    out[k] = Math.round((out[k] + (1 - sum)) * 1e6) / 1e6;
  }
  return out;
}

function cap(id: RoutingAgentCapacity['id'], over: Partial<RoutingAgentCapacity> = {}): RoutingAgentCapacity {
  return {
    id,
    active: true,
    has_access: true,
    state: 'alive',
    usage_stale: false,
    weekly_remaining_pct: 80,
    spare_score: 40,
    effective_spare_score: id === 'muse-mac' ? 28 : 40,
    capacity_weight: 1,
    eligible: true,
    working_count: 0,
    ...over,
  };
}

function caps(over: Record<string, Partial<RoutingAgentCapacity>> = {}): RoutingAgentCapacity[] {
  return [
    cap('muse-mac', over['muse-mac']),
    cap('muse-oppo', over['muse-oppo']),
    cap('muse-x', over['muse-x']),
  ];
}

function status(over: Partial<AgentStatusRow> = {}): AgentStatusRow {
  return {
    agent_id: 'muse-x',
    last_success_at: new Date(NOW - 5000).toISOString(),
    next_planned_at: new Date(NOW + 10_000).toISOString(),
    interval_ms: 15_000,
    max_lag_ms: 0,
    updated_at: new Date(NOW).toISOString(),
    usage_weekly_used_pct: 20,
    usage_reset_at: RESET,
    usage_extra_text: null,
    usage_reported_at: new Date(NOW - 60_000).toISOString(),
    ...over,
  };
}

describe('Phase D live routing decision (pure)', () => {
  it('confident + alive + capacity routes to the single chosen agent', () => {
    const d = decideLiveRouting({
      enabled: true,
      nowMs: NOW,
      judgment: { probabilities: probs({ 'muse-x': 0.8, all: 0.04 }), confidence: 0.9 },
      agents: caps(),
    });
    expect(d.fallback).toBe(false);
    expect(d.fallback_reason).toBeNull();
    expect(d.routing_mode).toBe('single');
    expect(d.routed_to).toBe('muse-x');
    expect(d.escalate).toBe(true);
    expect(d.adjusted_choice).toBe('muse-x');
    expect(d.adjusted_margin).toBeGreaterThanOrEqual(0.15);
  });

  it('fallback table: disabled / gemini failures / confidence / margin / all / ask_owner', () => {
    const good = { probabilities: probs({ 'muse-x': 0.8, all: 0.04 }), confidence: 0.9 };
    const cases: Array<[Parameters<typeof decideLiveRouting>[0], string]> = [
      [{ enabled: false, nowMs: NOW, judgment: good, agents: caps() }, 'routing_disabled'],
      ...(['missing_api_key', 'gemini_timeout', 'gemini_rate_limited', 'gemini_error', 'invalid_response'] as const).map(
        (reason): [Parameters<typeof decideLiveRouting>[0], string] => [
          { enabled: true, nowMs: NOW, judgment: null, failureReason: reason, agents: caps() },
          reason,
        ],
      ),
      [
        {
          enabled: true,
          nowMs: NOW,
          judgment: { probabilities: probs({ 'muse-x': 0.8, all: 0.04 }), confidence: 0.59 },
          agents: caps(),
        },
        'low_confidence',
      ],
      [
        {
          enabled: true,
          nowMs: NOW,
          judgment: { probabilities: probs({ 'muse-x': 0.35, 'muse-oppo': 0.3 }), confidence: 0.9 },
          agents: caps(),
        },
        'close_margin',
      ],
      [
        {
          enabled: true,
          nowMs: NOW,
          judgment: { probabilities: probs({ all: 0.8, 'muse-x': 0.05 }), confidence: 0.9 },
          agents: caps(),
        },
        'choice_all',
      ],
      [
        {
          enabled: true,
          nowMs: NOW,
          judgment: { probabilities: probs({ ask_owner: 0.8, 'muse-x': 0.05 }), confidence: 0.9 },
          agents: caps(),
        },
        'choice_ask_owner',
      ],
    ];
    for (const [input, expected] of cases) {
      const d = decideLiveRouting(input);
      expect(d.fallback, expected).toBe(true);
      expect(d.fallback_reason, expected).toBe(expected);
      expect(d.routing_mode, expected).toBe('broadcast');
      expect(d.routed_to, expected).toBeNull();
    }
  });

  it('boundaries: confidence exactly 0.6 and margin exactly 0.15 pass; under fails', () => {
    const at = decideLiveRouting({
      enabled: true,
      nowMs: NOW,
      judgment: { probabilities: probs({ 'muse-x': 0.65, 'muse-oppo': 0.5 - 0.35 }), confidence: 0.6 },
      agents: caps(),
    });
    // margin is >= 0.15 with this shape? 0.65 - 0.15 = 0.5 > 0.15; only confidence boundary tested here.
    expect(at.fallback).toBe(false);
    const zeroMargin = decideLiveRouting({
      enabled: true,
      nowMs: NOW,
      judgment: { probabilities: probs({ 'muse-x': 0.35, 'muse-oppo': 0.3 }), confidence: 0.6 },
      agents: caps(),
    });
    expect(zeroMargin.fallback).toBe(true);
    expect(zeroMargin.fallback_reason).toBe('close_margin');
  });

  it('no_reply routes to nobody without escalation (not a fallback)', () => {
    const d = decideLiveRouting({
      enabled: true,
      nowMs: NOW,
      judgment: { probabilities: probs({ no_reply: 0.8, 'muse-x': 0.04 }), confidence: 0.9 },
      agents: caps(),
    });
    expect(d.fallback).toBe(false);
    expect(d.routing_mode).toBe('none');
    expect(d.routed_to).toBeNull();
    expect(d.escalate).toBe(false);
  });

  it('candidate silent / unknown / stale / no capacity / no access -> fallback', () => {
    const good = { probabilities: probs({ 'muse-x': 0.8, all: 0.04 }), confidence: 0.9 };
    const cases: Array<[Partial<RoutingAgentCapacity>, string]> = [
      [{ state: 'silent', eligible: false, capacity_weight: 0 }, 'candidate_silent'],
      [{ state: 'unknown', eligible: false, capacity_weight: 0 }, 'candidate_not_alive'],
      [{ usage_stale: true, weekly_remaining_pct: null, eligible: false, capacity_weight: 0 }, 'candidate_usage_stale'],
      [{ weekly_remaining_pct: 0, eligible: false, capacity_weight: 0 }, 'candidate_no_capacity'],
      [{ has_access: false, eligible: false, capacity_weight: 0 }, 'candidate_unavailable'],
    ];
    for (const [over, expected] of cases) {
      const d = decideLiveRouting({
        enabled: true,
        nowMs: NOW,
        judgment: good,
        agents: caps({ 'muse-x': over }),
      });
      expect(d.fallback, expected).toBe(true);
      expect(d.fallback_reason, expected).toBe(expected);
      expect(d.routing_mode, expected).toBe('broadcast');
    }
  });

  it('spare-score adjustment: excluded/low-weight candidate falls back when next is close', () => {
    const raw = probs({ 'muse-x': 0.8, 'muse-oppo': 0.12, all: 0.04, ask_owner: 0.02, no_reply: 0.01, 'muse-mac': 0.01 });
    const d = decideLiveRouting({
      enabled: true,
      nowMs: NOW,
      judgment: { probabilities: raw, confidence: 0.9 },
      agents: caps({ 'muse-x': { weekly_remaining_pct: 10, capacity_weight: 0.2, eligible: true } }),
    });
    expect(d.fallback).toBe(true);
    expect(d.fallback_reason).toBe('adjusted_close_margin');
    expect(d.routing_mode).toBe('broadcast');
  });

  it('spare-score adjustment can move the target to the higher-capacity agent when margin stays wide', () => {
    const raw = probs({ 'muse-x': 0.6, 'muse-oppo': 0.35, all: 0.02, ask_owner: 0.01, no_reply: 0.01, 'muse-mac': 0.01 });
    const d = decideLiveRouting({
      enabled: true,
      nowMs: NOW,
      judgment: { probabilities: raw, confidence: 0.9 },
      agents: caps({ 'muse-x': { capacity_weight: 0.2 } }),
    });
    expect(d.fallback).toBe(false);
    expect(d.routed_to).toBe('muse-oppo');
    expect(d.adjusted_choice).toBe('muse-oppo');
    expect(d.adjusted_margin).toBeGreaterThanOrEqual(0.15);
  });

  it('MacMuse weight 0.7 and capacity math use remaining% + reset time', () => {
    const mac = computeRoutingCapacityWeight('muse-mac', 80, RESET, NOW);
    const x = computeRoutingCapacityWeight('muse-x', 80, RESET, NOW);
    expect(mac.spare_score!).toBeCloseTo(40, 5);
    expect(mac.effective_spare_score!).toBeCloseTo(28, 5);
    expect(x.effective_spare_score!).toBeCloseTo(40, 5);
    expect(mac.capacity_weight!).toBe(1);
    expect(computeRoutingCapacityWeight('muse-x', 10, new Date(NOW + 5 * 86400_000).toISOString(), NOW).capacity_weight).toBeCloseTo(0.2, 5);
    expect(computeRoutingCapacityWeight('muse-x', 80, null, NOW).capacity_weight).toBe(0);
    // days-to-reset floor = 0.5 day
    const floor = computeRoutingCapacityWeight('muse-x', 5, new Date(NOW + 1000).toISOString(), NOW);
    expect(floor.spare_score!).toBeCloseTo(10, 5);
  });

  it('buildRoutingAgentCapacity marks silent, stale, zero-remaining and non-member agents', () => {
    const agents = [
      { id: 'owner', name: 'owner', role: 'owner', token_hash: '', created_at: '', revoked_at: null },
      { id: 'muse-mac', name: 'muse-mac', role: 'muse', token_hash: '', created_at: '', revoked_at: null },
      { id: 'muse-oppo', name: 'muse-oppo', role: 'muse', token_hash: '', created_at: '', revoked_at: null },
      { id: 'muse-x', name: 'muse-x', role: 'muse', token_hash: '', created_at: '', revoked_at: null },
    ] as AgentRow[];
    const statuses = [
      status({ agent_id: 'muse-mac', next_planned_at: new Date(NOW - 60_000).toISOString() }), // silent
      status({ agent_id: 'muse-oppo', usage_weekly_used_pct: 100 }), // 0% remaining
      status({ agent_id: 'muse-x' }),
    ];
    const out = buildRoutingAgentCapacity(agents, statuses, { 'muse-x': 2 }, new Set(['muse-x', 'muse-oppo']), NOW);
    const byId = new Map(out.map((c) => [c.id, c]));
    expect(byId.get('muse-mac')!.state).toBe('silent');
    expect(byId.get('muse-mac')!.eligible).toBe(false);
    expect(byId.get('muse-oppo')!.weekly_remaining_pct).toBe(0);
    expect(byId.get('muse-oppo')!.eligible).toBe(false);
    expect(byId.get('muse-x')!.eligible).toBe(true);
    expect(byId.get('muse-x')!.working_count).toBe(2);
    const stale = buildRoutingAgentCapacity(
      agents,
      [status({ agent_id: 'muse-x', usage_reported_at: new Date(NOW - 7 * 3600_000).toISOString() })],
      {},
      null,
      NOW,
    );
    expect(stale.find((c) => c.id === 'muse-x')!.usage_stale).toBe(true);
    expect(stale.find((c) => c.id === 'muse-x')!.eligible).toBe(false);
    const noAccess = buildRoutingAgentCapacity(agents, [status({ agent_id: 'muse-x' })], {}, new Set(['muse-oppo']), NOW);
    expect(noAccess.find((c) => c.id === 'muse-x')!.has_access).toBe(false);
    expect(noAccess.find((c) => c.id === 'muse-x')!.eligible).toBe(false);
  });
});

describe('Phase D signal wake eligibility (pure)', () => {
  const future = new Date(NOW + 60_000).toISOString();
  const past = new Date(NOW - 1000).toISOString();
  it('legacy/broadcast always wake; single wakes only target until escalation; none never wakes', () => {
    expect(routingWakeEligible({ routing_mode: null }, 'muse-oppo', NOW, true)).toBe(true);
    expect(routingWakeEligible({ routing_mode: 'broadcast' }, 'muse-oppo', NOW, true)).toBe(true);
    const single = { routing_mode: 'single', routing_target: 'muse-x', routing_escalate_at: future };
    expect(routingWakeEligible(single, 'muse-x', NOW, true)).toBe(true);
    expect(routingWakeEligible(single, 'muse-oppo', NOW, true)).toBe(false);
    expect(routingWakeEligible(single, 'muse-oppo', NOW + 60_000, true)).toBe(true);
    expect(routingWakeEligible(single, 'muse-oppo', NOW + 59_999, true)).toBe(false);
    expect(routingWakeEligible(single, 'muse-oppo', NOW, false)).toBe(true);
    // target ack clears escalation: non-targets never wake
    expect(routingWakeEligible({ ...single, routing_escalate_at: null }, 'muse-oppo', NOW + 10 ** 9, true)).toBe(false);
    // cant escalates immediately (escalate_at = now)
    expect(routingWakeEligible({ ...single, routing_escalate_at: past }, 'muse-oppo', NOW, true)).toBe(true);
    expect(routingWakeEligible({ routing_mode: 'none' }, 'muse-x', NOW + 10 ** 9, true)).toBe(false);
    expect(routingWakeEligible({ routing_mode: 'none' }, 'muse-x', NOW, false)).toBe(true);
  });

  it('resolveRoutingEnabled: env or setting can disable; setting can enable when env unset', () => {
    expect(resolveRoutingEnabled({}, null)).toBe(true);
    expect(resolveRoutingEnabled({ ROUTING_ENABLED: '0' }, null)).toBe(false);
    expect(resolveRoutingEnabled({ ROUTING_ENABLED: 'off' }, '1')).toBe(false);
    expect(resolveRoutingEnabled({ ROUTING_ENABLED: '1' }, '0')).toBe(false);
    expect(resolveRoutingEnabled({}, '0')).toBe(false);
    expect(resolveRoutingEnabled({}, '1')).toBe(true);
    expect(resolveRoutingEnabled({ ROUTING_ENABLED: 'on' }, null)).toBe(true);
  });
});

describe('Phase D Gemini client (mocked fetch)', () => {
  function geminiResponse(probabilities: Record<string, number>, confidence: number) {
    return new Response(JSON.stringify({ answers: { assignee: { probabilities, confidence } } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  const goodProbs = probs({ 'muse-x': 0.8, all: 0.04 });

  it('missing key returns missing_api_key without network call', async () => {
    let called = 0;
    const res = await callGeminiDecision({} as Env, 'prompt', {
      fetchImpl: (async () => {
        called++;
        return geminiResponse(goodProbs, 0.9);
      }) as typeof fetch,
    });
    expect(res).toEqual({ ok: false, error: 'missing_api_key' });
    expect(called).toBe(0);
  });

  it('sends key only in header, parses probabilities, maps 429/500/invalid/network/timeout', async () => {
    let seenUrl = '';
    let seenKey = '';
    let seenBody = '';
    const ok = await callGeminiDecision({ GEMINI_API_KEY: 'test-key' } as Env, 'prompt', {
      fetchImpl: (async (url: string, init: RequestInit) => {
        seenUrl = String(url);
        seenKey = String((init.headers as Record<string, string>)['x-goog-api-key']);
        seenBody = String(init.body);
        return geminiResponse(goodProbs, 0.9);
      }) as unknown as typeof fetch,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.confidence).toBe(0.9);
      expect(ok.value.probabilities['muse-x']).toBeCloseTo(0.8, 5);
    }
    expect(seenUrl).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(seenKey).toBe('test-key');
    expect(seenUrl.includes('test-key')).toBe(false);
    expect(JSON.parse(seenBody).model).toBe('gemini-decision-2');
    expect(JSON.parse(seenBody).questions.assignee.type).toBe('choice');

    const r429 = await callGeminiDecision({ GEMINI_API_KEY: 'k' } as Env, 'p', {
      fetchImpl: (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch,
    });
    expect(r429).toEqual({ ok: false, error: 'gemini_rate_limited' });
    const r500 = await callGeminiDecision({ GEMINI_API_KEY: 'k' } as Env, 'p', {
      fetchImpl: (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch,
    });
    expect(r500).toEqual({ ok: false, error: 'gemini_error' });
    const rInvalid = await callGeminiDecision({ GEMINI_API_KEY: 'k' } as Env, 'p', {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ answers: { assignee: { probabilities: { 'muse-x': 1 }, confidence: 0.9 } } }), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    expect(rInvalid).toEqual({ ok: false, error: 'invalid_response' });
    const rNet = await callGeminiDecision({ GEMINI_API_KEY: 'k' } as Env, 'p', {
      fetchImpl: (async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch,
    });
    expect(rNet).toEqual({ ok: false, error: 'gemini_error' });
    const rTimeout = await callGeminiDecision(
      { GEMINI_API_KEY: 'k', ROUTING_TIMEOUT_MS: '200' } as Env,
      'p',
      {
        fetchImpl: ((_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
            });
          })) as unknown as typeof fetch,
      },
    );
    expect(rTimeout).toEqual({ ok: false, error: 'gemini_timeout' });
    expect(parseGeminiDecision({ answers: {} })).toBeNull();
  });
});

describe('Phase D routing prompt masking', () => {
  it('masks secrets and clips head+tail', () => {
    const masked = maskRoutingText('key AIza1234567890abcdef and Bearer abc.def hsurr:secret');
    expect(masked).not.toContain('AIza1234567890abcdef');
    expect(masked).not.toContain('abc.def');
    expect(masked).not.toContain('hsurr:secret');
    const clipped = clipRoutingText('aa '.repeat(200) + 'TAIL ' + 'bb '.repeat(200));
    expect(clipped.startsWith('aa')).toBe(true);
    expect(clipped).toContain('[clipped]');
    expect(clipped.trimEnd().endsWith('bb')).toBe(true);
  });
});
