import { describe, it, expect } from 'vitest';
import {
  validateAskAnswerInput,
  validateAskOptions,
  validateDispatchTerminationInput,
  validateMessageInput,
  validateWorkerDone,
} from '../src/validate';
import {
  CHANNEL_STATE_META,
  STALE_WORKING_MS,
  computeChannelState,
  computeChannelStates,
  evaluateStaleWorking,
  messageLink,
  type NeedsItem,
} from '../src/controlTower';

const KEY = 'idem-key-0001';

function base(over: Record<string, unknown>): Record<string, unknown> {
  return { channel_id: 'general', type: 'ask', body: 'which one?', idempotency_key: KEY, ...over };
}

describe('ask validation', () => {
  it('requires 2..4 non-empty options and forces assignee owner', () => {
    expect(validateAskOptions(['a']).ok).toBe(false);
    expect(validateAskOptions(['a', 'b', 'c', 'd', 'e']).ok).toBe(false);
    const dup = validateAskOptions(['a', 'a']);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.errors).toContain('ask_options_duplicate');
    const okOpts = validateAskOptions(['A', 'B']);
    expect(okOpts.ok).toBe(true);

    const missing = validateMessageInput(base({ body: 'q' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.errors).toContain('ask_options_required');

    // Agent ask: assignee is an agent, options optional (immediate wake).
    const agentAsk = validateMessageInput(base({ body: 'guide依頼 mode=guide', assignee_id: 'muse-mac' }));
    expect(agentAsk.ok).toBe(true);
    if (agentAsk.ok) {
      expect(agentAsk.value.assignee_id).toBe('muse-mac');
      expect(agentAsk.value.meta.options).toBeUndefined();
    }
    const agentAskBadOpts = validateMessageInput(
      base({ assignee_id: 'muse-mac', meta: { options: ['only'] } }),
    );
    expect(agentAskBadOpts.ok).toBe(false);

    const ok = validateMessageInput(
      base({
        body: 'pick one',
        meta: { options: ['A', 'B'], deadline: '2026-12-31T00:00:00Z' },
      }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.assignee_id).toBe('owner');
      expect(ok.value.priority).toBe(1);
      expect(ok.value.meta.options).toEqual(['A', 'B']);
      expect(ok.value.meta.deadline).toBe('2026-12-31T00:00:00.000Z');
    }

    const badDeadline = validateMessageInput(base({ meta: { options: ['A', 'B'], deadline: 'tomorrow-ish' } }));
    expect(badDeadline.ok).toBe(false);
    if (!badDeadline.ok) expect(badDeadline.errors).toContain('invalid_ask_deadline');
  });

  it('answer must be one of the options (by index or label)', () => {
    const opts = ['A', 'B'];
    const byIndex = validateAskAnswerInput({ option_index: 1 }, opts);
    expect(byIndex.ok).toBe(true);
    if (byIndex.ok) expect(byIndex.value.answer).toBe('B');
    const byLabel = validateAskAnswerInput({ option: 'A' }, opts);
    expect(byLabel.ok).toBe(true);
    if (byLabel.ok) expect(byLabel.value.option_index).toBe(0);
    expect(validateAskAnswerInput({ option: 'C' }, opts).ok).toBe(false);
    expect(validateAskAnswerInput({}, opts).ok).toBe(false);
  });

  it('reserved server fields cannot be injected', () => {
    const res = validateMessageInput(
      base({ meta: { options: ['A', 'B'], ask_status: 'answered' } }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors).toContain('meta_key_reserved:ask_status');
  });
});

describe('worker_done validation', () => {
  const valid = {
    outcome: 'succeeded',
    summary: 'did the thing',
    files_modified: ['src/a.ts'],
    test_results: 'vitest 10 passed',
    remaining: 'none',
  };

  it('accepts valid evidence with files or commit/PR', () => {
    const ok = validateWorkerDone(valid);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.outcome).toBe('succeeded');
      expect(ok.value.files_modified).toEqual(['src/a.ts']);
    }
    const commit = validateWorkerDone({
      outcome: 'failed',
      summary: 'partial',
      commit: 'abc123',
      test_results: { command: 'npm test', exit_code: 1 },
      remaining: ['fix test'],
    });
    expect(commit.ok).toBe(true);
    if (commit.ok) {
      expect(commit.value.commit).toBe('abc123');
    }
    const pr = validateWorkerDone({
      outcome: 'blocked',
      summary: 'blocked',
      pr_url: 'https://example/pr/1',
      test_results: 'not run',
      remaining: '',
    });
    expect(pr.ok).toBe(true);
  });

  it('rejects every missing field', () => {
    const missingAll = validateWorkerDone(undefined);
    expect(missingAll.ok).toBe(false);
    if (!missingAll.ok) expect(missingAll.errors).toContain('worker_done_required');

    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['outcome', { ...valid, outcome: 'ok' }, 'worker_done_outcome_invalid'],
      ['summary', { ...valid, summary: '   ' }, 'worker_done_summary_required'],
      ['files/commit/pr', { ...valid, files_modified: [] }, 'worker_done_files_or_commit_required'],
      ['tests', { ...valid, test_results: '' }, 'worker_done_test_results_required'],
      ['remaining', { outcome: 'succeeded', summary: 'x', files_modified: ['a'], test_results: 'ok' }, 'worker_done_remaining_required'],
    ];
    for (const [name, input, err] of cases) {
      const r = validateWorkerDone(input);
      expect(r.ok, name).toBe(false);
      if (!r.ok) expect(r.errors, name).toContain(err);
    }
  });

  it('termination accepts only ended/destroyed (settled requires worker_done)', () => {
    expect(validateDispatchTerminationInput({ termination: 'ended' }).ok).toBe(true);
    expect(validateDispatchTerminationInput({ termination: 'destroyed' }).ok).toBe(true);
    const settled = validateDispatchTerminationInput({ termination: 'settled' });
    expect(settled.ok).toBe(false);
    if (!settled.ok) expect(settled.errors).toContain('settled_requires_worker_done');
  });
});

