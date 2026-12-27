import { describe, expect, it } from 'vitest';
import { renderAppHtml } from '../src/web';

const html = renderAppHtml();

describe('Phase E: Web UI integration (Needs you / channel state / notifications / gate)', () => {
  it('inline JS parses', () => {
    const js = html.split('<script>')[1].split('</script>')[0];
    expect(() => new Function(js)).not.toThrow();
  });

  it('serves a dedicated Needs you pane with separate Needs you and Waiting sections', () => {
    expect(html).toContain('id="needsBtn"');
    expect(html).toContain('id="needsBadge"');
    expect(html).toContain('id="needsPane"');
    expect(html).toContain('id="needsList"');
    expect(html).toContain('id="waitingList"');
    expect(html).toContain('Needs you（あなたの判断待ち）');
    expect(html).toContain('Waiting（待機中・判断待ちではない）');
    expect(html).toContain("api('/api/needs-you')");
    expect(html).toContain("renderNeedsCard");
    expect(html).toContain("renderWaitingCard");
    // ask answers and resolve use existing owner APIs
    expect(html).toContain("/api/asks/");
    expect(html).toContain("'/answer'");
    expect(html).toContain("api('/api/needs/resolve'");
    expect(html).toContain("data-needs-answer");
    expect(html).toContain("data-needs-resolve");
  });

  it('shows channel state color classes AND text labels from /api/status channel_states', () => {
    expect(html).toContain('state.channelStates');
    expect(html).toContain('st.channel_states');
    for (const cls of ['cs-needs-decision', 'cs-in-progress', 'cs-unread', 'cs-done', 'cs-quiet']) {
      expect(html).toContain(`.chanBtn.${cls}`);
    }
    expect(html).toContain("'<span class=\"chanStateTag ' + esc(st.css_class) + '\">' + esc(st.label");
    expect(html).toContain('id="channelStateBanner"');
    expect(html).toContain('function renderChannelStateBanner()');
    expect(html).toContain('待ち: ');
    expect(html).toContain("api('/api/channels/' + encodeURIComponent(ch) + '/read'");
  });

  it('notification ON button registers service worker + PushManager and disables cleanly when unconfigured', () => {
    expect(html).toContain('id="notifyBtn"');
    expect(html).toContain('通知ON');
    expect(html).toContain('通知不可（未設定）');
    expect(html).toContain('通知ブロック中');
    expect(html).toContain("api('/api/push/public-key')");
    expect(html).toContain("navigator.serviceWorker.register('/sw.js')");
    expect(html).toContain('pushManager.subscribe');
    expect(html).toContain('applicationServerKey: urlBase64ToUint8Array(p.publicKey)');
    expect(html).toContain("api('/api/push/subscribe'");
    expect(html).toContain("api('/api/push/unsubscribe'");
    expect(html).toContain('function urlBase64ToUint8Array');
  });

  it('renders gate state and owner gate controls; gate needs item has decision only (no resolve)', () => {
    expect(html).toContain('GATE: blocked');
    expect(html).toContain('GATE解除済');
    expect(html).toContain('data-action="gate"');
    expect(html).toContain("'/gate'");
    expect(html).toContain("kind === 'gate'");
    expect(html).toContain('decision記録（owner）');
    expect(html).toContain('gate（decision待ち）');
  });

  it('keeps existing UI surfaces (ideas / attachments / archive / invite members / composer)', () => {
    for (const marker of [
      'id="ideasPane"',
      'id="ideasBtn"',
      'id="attachBtn"',
      'id="archivedFold"',
      'id="memberPanel"',
      'id="composer"',
      'id="cBody"',
      'id="sendBtn"',
      'id="sidebarToggle"',
    ]) {
      expect(html).toContain(marker);
    }
  });
});
