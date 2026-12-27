import { describe, expect, it } from 'vitest';
import { renderAppHtml } from '../src/web';

const html = renderAppHtml();
const script = html.split('<script>')[1].split('</script>')[0];

function esc(s: unknown) {
  return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}

describe('Needs you UI lifecycle markers (thread badge / filter / highlight / counts)', () => {
  it('inline JS parses', () => {
    expect(() => new Function(script)).not.toThrow();
  });

  it('serves thread Needs-you badges (text label + color), filter button, and jump-to-highlight controls', () => {
    expect(html).toContain('id="needsOnlyBtn"');
    expect(html).toContain('要判断のみ');
    expect(html).toContain('要判断のみ ON');
    expect(html).toContain('.badge.needs-mark');
    expect(html).toContain('要判断: ');
    expect(html).toContain('function needsBadgeHtml(m)');
    expect(html).toContain('function needsForMessage(id)');
    expect(html).toContain('function renderNeedsOnlyButton()');
    expect(html).toContain('function rebuildNeedsMap(needs)');
    expect(html).toContain('state.needsByMessage');
    expect(html).toContain('state.needsOnly');
    expect(html).toContain('data-msg="\' + esc(item.message_id || \'\')');
    expect(html).toContain('function highlightMessage(msgId)');
    expect(html).toContain('needs-highlight');
    expect(html).toContain('要判断のメッセージなし');
    expect(html).toContain("h += needsBadgeHtml(m);");
    // counts breakdown from server snapshot (pane/badge/status use the same counts)
    expect(html).toContain('needs_you_by_kind');
    expect(html).toContain('by_kind');
    expect(html).toContain('要判断 ');
  });

  it('filter hides non-Needs messages and restores on toggle off; badge labels are text (not color-only)', () => {
    const start = script.indexOf('function needsForMessage(id){');
    const end = script.indexOf('function renderNeedsOnlyButton(){');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const code = script.slice(start, end);
    const labels = {
      approval_request: '承認依頼',
      ask: '質問(ask)',
      discuss: 'discuss返答',
      ack_cant: '実行不可',
      stale_working: '無更新working',
      agent_stale: '応答なし',
      gate: 'gate（decision待ち）',
    };
    const state: any = {
      needsByMessage: {
        m1: [{ item_key: 'ask:m1', kind: 'ask' }],
        m2: [
          { item_key: 'gate:m2', kind: 'gate' },
          { item_key: 'stale_working:m2', kind: 'stale_working' },
        ],
      },
    };
    const factory = new Function('state', 'NEEDS_KIND_LABELS', 'esc', `${code}\nreturn { needsForMessage, needsBadgeHtml };`);
    const api = factory(state, labels, esc);
    expect(api.needsBadgeHtml({ id: 'm3' })).toBe('');
    expect(api.needsBadgeHtml({ id: 'm1' })).toContain('要判断: 質問(ask)');
    expect(api.needsBadgeHtml({ id: 'm1' })).toContain('needs-mark');
    const both = api.needsBadgeHtml({ id: 'm2' });
    expect(both).toContain('要判断: gate（decision待ち） / 無更新working');
    expect(both).toContain('data-needs-mark="gate:m2, stale_working:m2"');
    // filter implementation uses needsForMessage (non-needs excluded when ON)
    expect(script).toContain("list = state.messages.filter(function(m){ return needsForMessage(m.id).length > 0; });");
    expect(script).toContain('state.needsOnly = !state.needsOnly;');
  });

  it('jump handler opens channel/thread then highlights the target message', () => {
    expect(script).toContain("var jumpMsgId = btn.getAttribute('data-msg') || '';");
    expect(script).toContain('if (root) await openThread(root);');
    expect(script).toContain('if (jumpMsgId) highlightMessage(jumpMsgId);');
    expect(script).toContain("el.getAttribute('data-msg-id') === msgId");
    expect(script).toContain("el.classList.add('needs-highlight')");
  });

  it('needs map refreshes from /api/status so ended items lose their badge automatically', () => {
    expect(script).toContain('var needsChanged = rebuildNeedsMap(needsList);');
    expect(script).toContain("if (needsChanged && state.messages.length && !state.needsView && !state.ideasView) renderFeedPreservingScroll();");
    expect(script).toContain("if (state.needsView) renderNeeds();");
    expect(script).toContain("renderNeedsOnlyButton();");
    expect(script).not.toContain('needs_only_static');
  });
});
