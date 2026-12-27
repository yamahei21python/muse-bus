import { describe, expect, it, vi } from 'vitest';
import { renderAppHtml } from '../src/web';

const html = renderAppHtml();
const script = html.split('<script>')[1].split('</script>')[0];
const START = '// --- voice input (Web Speech API) START ---';
const END = '// --- voice input (Web Speech API) END ---';
const voiceCode = script.slice(script.indexOf(START), script.indexOf(END));

class FakeEvent {
  type: string;
  bubbles: boolean;
  constructor(type: string, opts?: { bubbles?: boolean }) {
    this.type = type;
    this.bubbles = !!(opts && opts.bubbles);
  }
}

function makeElement(id: string) {
  const listeners: Record<string, Array<(ev: any) => void>> = {};
  const classes = new Set<string>();
  const el: any = {
    id,
    value: '',
    textContent: '',
    className: '',
    hidden: false,
    disabled: false,
    title: '',
    scrollTop: 0,
    scrollHeight: 0,
    attrs: {} as Record<string, string>,
    onclick: null,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      toggle: (c: string, on?: boolean) => {
        if (on === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (on) classes.add(c);
        else classes.delete(c);
      },
      contains: (c: string) => classes.has(c),
    },
    setAttribute: (k: string, v: string) => {
      el.attrs[k] = String(v);
    },
    getAttribute: (k: string) => el.attrs[k],
    addEventListener: (ev: string, fn: (e: any) => void) => {
      (listeners[ev] ||= []).push(fn);
    },
    dispatchEvent: (ev: any) => {
      (listeners[ev.type] || []).forEach((fn) => fn(ev));
      return true;
    },
    _listeners: listeners,
  };
  return el;
}

function makeHarness(opts: { speech?: boolean; secure?: boolean; permission?: string } = {}) {
  const els: Record<string, any> = {};
  for (const id of ['voiceBtn', 'voiceLang', 'voiceStatus', 'voiceInterim', 'cBody', 'voiceAutoSend']) {
    els[id] = makeElement(id);
  }
  els.voiceLang.value = 'ja-JP';
  els.voiceAutoSend.checked = true;
  const state: any = { current: 'general', sending: false };
  const win: any = { isSecureContext: opts.secure !== false };
  class FakeSR {
    static last: any = null;
    lang = '';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    onstart: any;
    onresult: any;
    onerror: any;
    onend: any;
    started = false;
    stopped = false;
    aborted = false;
    constructor() {
      FakeSR.last = this;
    }
    start() {
      this.started = true;
    }
    stop() {
      this.stopped = true;
    }
    abort() {
      this.aborted = true;
    }
  }
  if (opts.speech) win.SpeechRecognition = FakeSR;
  const navigatorFake: any = {};
  if (opts.permission) {
    navigatorFake.permissions = {
      query: () => Promise.resolve({ state: opts.permission, onchange: null }),
    };
  }
  let sendCount = 0;
  const factory = new Function(
    '$',
    'state',
    'currentArchived',
    'Event',
    'window',
    'navigator',
    'sendMessage',
    'pendingFiles',
    `${voiceCode}\nreturn { initVoiceInput, voiceButtonClick, startVoiceRecognition, stopVoiceRecognition, abortVoiceRecognition, appendVoiceText, renderVoiceButton, setVoiceStatus, setVoiceInterim, scheduleVoiceAutoSend, cancelVoiceAutoSend, getVoice: function(){ return voice; } };`,
  );
  const api = factory(
    (id: string) => els[id],
    state,
    () => false,
    FakeEvent,
    win,
    navigatorFake,
    () => { sendCount++; },
    [],
  );
  return { els, state, api, FakeSR, win, getSendCount: () => sendCount };
}

function resultItem(transcript: string, isFinal: boolean): any {
  const arr: any = [{ transcript }];
  arr.isFinal = isFinal;
  return arr;
}

describe('voice input: HTML markers and constraints', () => {
  it('embeds mic button, language select, status label, interim display and CSS color+label classes', () => {
    expect(html).toContain('id="voiceBtn"');
    expect(html).toContain('id="voiceLang"');
    expect(html).toContain('<option value="ja-JP" selected>日本語</option>');
    expect(html).toContain('id="voiceStatus"');
    expect(html).toContain('id="voiceInterim"');
    expect(html).toContain('音声入力: 待機中');
    expect(html).toContain('音声入力: 非対応ブラウザ');
    expect(html).toContain('音声入力: マイク権限が拒否されています');
    for (const cls of ['vs-listening', 'vs-idle', 'vs-unsupported', 'vs-denied', 'vs-error']) {
      expect(html).toContain(`.voiceStatus.${cls}`);
    }
    expect(html).toContain('Web Speech API');
    expect(html).toContain('window.SpeechRecognition || window.webkitSpeechRecognition');
    expect(html).toContain('interimResults = true');
    expect(html).toContain('continuous = true');
    expect(html).toContain('認識中（途中結果）:');
  });

  it('voice code never sends audio to server; auto-post only via composer sendMessage', () => {
    expect(html).toContain('id="voiceAutoSend" checked');
    expect(html).toContain('自動投稿');
    expect(voiceCode).toContain('scheduleVoiceAutoSend');
    expect(voiceCode).toContain('sendMessage()');
    expect(voiceCode).not.toContain('api(');
    expect(voiceCode).not.toContain('fetch(');
    expect(voiceCode).not.toContain('/api/');
    // append (not replace) existing composer text
    expect(voiceCode).toContain('el.value = cur + sep + t;');
    expect(voiceCode).not.toContain('el.value = t;');
  });

  it('inline JS parses', () => {
    expect(() => new Function(script)).not.toThrow();
  });
});

