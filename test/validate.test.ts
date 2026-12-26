import { describe, it, expect } from 'vitest';
import {
  buildFtsQuery,
  validateAckInput,
  validateMessageInput,
  validateTaskStatusInput,
} from '../src/validate';

const KEY = 'idem-key-0001';

function base(over: Record<string, unknown>): Record<string, unknown> {
  return { channel_id: 'general', type: 'discuss', body: 'hello', idempotency_key: KEY, ...over };
}

function errorsOf(raw: unknown): string[] {
  const res = validateMessageInput(raw);
  return res.ok ? [] : res.errors;
}

describe('validateMessageInput', () => {
  it('accepts a plain discuss message', () => {
    const res = validateMessageInput(base({}));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.type).toBe('discuss');
      expect(res.value.priority).toBe(0);
      expect(res.value.meta).toEqual({});
    }
  });

  it('rejects bad envelope fields', () => {
    expect(errorsOf(null)).toContain('body_must_be_object');
    expect(errorsOf(base({ channel_id: 'Bad Channel' }))).toContain('invalid_channel_id');
    expect(errorsOf(base({ type: 'email' }))).toContain('invalid_type');
    expect(errorsOf(base({ idempotency_key: 'short' }))).toContain('invalid_idempotency_key');
    expect(errorsOf(base({ priority: 3 }))).toContain('invalid_priority');
    expect(errorsOf(base({ priority: 1.5 }))).toContain('invalid_priority');
    expect(errorsOf(base({ body: '' }))).toContain('body_too_short');
  });

  it('notify: needs pointer and assignee, defaults priority 1, pointer goes into meta', () => {
    expect(errorsOf(base({ type: 'notify', body: 'call', assignee_id: 'muse-mac' }))).toContain('notify_needs_pointer');
    expect(errorsOf(base({ type: 'notify', body: 'call', pointer: 'message:abc' }))).toContain('assignee_required');
    const ok = validateMessageInput(base({ type: 'notify', body: 'call', assignee_id: 'muse-mac', pointer: 'message:abc' }));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.priority).toBe(1);
      expect(ok.value.meta.pointer).toBe('message:abc');
    }
  });

  it('notify: pointer must be a single token and body is capped at 200', () => {
    expect(errorsOf(base({ type: 'notify', assignee_id: 'muse-mac', pointer: 'has space' }))).toContain('invalid_pointer');
    expect(errorsOf(base({ type: 'notify', body: 'x'.repeat(201), assignee_id: 'muse-mac', pointer: 'p:1' }))).toContain('body_too_long');
  });

  it('task: assignee + task_status required, chat meta keys rejected', () => {
    expect(errorsOf(base({ type: 'task', body: 'do it' }))).toEqual(
      expect.arrayContaining(['assignee_required', 'task_status_required']),
    );
    expect(errorsOf(base({ type: 'task', body: 'do it', assignee_id: 'muse-mac', task_status: 'later' }))).toContain(
      'task_status_required',
    );
    expect(
      errorsOf(base({ type: 'task', body: 'x'.repeat(281), assignee_id: 'muse-mac', task_status: 'todo' })),
    ).toContain('body_too_long');
    const chatty = errorsOf(
      base({ type: 'task', body: 'hi', assignee_id: 'muse-mac', task_status: 'todo', meta: { chat: 'how are you' } }),
    );
    expect(chatty).toContain('meta_key_not_allowed:chat');
    const ok = validateMessageInput(
      base({
        type: 'task',
        body: 'short',
        assignee_id: 'muse-mac',
        task_status: 'todo',
        pointer: 'https://example.com/x',
        meta: { estimate: 30 },
      }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.meta.pointer).toBe('https://example.com/x');
  });

  it('task_status on non-task is rejected', () => {
    expect(errorsOf(base({ task_status: 'todo' }))).toContain('task_status_only_for_task');
  });

  it('approval_request: forced assignee owner, body required, meta allowlist', () => {
    expect(errorsOf(base({ type: 'approval_request', body: '' }))).toContain('body_too_short');
    expect(errorsOf(base({ type: 'approval_request', body: 'ok?', assignee_id: 'muse-mac' }))).toContain(
      'approval_assignee_is_owner',
    );
    const ok = validateMessageInput(base({ type: 'approval_request', body: 'ship it?', meta: { deadline: '2026-12-31' } }));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.assignee_id).toBe('owner');
      expect(ok.value.priority).toBe(1);
    }
    expect(errorsOf(base({ type: 'approval_request', body: 'ok?', meta: { anything: 1 } }))).toContain(
      'meta_key_not_allowed:anything',
    );
  });

  it('decision: single line, <= 280 chars, no assignee, allowlist', () => {
    expect(errorsOf(base({ type: 'decision', body: 'line1\nline2' }))).toContain('decision_must_be_single_line');
    expect(errorsOf(base({ type: 'decision', body: 'x'.repeat(281) }))).toContain('body_too_long');
    expect(errorsOf(base({ type: 'decision', body: 'fine', assignee_id: 'muse-mac' }))).toContain(
      'decision_has_no_assignee',
    );
    expect(errorsOf(base({ type: 'decision', body: 'fine', meta: { random: 1 } }))).toContain(
      'meta_key_not_allowed:random',
    );
    const ok = validateMessageInput(base({ type: 'decision', body: ' ship it ', meta: { source_id: 'msg_12345678' } }));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.body).toBe(' ship it ');
  });

  it('artifact: ref or pointer required, ref shape validated, only for artifact type', () => {
    expect(errorsOf(base({ type: 'artifact', body: '' }))).toContain('artifact_needs_ref_or_pointer');
    expect(
      errorsOf(base({ type: 'artifact', artifact: { name: 'spec', version: 0, filename: 'a.md' } })),
    ).toContain('invalid_artifact_version');
    expect(
      errorsOf(base({ type: 'artifact', artifact: { name: '../x', version: 1, filename: 'a.md' } })),
    ).toContain('invalid_artifact_name');
    expect(errorsOf(base({ artifact: { name: 'spec', version: 1, filename: 'a.md' } }))).toContain(
      'artifact_only_for_artifact',
    );
    const okRef = validateMessageInput(base({ type: 'artifact', artifact: { name: 'spec', version: 1, filename: 'a.md' } }));
    expect(okRef.ok).toBe(true);
    const okPointer = validateMessageInput(base({ type: 'artifact', pointer: 'https://box.example/x' }));
    expect(okPointer.ok).toBe(true);
  });

  it('discuss attachments (P1): multiple refs + long body, empty body allowed', () => {
    const refs = [
      { name: 'upload-1', version: 1, filename: 'a.jpg' },
      { name: 'upload-2', version: 1, filename: 'b.pdf' },
    ];
    const ok = validateMessageInput(base({ body: 'x'.repeat(20000), attachments: refs }));
    expect(errorsOf(base({ body: 'x'.repeat(20001) }))).toContain('body_too_long');
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.attachments).toEqual(refs);
    // attachment-only send (file dropped with no text)
    expect(validateMessageInput(base({ body: '', attachments: refs })).ok).toBe(true);
    // plain discuss without attachments still needs a body (unchanged)
    expect(errorsOf(base({ body: '' }))).toContain('body_too_short');
    expect(errorsOf(base({ body: '', attachments: [] }))).toContain('body_too_short');
  });

  it('discuss attachments (P1): shape, duplicates, cap, discuss-only', () => {
    const ref = { name: 'upload-1', version: 1, filename: 'a.jpg' };
    expect(errorsOf(base({ attachments: 'nope' }))).toContain('invalid_attachments');
    expect(errorsOf(base({ attachments: [{ name: '../x', version: 1, filename: 'a.jpg' }] }))).toContain(
      'invalid_artifact_name',
    );
    expect(errorsOf(base({ attachments: [ref, ref] }))).toContain('duplicate_attachment');
    const many = Array.from({ length: 11 }, (_, i) => ({ name: `upload-${i}`, version: 1, filename: 'a.jpg' }));
    expect(errorsOf(base({ attachments: many }))).toContain('too_many_attachments');
    expect(errorsOf(base({ type: 'task', assignee_id: 'muse-mac', task_status: 'todo', attachments: [ref] }))).toContain(
      'attachments_only_for_discuss',
    );
    expect(
      errorsOf(base({ type: 'artifact', artifact: ref, attachments: [ref] })),
    ).toContain('attachments_only_for_discuss');
    // client may not forge the server-written snapshot via meta
    expect(errorsOf(base({ meta: { attachments: [ref] } }))).toContain('meta_key_reserved:attachments');
  });

  it('rejects reserved meta keys and oversized meta', () => {
    expect(errorsOf(base({ meta: { copied: { ref: 'x' } } }))).toContain('meta_key_reserved:copied');
    expect(errorsOf(base({ meta: { promoted_to: 'msg_x' } }))).toContain('meta_key_reserved:promoted_to');
    expect(errorsOf(base({ meta: { blob: 'x'.repeat(5000) } }))).toContain('meta_too_large');
  });

  it('thread_id and assignee_id patterns', () => {
    expect(errorsOf(base({ thread_id: 'bad id' }))).toContain('invalid_thread_id');
    expect(errorsOf(base({ assignee_id: 'Bad Id' }))).toContain('invalid_assignee_id');
    const ok = validateMessageInput(base({ thread_id: 'msg_abcdef0123', assignee_id: 'muse-oppo' }));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.thread_id).toBe('msg_abcdef0123');
      expect(ok.value.assignee_id).toBe('muse-oppo');
    }
  });
});