describe('stale working (30 min)', () => {
  const NOW = Date.parse('2026-12-26T12:00:00.000Z');
  it('uses 30 minutes threshold', () => {
    expect(STALE_WORKING_MS).toBe(30 * 60 * 1000);
    const at = new Date(NOW - 30 * 60 * 1000).toISOString();
    const justUnder = new Date(NOW - 30 * 60 * 1000 + 1000).toISOString();
    expect(evaluateStaleWorking([at], NOW).stale).toBe(false);
    expect(evaluateStaleWorking([justUnder], NOW).stale).toBe(false);
    const over = new Date(NOW - 31 * 60 * 1000).toISOString();
    const res = evaluateStaleWorking([over], NOW);
    expect(res.stale).toBe(true);
    expect(res.elapsed_ms).toBe(31 * 60 * 1000);
    expect(res.deadline).toBe(new Date(Date.parse(over) + STALE_WORKING_MS).toISOString());
  });

  it('uses the latest timestamp among activity records', () => {
    const old = new Date(NOW - 60 * 60 * 1000).toISOString();
    const fresh = new Date(NOW - 5 * 60 * 1000).toISOString();
    expect(evaluateStaleWorking([old, fresh], NOW).stale).toBe(false);
  });
});

describe('channel state calculation', () => {
  function need(over: Partial<NeedsItem>): NeedsItem {
    return {
      item_key: 'approval:msg_1',
      kind: 'approval_request',
      waiting_on: 'owner',
      title: 't',
      decision: 'd',
      detail: '',
      options: [],
      deadline: null,
      expired: false,
      link: '#ch=general&msg=msg_1',
      channel_id: 'general',
      message_id: 'msg_1',
      thread_id: null,
      root_id: 'msg_1',
      seq: 1,
      sender_id: 'muse-mac',
      assignee_id: 'owner',
      responsible_agent_id: 'muse-mac',
      created_at: '2026-12-26T00:00:00.000Z',
      age_ms: 0,
      deadline_ms: null,
      read: false,
      ...over,
    };
  }

  it('needs_decision beats unread (unread=0 still orange with badge)', () => {
    const r = computeChannelState({
      needs: [need({}), need({ item_key: 'ask:msg_2', message_id: 'msg_2' })],
      waiting: [],
      in_progress_count: 0,
      unread: 0,
      recently_done: true,
    });
    expect(r.state).toBe('needs_decision');
    expect(r.meta).toBe(CHANNEL_STATE_META.needs_decision);
    expect(r.meta.color).toBe('orange');
    expect(r.meta.label).toBe('要判断');
    expect(r.badge).toBe(2);
    expect(r.waiting_on).toContain('owner');
  });

  it('in_progress / unread dot / done / quiet priority order', () => {
    const inProg = computeChannelState({
      needs: [],
      waiting: [],
      in_progress_count: 1,
      unread: 3,
      recently_done: false,
    });
    expect(inProg.state).toBe('in_progress');
    expect(inProg.meta.label).toBe('進行中');

    const unread = computeChannelState({
      needs: [],
      waiting: [],
      in_progress_count: 0,
      unread: 2,
      recently_done: false,
    });
    expect(unread.state).toBe('unread');
    expect(unread.meta.dot).toBe(true);

    const done = computeChannelState({
      needs: [],
      waiting: [],
      in_progress_count: 0,
      unread: 0,
      recently_done: true,
    });
    expect(done.state).toBe('done');

    const quiet = computeChannelState({
      needs: [],
      waiting: [],
      in_progress_count: 0,
      unread: 0,
      recently_done: false,
    });
    expect(quiet.state).toBe('quiet');
  });

  it('channel states are derived from the same Needs-you items and include labels', () => {
    const states = computeChannelStates({
      channels: [
        { id: 'general', name: 'general' },
        { id: 'quiet', name: 'quiet' },
      ],
      needs: [need({ channel_id: 'general' })],
      waiting: [],
      inProgressByChannel: {},
      unreadByChannel: { general: 0, quiet: 1 },
      recentlyDoneByChannel: {},
    });
    const general = states.find((s) => s.channel_id === 'general')!;
    const quiet = states.find((s) => s.channel_id === 'quiet')!;
    expect(general.state).toBe('needs_decision');
    expect(general.label).toBe('要判断');
    expect(general.label.length).toBeGreaterThan(0);
    expect(general.badge).toBe(1);
    expect(quiet.state).toBe('unread');
    expect(quiet.label).toBe('未読');
    expect(quiet.dot).toBe(true);
  });

  it('messageLink encodes channel/message/root', () => {
    expect(messageLink('general', 'msg_1', 'root_1')).toBe('#ch=general&msg=msg_1&root=root_1');
  });
});