describe('voice input: mocked Web Speech API behavior', () => {
  it('unsupported browser: button disabled with text reason, normal text input untouched', () => {
    const { els, api } = makeHarness({ speech: false });
    api.initVoiceInput();
    expect(els.voiceBtn.disabled).toBe(true);
    expect(els.voiceStatus.className).toContain('vs-unsupported');
    expect(els.voiceStatus.textContent).toBe('音声入力: 非対応ブラウザ');
    expect(els.voiceStatus.hidden).toBe(false);
    els.cBody.value = '通常入力';
    expect(els.cBody.disabled).toBe(false);
    api.appendVoiceText('追記');
    expect(els.cBody.value).toBe('通常入力追記');
  });

  it('insecure context (not HTTPS) is disabled with reason', () => {
    const { els, api } = makeHarness({ speech: true, secure: false });
    api.initVoiceInput();
    expect(els.voiceBtn.disabled).toBe(true);
    expect(els.voiceStatus.textContent).toBe('音声入力: HTTPSが必要');
  });

  it('start -> interim shown -> final appended without erasing -> stop -> end', () => {
    const { els, api, FakeSR, state } = makeHarness({ speech: true });
    els.voiceAutoSend.checked = false;
    api.initVoiceInput();
    expect(els.voiceBtn.disabled).toBe(false);
    expect(els.voiceStatus.textContent).toBe('音声入力: 待機中');

    let inputEvents = 0;
    els.cBody.addEventListener('input', () => {
      inputEvents++;
    });
    els.cBody.value = '既存テキスト';

    api.voiceButtonClick();
    const rec = FakeSR.last;
    expect(rec.started).toBe(true);
    expect(rec.lang).toBe('ja-JP');
    expect(rec.continuous).toBe(true);
    expect(rec.interimResults).toBe(true);
    expect(api.getVoice().listening).toBe(true);
    expect(els.voiceBtn.getAttribute('aria-label')).toContain('停止');
    expect(els.voiceBtn.classList.contains('listening')).toBe(true);

    rec.onstart();
    expect(els.voiceStatus.textContent).toContain('認識中');
    expect(els.voiceStatus.className).toContain('vs-listening');

    rec.onresult({ resultIndex: 0, results: [resultItem('途中の声', false)] });
    expect(els.voiceInterim.hidden).toBe(false);
    expect(els.voiceInterim.textContent).toContain('途中の声');
    expect(els.cBody.value).toBe('既存テキスト'); // interim not inserted

    rec.onresult({ resultIndex: 0, results: [resultItem('確定テキスト', true)] });
    expect(els.cBody.value).toBe('既存テキスト確定テキスト');
    expect(inputEvents).toBe(1);
    expect(els.voiceInterim.hidden).toBe(true);

    // English/ASCII boundary gets a space; Japanese does not
    els.cBody.value = 'hello';
    api.appendVoiceText('world');
    expect(els.cBody.value).toBe('hello world');
    els.cBody.value = '';
    api.appendVoiceText('のみ');
    expect(els.cBody.value).toBe('のみ');

    // stop button -> onend resets state
    api.voiceButtonClick();
    expect(rec.stopped).toBe(true);
    rec.onend();
    expect(api.getVoice().listening).toBe(false);
    expect(els.voiceStatus.textContent).toBe('音声入力: 停止中');
    expect(els.voiceBtn.getAttribute('aria-label')).toBe('音声入力');
    expect(els.voiceBtn.classList.contains('listening')).toBe(false);
    expect(state.current).toBe('general');
  });

  it('permission denied: disabled button + label reason; normal text input still works', () => {
    const { els, api, FakeSR } = makeHarness({ speech: true });
    api.initVoiceInput();
    api.voiceButtonClick();
    const rec = FakeSR.last;
    rec.onerror({ error: 'not-allowed' });
    expect(api.getVoice().denied).toBe(true);
    expect(els.voiceBtn.disabled).toBe(true);
    expect(els.voiceStatus.className).toContain('vs-denied');
    expect(els.voiceStatus.textContent).toContain('マイク権限が拒否されています');
    rec.onend();
    expect(els.voiceStatus.textContent).toContain('マイク権限が拒否されています');
    expect(els.voiceBtn.disabled).toBe(true);
    // no recognition starts while denied
    api.voiceButtonClick();
    expect(api.getVoice().listening).toBe(false);
    // text input remains usable
    api.appendVoiceText('手入力は継続');
    expect(els.cBody.value).toContain('手入力は継続');
  });

  it('permission query already denied on init disables the button with label', async () => {
    const { els, api } = makeHarness({ speech: true, permission: 'denied' });
    api.initVoiceInput();
    await Promise.resolve();
    await Promise.resolve();
    expect(els.voiceBtn.disabled).toBe(true);
    expect(els.voiceStatus.className).toContain('vs-denied');
    expect(els.voiceStatus.textContent).toContain('マイク権限が拒否されています');
  });

  it('abort drops pending results and clears interim (used on send/channel switch)', () => {
    const { els, api, FakeSR } = makeHarness({ speech: true });
    api.initVoiceInput();
    api.voiceButtonClick();
    const rec = FakeSR.last;
    els.cBody.value = 'base';
    rec.onresult({ resultIndex: 0, results: [resultItem('途中', false)] });
    expect(els.voiceInterim.hidden).toBe(false);
    api.abortVoiceRecognition();
    expect(rec.aborted).toBe(true);
    expect(api.getVoice().listening).toBe(false);
    expect(els.voiceInterim.hidden).toBe(true);
    expect(els.cBody.value).toBe('base');
    expect(els.voiceStatus.textContent).toBe('音声入力: 停止中');
  });

  it('error codes map to labeled states; no-speech returns to idle', () => {
    const { els, api, FakeSR } = makeHarness({ speech: true });
    api.initVoiceInput();
    api.voiceButtonClick();
    const rec = FakeSR.last;
    rec.onerror({ error: 'no-speech' });
    rec.onend();
    expect(els.voiceStatus.textContent).toBe('音声入力: 停止中');
    expect(els.voiceBtn.disabled).toBe(false);
    api.voiceButtonClick();
    FakeSR.last.onerror({ error: 'audio-capture' });
    expect(els.voiceStatus.className).toContain('vs-error');
    expect(els.voiceStatus.textContent).toContain('マイクが見つかりません');
  });

  it('language select is honored and defaults to ja-JP', () => {
    const { els, api, FakeSR } = makeHarness({ speech: true });
    api.initVoiceInput();
    api.voiceButtonClick();
    expect(FakeSR.last.lang).toBe('ja-JP');
    FakeSR.last.onend();
    els.voiceLang.value = 'en-US';
    api.voiceButtonClick();
    expect(FakeSR.last.lang).toBe('en-US');
  });

  it('auto-post ON (default): final + 1.5s silence sends once; interim postpones', () => {
    vi.useFakeTimers();
    try {
      const { els, api, FakeSR, getSendCount } = makeHarness({ speech: true });
      api.initVoiceInput();
      api.voiceButtonClick();
      const rec = FakeSR.last;
      rec.onresult({ resultIndex: 0, results: [resultItem('自動で送って', true)] });
      expect(els.voiceStatus.textContent).toContain('自動投稿まで1.5秒');
      vi.advanceTimersByTime(1000);
      rec.onresult({ resultIndex: 1, results: [resultItem('自動で送って', true), resultItem('まだ話してる', false)] });
      vi.advanceTimersByTime(5000);
      expect(getSendCount()).toBe(0); // interim cancelled the pending post
      rec.onresult({ resultIndex: 1, results: [resultItem('自動で送って', true), resultItem('続き', true)] });
      vi.advanceTimersByTime(1499);
      expect(getSendCount()).toBe(0);
      vi.advanceTimersByTime(1);
      expect(getSendCount()).toBe(1);
      expect(els.cBody.value).toContain('自動で送って');
    } finally { vi.useRealTimers(); }
  });

  it('auto-post cancelled by editing the composer or switching OFF', () => {
    vi.useFakeTimers();
    try {
      const { els, api, FakeSR, getSendCount } = makeHarness({ speech: true });
      api.initVoiceInput();
      api.voiceButtonClick();
      FakeSR.last.onresult({ resultIndex: 0, results: [resultItem('直したい', true)] });
      els.cBody.value = '直した';
      els.cBody.dispatchEvent(new FakeEvent('input'));
      expect(els.voiceStatus.textContent).toContain('自動投稿を取消');
      vi.advanceTimersByTime(5000);
      expect(getSendCount()).toBe(0);
      // OFF switch also cancels
      FakeSR.last.onresult({ resultIndex: 1, results: [resultItem('もう一回', true)] });
      els.voiceAutoSend.checked = false;
      els.voiceAutoSend.dispatchEvent(new FakeEvent('change'));
      vi.advanceTimersByTime(5000);
      expect(getSendCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