describe('validateAckInput', () => {
  it('requires one of the three states', () => {
    expect(validateAckInput({}).ok).toBe(false);
    const missing = validateAckInput({});
    if (!missing.ok) expect(missing.errors).toContain('ack_state_required');
    const bad = validateAckInput({ state: 'done' });
    if (!bad.ok) expect(bad.errors).toContain('invalid_ack_state');
  });

  it('cant requires a reason note', () => {
    const noNote = validateAckInput({ state: 'cant' });
    expect(noNote.ok).toBe(false);
    if (!noNote.ok) expect(noNote.errors).toContain('cant_requires_reason');
    const blank = validateAckInput({ state: 'cant', note: '   ' });
    expect(blank.ok).toBe(false);
    const ok = validateAckInput({ state: 'cant', note: 'disk full' });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.note).toBe('disk full');
  });

  it('working / no_reply work without note, note length capped', () => {
    const w = validateAckInput({ state: 'working' });
    expect(w.ok).toBe(true);
    if (w.ok) expect(w.value.note).toBe('');
    const nr = validateAckInput({ state: 'no_reply' });
    expect(nr.ok).toBe(true);
    const long = validateAckInput({ state: 'working', note: 'x'.repeat(1001) });
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.errors).toContain('note_too_long');
  });
});

