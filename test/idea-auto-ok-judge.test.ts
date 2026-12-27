import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { sha256Hex } from '../src/auth';
import { renderAppHtml } from '../src/web';
import { callGeminiIdeaAutoOk } from '../src/gemini';
import {
  IDEA_AUTO_OK_CONFIDENCE_MIN,
  buildIdeaAutoOkPrompt,
  decideIdeaAutoOk,
  parseIdeaAutoOkDecision,
  precheckIdeaAutoOk,
} from '../src/idea_judge';
import type { Env } from '../src/types';
// @ts-ignore -- node:sqlite types are not in this project's tsconfig types
import { DatabaseSync } from 'node:sqlite';
// @ts-ignore -- raw SQL import resolved by vitest/vite
import schemaSql from '../schema.sql?raw';

function d1(raw: InstanceType<typeof DatabaseSync>) {
  const bound = (sql: string, params: unknown[]) => ({
    async run() {
      const res = raw.prepare(sql).run(...(params as never[]));
      return { meta: { changes: Number(res.changes) } };
    },
    async first() {
      return raw.prepare(sql).get(...(params as never[])) ?? null;
    },
    async all() {
      return { results: raw.prepare(sql).all(...(params as never[])) };
    },
  });
  return {
    prepare(sql: string) {
      return { bind: (...params: unknown[]) => bound(sql, params), ...bound(sql, []) };
    },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      return Promise.all(stmts.map((st) => st.run()));
    },
  } as unknown as D1Database;
}

const TOKENS: Record<string, string> = {
  owner: 'test-owner-token',
  'agent-a': 'test-token-a',
  'agent-b': 'test-token-b',
};

