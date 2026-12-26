import { describe, expect, it } from "vitest";
import { renderAppHtml } from "../src/web";

describe("composer P0 (PC Muse-like input)", () => {
  const html = renderAppHtml();

  it("auto-grows the textarea and shows a character count", () => {
    expect(html).toContain('id="charCount"');
    expect(html).toContain("Math.min(el.scrollHeight, 180)");
  });

  it("saves drafts per channel", () => {
    expect(html).toContain("muse-bus-draft:");
    expect(html).toContain("restoreDraft()");
    expect(html).toContain("clearDraft()");
  });

  it("supports Shift+Esc focus and autofocus after channel select", () => {
    expect(html).toContain("ev.key === 'Escape' && ev.shiftKey");
    expect(html).toContain("$('cBody').focus()");
  });

  it("prevents empty/double sends and shows a sending state", () => {
    expect(html).toContain("if (state.sending) return;");
    expect(html).toContain("!body.trim() && !pendingFiles.length");
    expect(html).toContain("送信中…");
  });

  it("shows attachment thumbnails and a whole-window drop overlay", () => {
    expect(html).toContain('id="dropOverlay"');
    expect(html).toContain("URL.createObjectURL(f)");
    expect(html).toContain("URL.revokeObjectURL");
  });

  it("folds detail settings and reports composer errors inline", () => {
    expect(html).toContain('<details id="cDetails">');
    expect(html).toContain('id="composerErr"');
  });
});

describe("composer P1 (multi-attachment discuss)", () => {
  const html = renderAppHtml();

  it("embedded JS parses (regex escapes survive the template literal)", () => {
    const js = html.split("<script>")[1].split("</script>")[0];
    expect(() => new Function(js)).not.toThrow();
    expect(html).toContain("/^image\\//");
  });

  it("sends one discuss with attachments[] and a 20000-char body", () => {
    expect(html).toContain("attachments: refs");
    expect(html).toContain("body.length > 20000");
    expect(html).not.toContain("添付付き送信の本文は280字まで");
  });

  it("shows upload progress and retries automatically, caching uploaded refs", () => {
    expect(html).toContain("xhr.upload.onprogress");
    expect(html).toContain("<progress");
    expect(html).toContain("attempt < 3");
    expect(html).toContain("file._ref");
    expect(html).toContain("pendingSendKey");
  });

  it("converts HEIC and compresses large photos via canvas", () => {
    expect(html).toContain("image\\/hei[cf]");
    expect(html).toContain("createImageBitmap");
    expect(html).toContain("canvas.toBlob");
    expect(html).toContain("'image/jpeg', 0.85");
  });

  it("renders message attachments as previews/links", () => {
    expect(html).toContain("m.attachments");
    expect(html).toContain('class="mattach"');
  });
});

describe("collapsible regions (default closed)", () => {
  const html = renderAppHtml();

  it("folds the channel-create form, closed by default, pending stays out", () => {
    expect(html).toContain('<details id="channelCreateFold" class="fold">');
    expect(html).not.toContain('<details id="channelCreateFold" class="fold" open');
    const fold = html.split('id="channelCreateFold"')[1].split("</details>")[0];
    expect(fold).toContain('id="channelCreate"');
    expect(fold).toContain('id="ccAccess"');
    expect(fold).not.toContain('id="pendingCount"');
  });

  it("folds agent status, closed by default, summary keeps abnormal state", () => {
    expect(html).toContain('<details id="agentStatusFold" class="fold agentFold">');
    expect(html).not.toContain('<details id="agentStatusFold" class="fold agentFold" open');
    expect(html).toContain('id="agentStatusSummary"');
    expect(html).toContain("aliveCount");
    expect(html).toContain("無言死 ' + deadCount");
  });

  it("uses ▷/▽ markers and persists no open state", () => {
    expect(html).toContain("content: '▷ '");
    expect(html).toContain("details.fold[open] > summary::before { content: '▽ '");
    expect(html).not.toContain("agentStatusFold').open");
    expect(html).not.toContain("channelCreateFold').open");
  });
});

describe("sidebar hide + feed load recovery", () => {
  const html = renderAppHtml();

  it("toggles the whole sidebar, default shown, persisted", () => {
    expect(html).toContain('id="sidebarToggle"');
    expect(html).toContain("body.sidebarHidden .sidebar { display: none; }");
    expect(html).toContain("muse-bus-sidebar-hidden");
    expect(html).not.toContain('<body class="sidebarHidden">');
  });

  it("shows pending count on the toggle badge", () => {
    expect(html).toContain('id="sidebarPendingBadge"');
    expect(html).toContain("badge.hidden = !pend.length");
  });

  it("starts polling before first load and retries tail loads", () => {
    const boot = html.split("async function boot()")[1].split("function currentChannel")[0];
    expect(boot.indexOf("setInterval(safetyPoll")).toBeLessThan(boot.indexOf("selectChannel(initial)"));
    expect(html).toContain("attempt < 3");
    expect(html).toContain("自動で再試行します");
    expect(html).toContain("メッセージなし");
  });

  it("shows per-channel numbers, never the global seq", () => {
    expect(html).toContain("function dispNo(m)");
    expect(html).toContain("m.channel_seq != null");
    expect(html).toContain("#' + dispNo(m)");
    expect(html).not.toContain("#' + m.seq");
  });
});