describe('validateTaskStatusInput', () => {
  it('accepts only todo/doing/done', () => {
    expect(validateTaskStatusInput({ status: 'doing' }).ok).toBe(true);
    expect(validateTaskStatusInput({ status: 'later' }).ok).toBe(false);
    expect(validateTaskStatusInput({}).ok).toBe(false);
  });
});

describe('buildFtsQuery', () => {
  it('builds quoted prefix terms joined with AND', () => {
    expect(buildFtsQuery('hello world')).toBe('"hello"* AND "world"*');
    expect(buildFtsQuery('  ')).toBeNull();
    expect(buildFtsQuery('() *')).toBeNull();
  });

  it('strips punctuation so FTS syntax cannot be injected', () => {
    expect(buildFtsQuery('"a" OR "b"')).toBe('"a"* AND "OR"* AND "b"*');
    expect(buildFtsQuery('foo" OR bar: NEAR(baz)')).toBe('"foo"* AND "OR"* AND "bar"* AND "NEARbaz"*');
    expect(buildFtsQuery('メッセージ 検索')).toBe('"メッセージ"* AND "検索"*');
  });

  it('caps at 10 terms', () => {
    const q = buildFtsQuery(Array.from({ length: 20 }, (_, i) => `t${i}`).join(' '));
    expect(q).not.toBeNull();
    if (q) expect(q.split(' AND ').length).toBe(10);
  });
});