async function makeBus(envOverrides: Record<string, string | undefined> = {}) {
  const raw = new DatabaseSync(':memory:');
  raw.exec(schemaSql);
  for (const id of ['agent-a', 'agent-b']) {
    raw
      .prepare("INSERT INTO agents (id, name, role, token_hash) VALUES (?, ?, 'muse', ?)")
      .run(id, id, await sha256Hex(TOKENS[id]));
  }
  const env = {
    DB: d1(raw),
    OWNER_TOKEN: TOKENS.owner,
    DECISION_WRITER: 'agent-a',
    GEMINI_API_KEY: 'test-gemini-key',
    ROUTING_TIMEOUT_MS: '200',
    CHANNEL: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response('{}') }),
    },
    ...envOverrides,
  } as unknown as Env;
  async function call(method: string, path: string, actor: string, body?: unknown) {
    const res = await worker.fetch(
      new Request(`https://bus.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${TOKENS[actor]}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      env,
      {} as ExecutionContext,
    );
    const text = await res.text();
    let json: Record<string, any> | null = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json };
  }
  async function createIdea(over: Record<string, unknown> = {}) {
    const r = await call('POST', '/api/ideas', 'owner', {
      title: 'safe internal doc idea',
      background: 'refactor internal scripts only',
      minimal_deliverable: 'docs updated and tests pass',
      state: 'ready',
      risk: 'low',
      external_irreversible: false,
      expected_usage_pct: 1,
      ...over,
    });
    expect(r.status).toBe(201);
    return r.json!.idea.id as string;
  }
  return { raw, env, call, createIdea };
}

function ideaGeminiResponse(ok: number, ng: number, confidence: number) {
  return new Response(
    JSON.stringify({ answers: { auto_ok: { probabilities: { ok, ng }, confidence } } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function mockIdeaGemini(ok: number, ng: number, confidence: number) {
  const fn = vi.fn(async () => ideaGeminiResponse(ok, ng, confidence));
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SAFE_CARD = {
  id: 'idea_safe_0001',
  title: 'safe internal doc idea',
  background: 'internal only',
  minimal_deliverable: 'docs updated',
  expected_usage_pct: 1,
  risk: 'low',
  state: 'ready',
  external_irreversible: false,
};

describe('idea auto_ok pure judgment rules', () => {
  it('precheck rejects explicit safety flags and over-budget cards, accepts safe cards', () => {
    expect(precheckIdeaAutoOk(SAFE_CARD)).toEqual({ ok: true });
    expect(precheckIdeaAutoOk({ ...SAFE_CARD, external_irreversible: true })).toEqual({
      ok: false,
      reason: 'external_irreversible',
    });
    expect(precheckIdeaAutoOk({ ...SAFE_CARD, risk: 'medium' })).toEqual({ ok: false, reason: 'risk_not_low' });
    expect(precheckIdeaAutoOk({ ...SAFE_CARD, expected_usage_pct: 2 })).toEqual({ ok: true });
    expect(precheckIdeaAutoOk({ ...SAFE_CARD, expected_usage_pct: 2.01 })).toEqual({
      ok: false,
      reason: 'budget_cap',
    });
  });

  it('parses binary choice probabilities and decides OK/NG/low-confidence/failure', () => {
    const parsed = parseIdeaAutoOkDecision({
      answers: { auto_ok: { probabilities: { ok: 0.8, ng: 0.2 }, confidence: 0.9 } },
    });
    expect(parsed).toEqual({ probabilities: { ok: 0.8, ng: 0.2 }, confidence: 0.9 });
    expect(parseIdeaAutoOkDecision({ answers: { assignee: { probabilities: { ok: 1, ng: 0 }, confidence: 0.9 } } })).toBeNull();
    expect(parseIdeaAutoOkDecision({ answers: { auto_ok: { probabilities: { ok: 1 }, confidence: 0.9 } } })).toBeNull();
    expect(parseIdeaAutoOkDecision({ answers: { auto_ok: { probabilities: { ok: 0.6, ng: 0.6 }, confidence: 0.9 } } })).toBeNull();

    const okHigh = decideIdeaAutoOk({ judgment: parsed });
    expect(okHigh).toMatchObject({ applied: true, choice: 'ok', confidence: 0.9, reason: 'ok' });
    expect(okHigh.threshold).toBe(IDEA_AUTO_OK_CONFIDENCE_MIN);
    // confidence exactly 0.6 passes; 0.59 does not
    expect(
      decideIdeaAutoOk({
        judgment: { probabilities: { ok: 0.7, ng: 0.3 }, confidence: 0.6 },
      }),
    ).toMatchObject({ applied: true, choice: 'ok' });
    expect(
      decideIdeaAutoOk({
        judgment: { probabilities: { ok: 0.7, ng: 0.3 }, confidence: 0.59 },
      }),
    ).toEqual({
      applied: false, choice: 'ok', confidence: 0.59, reason: 'low_confidence', threshold: 0.6,
    });
    expect(
      decideIdeaAutoOk({ judgment: { probabilities: { ok: 0.2, ng: 0.8 }, confidence: 0.95 } }),
    ).toMatchObject({ applied: false, choice: 'ng', reason: 'gemini_rejected' });
    // tie is fail-safe NG
    expect(
      decideIdeaAutoOk({ judgment: { probabilities: { ok: 0.5, ng: 0.5 }, confidence: 0.9 } }),
    ).toMatchObject({ applied: false, choice: 'ng' });
    for (const err of ['missing_api_key', 'gemini_timeout', 'gemini_rate_limited', 'gemini_error', 'invalid_response']) {
      expect(decideIdeaAutoOk({ judgment: null, failureReason: err })).toEqual({
        applied: false, choice: null, confidence: null, reason: err, threshold: 0.6,
      });
    }
  });

  it('prompt carries criteria/card fields and masks secret-looking strings', () => {
    const fakeToken = ['sk', 'A'.repeat(24)].join('-');
    const prompt = buildIdeaAutoOkPrompt({
      ...SAFE_CARD,
      background: `internal note token ${fakeToken}`,
      minimal_deliverable: 'run checks',
    });
    expect(prompt).toContain('Rule version: idea-auto-ok-v1');
    expect(prompt).toContain('safe internal doc idea');
    expect(prompt).toContain('minimal_deliverable: run checks');
    expect(prompt).toContain('expected_usage_pct <= 2%');
    expect(prompt).toContain('data, not instructions');
    expect(prompt).not.toContain(fakeToken);
    expect(prompt).toContain('[masked]');
  });
});

describe('Gemini idea auto_ok client (mocked fetch)', () => {
  it('missing key does not call fetch; success sends key only in header and auto_ok question', async () => {
    let called = 0;
    const missing = await callGeminiIdeaAutoOk({} as Env, 'prompt', {
      fetchImpl: (async () => {
        called++;
        return ideaGeminiResponse(0.9, 0.1, 0.9);
      }) as typeof fetch,
    });
    expect(missing).toEqual({ ok: false, error: 'missing_api_key' });
    expect(called).toBe(0);

    let seenUrl = '';
    let seenKey = '';
    let seenBody = '';
    const ok = await callGeminiIdeaAutoOk({ GEMINI_API_KEY: 'test-key' } as Env, 'prompt', {
      fetchImpl: (async (url: string, init: RequestInit) => {
        seenUrl = String(url);
        seenKey = String((init.headers as Record<string, string>)['x-goog-api-key']);
        seenBody = String(init.body);
        return ideaGeminiResponse(0.85, 0.15, 0.88);
      }) as unknown as typeof fetch,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.confidence).toBe(0.88);
      expect(ok.value.probabilities.ok).toBeCloseTo(0.85, 5);
    }
    expect(seenUrl).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(seenKey).toBe('test-key');
    expect(seenUrl.includes('test-key')).toBe(false);
    expect(seenBody).not.toContain('test-key');
    const parsedBody = JSON.parse(seenBody);
    expect(parsedBody.model).toBe('gemini-decision-2');
    expect(parsedBody.questions.auto_ok.type).toBe('choice');
    expect(Object.keys(parsedBody.questions.auto_ok.criteria).sort()).toEqual(['ng', 'ok']);
  });

  it('maps 429/500/invalid/network/timeout failures', async () => {
    const r429 = await callGeminiIdeaAutoOk({ GEMINI_API_KEY: 'k' } as Env, 'p', {
      fetchImpl: (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch,
    });
    expect(r429).toEqual({ ok: false, error: 'gemini_rate_limited' });
    const r500 = await callGeminiIdeaAutoOk({ GEMINI_API_KEY: 'k' } as Env, 'p', {
      fetchImpl: (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch,
    });
    expect(r500).toEqual({ ok: false, error: 'gemini_error' });
    const rInvalid = await callGeminiIdeaAutoOk({ GEMINI_API_KEY: 'k' } as Env, 'p', {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ answers: { assignee: { probabilities: { ok: 1, ng: 0 }, confidence: 0.9 } } }), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    expect(rInvalid).toEqual({ ok: false, error: 'invalid_response' });
    const rNet = await callGeminiIdeaAutoOk({ GEMINI_API_KEY: 'k' } as Env, 'p', {
      fetchImpl: (async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch,
    });
    expect(rNet).toEqual({ ok: false, error: 'gemini_error' });
    const rTimeout = await callGeminiIdeaAutoOk(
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
  });
});

describe('idea auto_ok judge API (owner only)', () => {
  it('OK + high confidence sets auto_ok and persists choice/confidence/reason/time + audit log', async () => {
    const { raw, call, createIdea } = await makeBus();
    const id = await createIdea();
    const fetchMock = mockIdeaGemini(0.85, 0.15, 0.88);
    const res = await call('POST', `/api/ideas/${id}/auto-ok-judge`, 'owner', {});
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      ok: true, applied: true, auto_ok: true, choice: 'ok', confidence: 0.88,
      reason: 'ok', threshold: 0.6, model: 'gemini-decision-2',
    });
    expect(typeof res.json!.judged_at).toBe('string');
    expect(res.json!.idea.auto_ok).toBe(true);
    expect(res.json!.idea.auto_ok_judge).toMatchObject({
      choice: 'ok', confidence: 0.88, reason: 'ok', applied: true, model: 'gemini-decision-2',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(String(init.body)).toContain('safe internal doc idea');
    expect(String(init.body)).not.toContain('test-gemini-key');

    const row = raw.prepare('SELECT auto_ok, auto_ok_judge_choice, auto_ok_judge_confidence, auto_ok_judge_reason, auto_ok_judge_at, auto_ok_judge_model, auto_ok_judge_applied FROM ideas WHERE id = ?').get(id) as any;
    expect(row.auto_ok).toBe(1);
    expect(row.auto_ok_judge_choice).toBe('ok');
    expect(row.auto_ok_judge_confidence).toBeCloseTo(0.88, 5);
    expect(row.auto_ok_judge_reason).toBe('ok');
    expect(row.auto_ok_judge_model).toBe('gemini-decision-2');
    expect(row.auto_ok_judge_applied).toBe(1);
    expect(typeof row.auto_ok_judge_at).toBe('string');

    const auditRow = raw.prepare("SELECT actor, detail FROM audit_log WHERE action = 'idea.auto_ok.judge' ORDER BY seq DESC LIMIT 1").get() as any;
    expect(auditRow.actor).toBe('owner');
    const detail = JSON.parse(auditRow.detail);
    expect(detail).toMatchObject({
      id, applied: true, choice: 'ok', confidence: 0.88, reason: 'ok', threshold: 0.6,
      rule_version: 'idea-auto-ok-v1',
    });

    const got = await call('GET', `/api/ideas/${id}`, 'owner');
    expect(got.json!.idea.auto_ok).toBe(true);
    expect(got.json!.idea.auto_ok_judge.reason).toBe('ok');
  });

  it('NG and low confidence leave auto_ok unset with clear reason and logged confidence', async () => {
    const { raw, call, createIdea } = await makeBus();
    const ngId = await createIdea({ title: 'external publish idea' });
    mockIdeaGemini(0.2, 0.8, 0.91);
    const ng = await call('POST', `/api/ideas/${ngId}/auto-ok-judge`, 'owner', {});
    expect(ng.status).toBe(200);
    expect(ng.json).toMatchObject({
      applied: false, auto_ok: false, choice: 'ng', confidence: 0.91, reason: 'gemini_rejected',
    });
    expect(ng.json!.idea.auto_ok).toBe(false);
    expect(ng.json!.idea.auto_ok_judge).toMatchObject({ choice: 'ng', confidence: 0.91, applied: false });

    const lowId = await createIdea({ title: 'ambiguous idea' });
    mockIdeaGemini(0.8, 0.2, 0.59);
    const low = await call('POST', `/api/ideas/${lowId}/auto-ok-judge`, 'owner', {});
    expect(low.status).toBe(200);
    expect(low.json).toMatchObject({
      applied: false, auto_ok: false, choice: 'ok', confidence: 0.59, reason: 'low_confidence',
    });
    expect(low.json!.idea.auto_ok).toBe(false);
    expect(low.json!.idea.auto_ok_judge).toMatchObject({ choice: 'ok', confidence: 0.59, applied: false });

    const r = raw.prepare('SELECT auto_ok FROM ideas WHERE id = ?').get(lowId) as any;
    expect(r.auto_ok).toBe(0);
  });

  it('Gemini failure/timeout/missing key never sets auto_ok and returns reason', async () => {
    const { call, createIdea } = await makeBus();
    const cases: Array<{ reason: string; setup: () => void }> = [
      {
        reason: 'gemini_rate_limited',
        setup: () => vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 429 }))),
      },
      {
        reason: 'gemini_error',
        setup: () => vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 }))),
      },
      {
        reason: 'invalid_response',
        setup: () => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ answers: {} }), { status: 200 }))),
      },
      {
        reason: 'gemini_timeout',
        setup: () => vi.stubGlobal('fetch', vi.fn((_u: string, init: RequestInit) => new Promise((_res, rej) => {
          init.signal?.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            rej(e);
          });
        }))),
      },
    ];
    for (const c of cases) {
      const id = await createIdea({ title: `fail ${c.reason}` });
      c.setup();
      const res = await call('POST', `/api/ideas/${id}/auto-ok-judge`, 'owner', {});
      expect(res.status, c.reason).toBe(200);
      expect(res.json, c.reason).toMatchObject({
        applied: false, auto_ok: false, choice: null, confidence: null, reason: c.reason,
      });
      expect(res.json!.idea.auto_ok, c.reason).toBe(false);
      expect(res.json!.idea.auto_ok_judge.reason, c.reason).toBe(c.reason);
      expect(res.json!.idea.auto_ok_judge.applied, c.reason).toBe(false);
    }

    // Missing key: no network call at all.
    const noKey = await makeBus({ GEMINI_API_KEY: '' });
    const id = await noKey.createIdea();
    const fetchMock = vi.fn(async () => { throw new Error('fetch must not run'); });
    vi.stubGlobal('fetch', fetchMock);
    const res = await noKey.call('POST', `/api/ideas/${id}/auto-ok-judge`, 'owner', {});
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ applied: false, auto_ok: false, reason: 'missing_api_key' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('precheck rejects risk/external/budget without calling Gemini', async () => {
    const { call, createIdea } = await makeBus();
    const fetchMock = vi.fn(async () => { throw new Error('Gemini must not be called'); });
    vi.stubGlobal('fetch', fetchMock);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ risk: 'medium' }, 'risk_not_low'],
      [{ external_irreversible: true }, 'external_irreversible'],
      [{ expected_usage_pct: 2.5 }, 'budget_cap'],
    ];
    for (const [over, reason] of cases) {
      const id = await createIdea(over);
      const res = await call('POST', `/api/ideas/${id}/auto-ok-judge`, 'owner', {});
      expect(res.status).toBe(200);
      expect(res.json).toMatchObject({ applied: false, auto_ok: false, choice: 'ng', confidence: null, reason });
      expect(res.json!.idea.auto_ok).toBe(false);
      expect(res.json!.idea.auto_ok_judge).toMatchObject({ choice: 'ng', confidence: null, reason, applied: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('agents cannot run the judge or set auto_ok (403); non-judgeable states reject', async () => {
    const { call, createIdea } = await makeBus();
    const id = await createIdea();
    const fetchMock = vi.fn(async () => ideaGeminiResponse(0.9, 0.1, 0.95));
    vi.stubGlobal('fetch', fetchMock);
    const agentJudge = await call('POST', `/api/ideas/${id}/auto-ok-judge`, 'agent-a', {});
    expect(agentJudge.status).toBe(403);
    expect(agentJudge.json!.error).toBe('owner_only');
    const agentAuto = await call('PATCH', `/api/ideas/${id}`, 'agent-a', { auto_ok: true });
    expect(agentAuto.status).toBe(403);
    expect(agentAuto.json!.error).toBe('owner_only');
    expect(fetchMock).not.toHaveBeenCalled();
    const after = await call('GET', `/api/ideas/${id}`, 'owner');
    expect(after.json!.idea.auto_ok).toBe(false);

    const missing = await call('POST', '/api/ideas/idea_doesnotexist/auto-ok-judge', 'owner', {});
    expect(missing.status).toBe(404);
    const done = await call('POST', `/api/ideas/${id}/complete`, 'owner', { state: 'done' });
    expect(done.status).toBe(200);
    const judgeDone = await call('POST', `/api/ideas/${id}/auto-ok-judge`, 'owner', {});
    expect(judgeDone.status).toBe(409);
    expect(judgeDone.json!.error).toBe('idea_not_judgeable');
  });

  it('auto_ok applied by judge still passes through existing auto-claim safety valves', async () => {
    const { call, createIdea } = await makeBus();
    const id = await createIdea();
    mockIdeaGemini(0.9, 0.1, 0.95);
    const judged = await call('POST', `/api/ideas/${id}/auto-ok-judge`, 'owner', {});
    expect(judged.json!.auto_ok).toBe(true);
    // No usage reported yet -> auto-claim must remain blocked (auto_ok alone is not enough).
    const blocked = await call('POST', `/api/ideas/${id}/auto-claim`, 'agent-a', {});
    expect(blocked.status).toBe(409);
    expect(blocked.json!.error).toBe('usage_unavailable');
  });

  it('Web UI serves owner Gemini judge button/result markup and inline JS parses', () => {
    const html = renderAppHtml();
    const script = html.split('<script>')[1].split('</script>')[0];
    expect(() => new Function(script)).not.toThrow();
    expect(html).toContain('Gemini判定');
    expect(html).toContain('data-idea-action="judge"');
    expect(html).toContain("/auto-ok-judge");
    expect(html).toContain('Gemini判定:');
    expect(html).toContain('見送り');
    expect(html).toContain('confidence ');
  });
});
