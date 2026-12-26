import { describe, expect, it } from 'vitest';
import {
  computeRoutingOutcome,
  isRoutingTarget,
  summarizeRouting,
  validateRoutingInput,
  type RoutingChoice,
} from '../src/routing';

const probs = (over: Partial<Record<RoutingChoice, number>>): Record<RoutingChoice, number> => ({
  'muse-mac': 0.05,
  'muse-oppo': 0.05,
  'muse-x': 0.8,
  all: 0.05,
  ask_owner: 0.03,
  no_reply: 0.02,
  ...over,
});

describe('validateRoutingInput', () => {
  it('accepts a well-formed judgment', () => {
    const r = validateRoutingInput({
      model: 'gemini-decision-2',
      rule_version: 'assignment-191+shadow-v1',
      probabilities: probs({}),
      confidence: 0.8,
      context_from_seq: 270,
      context_to_seq: 279,
    });
    expect(r.ok).toBe(true);
  });

  it('rejects missing choices, unknown choices and bad sums', () => {
    const missing = validateRoutingInput({
      model: 'm', rule_version: 'v', confidence: 0.5,
      probabilities: { 'muse-x': 1 },
    });
    expect(missing.ok).toBe(false);
    const unknown = validateRoutingInput({
      model: 'm', rule_version: 'v', confidence: 0.5,
      probabilities: { ...probs({}), 'muse-y': 0 },
    });
    expect(unknown.ok).toBe(false);
    const badSum = validateRoutingInput({
      model: 'm', rule_version: 'v', confidence: 0.5,
      probabilities: probs({ 'muse-x': 0.2 }),
    });
    expect(badSum.ok).toBe(false);
  });

  it('rejects out-of-range confidence and inverted context range', () => {
    expect(validateRoutingInput({
      model: 'm', rule_version: 'v', confidence: 1.5, probabilities: probs({}),
    }).ok).toBe(false);
    expect(validateRoutingInput({
      model: 'm', rule_version: 'v', confidence: 0.5, probabilities: probs({}),
      context_from_seq: 10, context_to_seq: 9,
    }).ok).toBe(false);
  });
});

describe('computeRoutingOutcome', () => {
  it('picks the argmax and routes when confident with a clear margin', () => {
    const o = computeRoutingOutcome(probs({}), 0.8);
    expect(o.choice).toBe('muse-x');
    expect(o.margin).toBeCloseTo(0.75);
    expect(o.fallback).toBe(false);
  });

  it('falls back on low confidence even with a clear margin', () => {
    const o = computeRoutingOutcome(probs({}), 0.5);
    expect(o.fallback).toBe(true);
    expect(o.fallback_reason).toBe('low_confidence');
  });

  it('falls back when the top two are within 0.15', () => {
    const o = computeRoutingOutcome(
      probs({ 'muse-x': 0.4, 'muse-mac': 0.32, 'muse-oppo': 0.1, all: 0.1, ask_owner: 0.05, no_reply: 0.03 }),
      0.9,
    );
    expect(o.choice).toBe('muse-x');
    expect(o.fallback).toBe(true);
    expect(o.fallback_reason).toBe('close_margin');
  });
});

describe('isRoutingTarget', () => {
  it('routes owner posts and tasks only', () => {
    expect(isRoutingTarget({ sender_id: 'owner', type: 'discuss' })).toBe(true);
    expect(isRoutingTarget({ sender_id: 'muse-mac', type: 'task' })).toBe(true);
    expect(isRoutingTarget({ sender_id: 'muse-mac', type: 'discuss' })).toBe(false);
    expect(isRoutingTarget({ sender_id: 'owner', type: 'approval_request' })).toBe(false);
    expect(isRoutingTarget({ sender_id: 'muse-mac', type: 'decision' })).toBe(false);
  });
});

describe('summarizeRouting', () => {
  it('scores agreement only for non-fallback single-agent judgments with an actual responder', () => {
    const stats = summarizeRouting([
      { choice: 'muse-x', confidence: 0.9, fallback: false, actual_agent: 'muse-x' },
      { choice: 'muse-mac', confidence: 0.9, fallback: false, actual_agent: 'muse-x' },
      { choice: 'all', confidence: 0.9, fallback: false, actual_agent: 'muse-x' },
      { choice: 'muse-oppo', confidence: 0.4, fallback: true, actual_agent: 'muse-oppo' },
      { choice: 'no_reply', confidence: 0.9, fallback: false, actual_agent: null },
    ]);
    expect(stats.total).toBe(5);
    expect(stats.by_choice['muse-x']).toBe(1);
    expect(stats.fallback_count).toBe(1);
    expect(stats.low_confidence_count).toBe(1);
    expect(stats.scored).toBe(2);
    expect(stats.agreed).toBe(1);
    expect(stats.agreement_rate).toBe(0.5);
  });

  it('reports null agreement rate with nothing scored', () => {
    expect(summarizeRouting([]).agreement_rate).toBeNull();
  });
});
