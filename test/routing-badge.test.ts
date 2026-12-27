import { describe, expect, it } from 'vitest';
import { serializeMessage } from '../src/db';
import { renderAppHtml } from '../src/web';
import type { MessageRow } from '../src/types';

const html = renderAppHtml();

function baseRow(over: Partial<MessageRow> = {}): MessageRow {
  return {
    id: 'msg-1',
    seq: 1,
    channel_seq: 1,
    channel_id: 'general',
    sender_id: 'owner',
    type: 'discuss',
    priority: 0,
    thread_id: null,
    body: 'hi',
    assignee_id: null,
    task_status: null,
    approval_status: null,
    approval_decided_by: null,
    approval_decided_at: null,
    approval_note: null,
    idempotency_key: 'k1',
    meta: '{}',
    created_at: '2026-12-27T00:00:00.000Z',
    deleted_at: null,
    ...over,
  } as MessageRow;
}

describe('routing badge (who was routed)', () => {
  it('inline JS parses and contains routing badge rendering', () => {
    const js = html.split('<script>')[1].split('</script>')[0];
    expect(() => new Function(js)).not.toThrow();
    expect(html).toContain('function routingBadge(m)');
    expect(html).toContain('routingBadge(m)');
    expect(html).toContain('全員起床');
    expect(html).toContain('誰も起こさない');
    expect(html).toContain('.badge.routing-single');
    expect(html).toContain('.badge.routing-broadcast');
    expect(html).toContain('.badge.routing-none');
    expect(html).toContain('fallback_reason');
    expect(html).toContain('宛先=送信者');
  });

  it('serializeMessage exposes routing for single/broadcast/none', () => {
    const single = serializeMessage(
      baseRow({ routing_mode: 'single', routing_target: 'muse-oppo', routing_escalate_at: '2026-12-27T00:05:00.000Z' }),
    );
    expect(single.routing).toEqual({
      mode: 'single',
      target: 'muse-oppo',
      escalate_at: '2026-12-27T00:05:00.000Z',
      fallback_reason: null,
    });
    const broadcast = serializeMessage(
      baseRow({ routing_mode: 'broadcast', routing_fallback_reason: 'low_confidence' }),
    );
    expect(broadcast.routing?.mode).toBe('broadcast');
    expect(broadcast.routing?.fallback_reason).toBe('low_confidence');
    const none = serializeMessage(baseRow({ routing_mode: 'none' }));
    expect(none.routing?.mode).toBe('none');
    const unrouted = serializeMessage(baseRow());
    expect(unrouted.routing).toBeNull();
  });
});
