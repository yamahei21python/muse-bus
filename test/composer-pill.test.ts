import { describe, expect, it } from 'vitest';
import { renderAppHtml } from '../src/web';

const html = renderAppHtml();
const script = html.split('<script>')[1].split('</script>')[0];

function extractFunction(name: string): string {
  const re = new RegExp(`function ${name}\\([^)]*\\)\\{[\\s\\S]*?\\n  \\}`);
  const m = script.match(re);
  if (!m) throw new Error(`function ${name} not found`);
  return m[0];
}

describe('composer pill redesign (Muse-like input)', () => {
  it('renders a pill container with + (attach) left, growing textarea, mic and send on the right', () => {
    expect(html).toContain('id="composerPill" class="composerPill"');
    const pill = html.split('id="composerPill"')[1].split('</div>')[0];
    expect(pill).toContain('id="attachBtn"');
    expect(pill).toContain('id="cBody"');
    expect(pill).toContain('id="voiceBtn"');
    expect(pill).toContain('id="sendBtn"');
    // order: + left -> textarea -> mic -> send (rightmost)
    expect(pill.indexOf('id="attachBtn"')).toBeLessThan(pill.indexOf('id="cBody"'));
    expect(pill.indexOf('id="cBody"')).toBeLessThan(pill.indexOf('id="voiceBtn"'));
    expect(pill.indexOf('id="voiceBtn"')).toBeLessThan(pill.indexOf('id="sendBtn"'));
    // icon buttons are type=button except the submit send button
    expect(pill).toContain('<button type="button" id="attachBtn" class="pillIcon"');
    expect(pill).toContain('<button type="button" id="voiceBtn" class="pillIcon"');
    expect(pill).toContain('<button type="submit" id="sendBtn" class="pillIcon sendIcon"');
    expect(pill).toContain('aria-label="ファイル添付"');
    expect(pill).toContain('aria-label="音声入力"');
    expect(pill).toContain('aria-label="送信"');
    expect(pill).toContain('hidden><svg');
    // textarea is rows=1 and grows via updateComposerMeta
    expect(pill).toContain('<textarea id="cBody" rows="1"');
    expect(script).toContain("el.style.height = Math.min(el.scrollHeight, 180) + 'px'");
    expect(pill).not.toContain('id="voiceStatus"');
    expect(pill).not.toContain('id="voiceLang"');
    expect(pill).not.toContain('id="charCount"');
  });

  it('hides the old meta row; no language select / auto-post checkbox; status is transient & hidden idle', () => {
    expect(html).not.toContain('id="composerMeta"');
    expect(html).not.toContain('class="composerMeta"');
    expect(html).not.toContain('id="voiceLang"');
    expect(html).not.toContain('en-US');
    expect(html).not.toContain('English');
    expect(html).not.toContain('id="voiceAutoSend"');
    expect(html).not.toContain('class="voiceAuto"');
    // 音声状態ラベルは必要なときだけ出す（待機中は hidden）
    expect(html).toContain('<span id="voiceStatus" class="voiceStatus" hidden></span>');
    expect(html).not.toContain('音声入力: 待機中');
    // 文字数は非表示（hidden 要素は残置）
    expect(html).toContain('<span id="charCount" hidden>0字</span>');
    expect(html).not.toContain('.composerMeta');
    expect(html).toContain('id="voiceInterim"');
    expect(html).toContain('<details id="cDetails">');
  });

  it('pills / icon buttons / listening mic / mobile tap sizing CSS present', () => {
    expect(html).toContain('.composerPill { display: flex; align-items: flex-end;');
    expect(html).toContain('border-radius: 28px');
    expect(html).toContain('.composerPill:focus-within');
    expect(html).toContain('.composerPill textarea#cBody');
    expect(html).toContain('background: transparent;');
    expect(html).toContain('.composerPill textarea#cBody::placeholder { color: #7d8492;');
    expect(html).toContain('.pillIcon { width: 40px; height: 40px;');
    expect(html).toContain('.pillIcon svg');
    expect(html).toContain('#voiceBtn.listening { background: #3a1c1c; border-color: var(--bad);');
    expect(html).toContain('@keyframes voicePulse');
    expect(html).toContain('#sendBtn { background: var(--accent);');
    expect(html).toContain('@media (max-width: 760px)');
    expect(html).toContain('.pillIcon { width: 44px; height: 44px; min-width: 44px; }');
  });

  it('embedded JS parses and keeps existing composer features', () => {
    expect(() => new Function(script)).not.toThrow();
    for (const marker of [
      "muse-bus-draft:",
      'restoreDraft()',
      'clearDraft()',
      'if (state.sending) return;',
      '!body.trim() && !pendingFiles.length',
      "ev.key === 'Escape' && ev.shiftKey",
      "ev.key !== 'Enter' || ev.shiftKey",
      "addEventListener('paste'",
      'pendingSendKey',
      'attachments: refs',
      'body.length > 20000',
      '送信中…',
      'id="composerErr"',
    ]) {
      expect(html).toContain(marker);
    }
  });

  it('send button visibility is driven by input/attachments/sending', () => {
    const fn = extractFunction('updateSendVisibility');
    const mk = () => {
      const cBody = { value: '' };
      const sendBtn: any = { hidden: false };
      const state = { sending: false };
      const pendingFiles: any[] = [];
      const factory = new Function('$', 'pendingFiles', 'state', `${fn}\nreturn updateSendVisibility;`);
      const update = factory((id: string) => (id === 'cBody' ? cBody : sendBtn), pendingFiles, state);
      return { cBody, sendBtn, state, pendingFiles, update };
    };
    {
      const { sendBtn, update } = mk();
      update();
      expect(sendBtn.hidden).toBe(true); // empty -> mic only
    }
    {
      const { cBody, sendBtn, update } = mk();
      cBody.value = '   \n ';
      update();
      expect(sendBtn.hidden).toBe(true); // whitespace only
    }
    {
      const { cBody, sendBtn, update } = mk();
      cBody.value = 'こんにちは';
      update();
      expect(sendBtn.hidden).toBe(false); // input -> prominent arrow send
    }
    {
      const { sendBtn, pendingFiles, update } = mk();
      pendingFiles.push({ name: 'a.png' });
      update();
      expect(sendBtn.hidden).toBe(false); // attachment-only send
    }
    {
      const { sendBtn, state, update } = mk();
      state.sending = true;
      update();
      expect(sendBtn.hidden).toBe(false); // keep visible while sending
    }
    expect(script).toContain('updateSendVisibility();');
    expect(script).toContain("$('cBody').addEventListener('input', function(){ pendingSendKey = null; saveDraft(); updateComposerMeta(); setComposerError(''); });");
    expect(extractFunction('updateComposerMeta')).toContain('updateSendVisibility();');
    expect(extractFunction('setSending')).toContain('updateSendVisibility();');
    expect(extractFunction('renderPendingFiles')).toContain('updateSendVisibility();');
    expect(extractFunction('renderArchiveControls')).toContain('updateSendVisibility();');
  });

  it('keeps voice input icons (not overwritten with text), listening highlight, and existing voice behavior', () => {
    expect(html).toContain('id="voiceBtn" class="pillIcon"');
    expect(script).toContain("btn.setAttribute('aria-label', voice.listening ? '音声入力を停止' : '音声入力')");
    expect(script).not.toContain("btn.textContent = voice.listening");
    expect(script).toContain('interimResults = true');
    expect(script).toContain('continuous = true');
    expect(script).toContain('el.value = cur + sep + t;');
    expect(script).toContain('abortVoiceRecognition()');
    const voiceCode = script.slice(
      script.indexOf('// --- voice input (Web Speech API) START ---'),
      script.indexOf('// --- voice input (Web Speech API) END ---'),
    );
    expect(html).not.toContain('id="voiceAutoSend"');
    expect(script).toContain("rec.lang = 'ja-JP'");
    expect(voiceCode).toMatch(/function voiceAutoSendEnabled\(\)\{\s*return true;\s*\}/);
    expect(voiceCode).toContain('scheduleVoiceAutoSend()');
    expect(voiceCode).toContain("if (typeof sendMessage === 'function') sendMessage();");
    expect(voiceCode).not.toContain('api(');
    expect(voiceCode).not.toContain('fetch(');
  });
});
