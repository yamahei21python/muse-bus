// Owner-facing single-page UI. No external assets; inline CSS + JS so it works air-gapped.
export function renderAppHtml(): string {
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>muse-bus</title>
<style>
  :root { --bg:#0f1115; --panel:#171a21; --panel2:#1f2430; --line:#2c3342; --fg:#e6e9ef; --muted:#8b94a7; --accent:#5aa9ff; --ok:#43c78b; --warn:#ffb454; --bad:#ff6b6b; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--fg); font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", "Noto Sans JP", sans-serif; }
  button { background: var(--panel2); color: var(--fg); border: 1px solid var(--line); border-radius: 6px; padding: 4px 10px; cursor: pointer; font-size: 12px; }
  button:hover { border-color: var(--accent); }
  button.danger { border-color: #5a2a2a; color: #ffb0b0; }
  button.on { background: #29405e; border-color: var(--accent); }
  input, select, textarea { background: #0c0e12; color: var(--fg); border: 1px solid var(--line); border-radius: 6px; padding: 5px 8px; font: inherit; font-size: 13px; }
  textarea { resize: vertical; width: 100%; max-height: 180px; overflow-y: auto; }
  button:disabled { opacity: .55; cursor: wait; }
  a { color: var(--accent); }
  code { background: #0c0e12; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
  .muted { color: var(--muted); font-size: 12px; }
  .err { color: var(--bad); margin-top: 8px; min-height: 18px; font-size: 12px; }
  #login { height: 100%; display: flex; align-items: center; justify-content: center; }
  .loginBox { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 28px; width: 340px; }
  .loginBox h1 { margin: 0 0 6px; font-size: 20px; }
  .loginBox input { width: 100%; margin: 8px 0; }
  .loginBox button { width: 100%; padding: 8px; }
  #main { display: flex; flex-direction: column; height: 100%; }
  header { display: flex; justify-content: space-between; align-items: center; padding: 8px 14px; background: var(--panel); border-bottom: 1px solid var(--line); }
  .brand { font-weight: 700; font-size: 16px; display: flex; gap: 10px; align-items: center; }
  .controls { display: flex; gap: 8px; }
  .agentStatus { display: flex; gap: 8px; flex-wrap: wrap; padding: 6px 14px; font-size: 12px; }
  /* Collapsible regions (channel-create form, agent status): closed by
     default on every load; no persisted open state. */
  details.fold > summary { cursor: pointer; list-style: none; user-select: none; }
  details.fold > summary::-webkit-details-marker { display: none; }
  details.fold > summary::before { content: '▷ '; }
  details.fold[open] > summary::before { content: '▽ '; }
  .agentFold { background: #12151b; border-bottom: 1px solid var(--line); }
  .agentFold > summary { padding: 4px 14px; font-size: 12px; color: var(--muted); }
  .agentFold > summary .warn { color: var(--bad); }
  .sidebar details.fold > summary { font-size: 12px; color: var(--muted); margin: 12px 0 6px; text-transform: uppercase; letter-spacing: .05em; }
  .agentChip { padding: 3px 9px; border-radius: 12px; border: 1px solid var(--line); background: var(--panel); }
  .agentChip.alive { border-color: #24563e; }
  .agentChip.dead { border-color: var(--bad); color: #ffd0d0; background: #3a1c1c; }
  .agentChip.off { color: var(--muted); }
  .agentChip.paused { border-color: var(--warn); color: var(--warn); }
  #layout { display: flex; flex: 1; min-height: 0; }
  .sidebar { width: 260px; min-width: 220px; background: var(--panel); border-right: 1px solid var(--line); padding: 10px; overflow-y: auto; }
  /* Whole channel sidebar can be hidden (like the Muse side-chat list);
     the header toggle stays visible, with a pending-approval badge. */
  body.sidebarHidden .sidebar { display: none; }
  #sidebarToggle { position: relative; padding: 4px 10px; font-size: 15px; line-height: 1; }
  #sidebarPendingBadge { position: absolute; top: -6px; right: -6px; background: var(--warn); color: #111;
    border-radius: 8px; font-size: 10px; padding: 0 5px; font-weight: 700; }
  .sidebar h3 { font-size: 12px; color: var(--muted); margin: 12px 0 6px; text-transform: uppercase; letter-spacing: .05em; }
  .chanBtn { display: block; width: 100%; text-align: left; margin-bottom: 4px; padding: 6px 8px; }
  .chanBtn.active { background: #29405e; border-color: var(--accent); }
  .chanBtn.archived { opacity: .55; }
  #archivedBadge { border-color: var(--warn); color: var(--warn); }
  .pendingCard { background: var(--panel2); border: 1px solid var(--line); border-radius: 8px; padding: 8px; margin-bottom: 8px; font-size: 12px; }
  .pendingCard .pbody { margin: 4px 0; white-space: pre-wrap; max-height: 80px; overflow: hidden; }
  .pendingCard .noteInput { width: 100%; margin: 4px 0; }
  .feedPane { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  .feedHead { display: flex; gap: 8px; align-items: center; padding: 8px 12px; border-bottom: 1px solid var(--line); background: #12151b; flex-wrap: wrap; }
  .feedHead input { width: 200px; }
  .threadCtx { font-size: 12px; color: var(--warn); display: flex; gap: 6px; align-items: center; }
  #searchResults { max-height: 150px; overflow-y: auto; padding: 6px 12px; background: #12151b; border-bottom: 1px solid var(--line); }
  .searchHit { padding: 3px 0; font-size: 12px; border-bottom: 1px dashed var(--line); }
  #feed { flex: 1; overflow-y: auto; padding: 12px; }
  /* Left edge + sender name carry the sender's own color (set inline as
     --sender by senderColor()); message type stays on the badge. */
  .msg { background: var(--panel); border: 1px solid var(--line); border-left: 4px solid var(--sender, var(--line)); border-radius: 8px; padding: 8px 10px; margin-bottom: 8px; }
  .msg.t-decision { background: #1d1622; }
  .mhead { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
  .mhead .sender { color: var(--sender, var(--fg)); font-weight: 600; }
  .mbody { white-space: pre-wrap; word-break: break-word; margin: 6px 0; font-size: 14px; }
  .mdetails { font-size: 12px; color: var(--muted); margin: 4px 0; word-break: break-word; }
  .badge { font-size: 11px; padding: 1px 6px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel2); color: var(--muted); }
  .badge.prio.p1 { border-color: var(--warn); color: var(--warn); }
  .badge.prio.p2 { border-color: var(--bad); color: var(--bad); }
  .badge.appr-pending { border-color: var(--warn); color: var(--warn); }
  .badge.appr-approved { border-color: var(--ok); color: var(--ok); }
  .badge.appr-denied { border-color: var(--bad); color: var(--bad); }
  .approval { margin: 6px 0; font-size: 13px; }
  .approval .noteInput { width: 180px; }
  .copied { font-size: 12px; color: var(--ok); margin: 3px 0; }
  .acks { margin: 5px 0; display: flex; gap: 6px; flex-wrap: wrap; }
  .ack { font-size: 11px; padding: 1px 7px; border-radius: 8px; border: 1px solid var(--line); }
  .ack-working { border-color: var(--ok); color: var(--ok); }
  .ack-cant { border-color: var(--bad); color: var(--bad); }
  .ack-no_reply { color: var(--muted); }
  .reads { margin: 5px 0; display: flex; gap: 6px; flex-wrap: wrap; align-items: center; font-size: 11px; }
  .reads .rlabel { color: var(--muted); }
  .reads .rlabel.all { color: var(--ok); }
  .read { padding: 1px 7px; border-radius: 8px; border: 1px solid var(--line); }
  .read.yes { border-color: #24563e; color: var(--ok); }
  .read.no { color: var(--muted); border-style: dashed; }
  .mact { display: flex; gap: 5px; flex-wrap: wrap; margin-top: 6px; }
  #composer { border-top: 1px solid var(--line); background: var(--panel); padding: 10px 12px 8px; }
  .crow { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 6px; align-items: center; }
  /* Muse-like pill composer: + left, growing text inside, mic then send on the right */
  .composerPill { display: flex; align-items: flex-end; gap: 6px; background: #252830; border: 1px solid #363b45; border-radius: 28px; padding: 7px 8px; box-shadow: inset 0 1px 0 rgba(255,255,255,.03); transition: border-color .15s, box-shadow .15s; }
  .composerPill:focus-within { border-color: #556274; box-shadow: 0 0 0 2px rgba(90,169,255,.12); }
  .composerPill textarea#cBody { flex: 1; min-width: 0; min-height: 26px; max-height: 180px; padding: 8px 4px; margin: 0; border: 0; outline: none; background: transparent; color: var(--fg); font-size: 15px; line-height: 1.45; resize: none; box-shadow: none; }
  .composerPill textarea#cBody::placeholder { color: #7d8492; opacity: .85; }
  .composerPill textarea#cBody:disabled { opacity: .6; }
  .pillIcon { width: 40px; height: 40px; min-width: 40px; border-radius: 50%; padding: 0; display: inline-flex; align-items: center; justify-content: center; background: transparent; border: 1px solid transparent; color: #cfd5df; font-size: 22px; line-height: 1; }
  .pillIcon:hover { background: #343943; border-color: #444b58; }
  .pillIcon:disabled { opacity: .45; cursor: not-allowed; }
  .pillIcon svg { width: 22px; height: 22px; display: block; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  #attachBtn { font-weight: 400; }
  #voiceBtn.listening { background: #3a1c1c; border-color: var(--bad); color: #ffd0d0; animation: voicePulse 1.2s infinite; }
  @keyframes voicePulse { 0%,100% { box-shadow: 0 0 0 2px rgba(255,107,107,.18); } 50% { box-shadow: 0 0 0 5px rgba(255,107,107,.35); } }
  #sendBtn { background: var(--accent); border-color: var(--accent); color: #0b1220; }
  #sendBtn:hover { background: #7bb8ff; border-color: #7bb8ff; }
  #sendBtn svg { width: 20px; height: 20px; stroke-width: 2.4; }
  #sendBtn:disabled { opacity: .55; }
  .voiceStatus { display: inline-block; margin-top: 6px; margin-left: 4px; font-size: 11px; padding: 1px 7px; border-radius: 8px; border: 1px solid var(--line); white-space: nowrap; color: var(--muted); }
  .voiceStatus.vs-listening { border-color: var(--bad); color: var(--bad); font-weight: 600; }
  .voiceStatus.vs-idle { color: var(--muted); }
  .voiceStatus.vs-unsupported, .voiceStatus.vs-denied, .voiceStatus.vs-error { border-color: var(--warn); color: var(--warn); }
  .voiceInterim { font-size: 12px; color: var(--accent); padding: 4px 8px 0; white-space: pre-wrap; word-break: break-word; }
  #attachList { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
  #attachList:empty { margin-top: 0; }
  .attachItem { border: 1px solid var(--line); border-radius: 8px; padding: 2px 8px; font-size: 12px; color: var(--muted); }
  .attachItem { display: inline-flex; align-items: center; gap: 6px; }
  .attachItem img { width: 44px; height: 44px; object-fit: cover; border-radius: 6px; border: 1px solid var(--line); }
  .attachItem button { padding: 0 4px; margin-left: 4px; }
  .attachItem .upState { color: var(--accent); white-space: nowrap; }
  .attachItem .upState.failed { color: var(--bad); }
  .attachItem progress { width: 90px; height: 10px; }
  .mattach { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 6px; }
  .mattach .mimg { margin-top: 0; max-width: min(320px, 100%); }
  #cDetails { margin-bottom: 6px; }
  #cDetails summary { cursor: pointer; color: var(--muted); font-size: 12px; margin-bottom: 6px; }
  #charCount { display: none; }
  #composerErr { color: var(--bad); font-size: 12px; min-height: 16px; margin-top: 4px; }
  @media (max-width: 760px) {
    #composer { padding: 8px 8px 6px; }
    .composerPill { border-radius: 24px; padding: 5px 6px; gap: 4px; }
    .pillIcon { width: 44px; height: 44px; min-width: 44px; }
    .composerPill textarea#cBody { font-size: 16px; padding: 10px 4px; }
  }
  #dropOverlay { position: fixed; inset: 0; z-index: 50; display: none; align-items: center; justify-content: center; background: rgba(20,30,48,.82); color: var(--fg); font-size: 20px; border: 3px dashed var(--accent); pointer-events: none; }
  #dropOverlay.on { display: flex; }
  .mimg { display: block; max-width: min(480px, 100%); max-height: 360px; margin-top: 6px; border: 1px solid var(--line); border-radius: 8px; }
  #ideasBtn.on { background: #29405e; border-color: var(--accent); }
  .ideasPane { flex: 1; overflow-y: auto; padding: 12px; }
  .ideasTop { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; flex-wrap: wrap; }
  .ideasTop h2 { margin: 0; font-size: 16px; }
  .ideaCreateFold { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; margin-bottom: 12px; }
  .ideaCreateFold summary { cursor: pointer; font-size: 12px; color: var(--muted); }
  .ideaFormGrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 6px; margin: 8px 0; }
  .ideaFormGrid input, .ideaFormGrid select, .ideaFormGrid textarea { width: 100%; }
  .ideaGroup { margin-bottom: 14px; }
  .ideaGroup h3 { font-size: 12px; color: var(--muted); margin: 0 0 6px; text-transform: uppercase; letter-spacing: .05em; }
  .ideaCard { background: var(--panel); border: 1px solid var(--line); border-left: 4px solid var(--line); border-radius: 8px; padding: 10px; margin-bottom: 8px; }
  .ideaCard.st-idea { border-left-color: #8b94a7; }
  .ideaCard.st-ready { border-left-color: var(--accent); }
  .ideaCard.st-claimed { border-left-color: var(--ok); }
  .ideaCard.st-done { border-left-color: #2f7d58; opacity: .85; }
  .ideaCard.st-dropped { border-left-color: var(--bad); opacity: .7; }
  .ideaCard .iTitle { font-weight: 700; font-size: 15px; }
  .ideaCard .iRow { margin-top: 4px; font-size: 12px; }
  .ideaCard .iText { white-space: pre-wrap; word-break: break-word; margin-top: 4px; font-size: 13px; }
  .ideaCard .iActions { display: flex; gap: 5px; flex-wrap: wrap; margin-top: 8px; align-items: center; }
  .ideaCard .iActions select { width: auto; }
  .ideaFlag { font-size: 11px; padding: 1px 6px; border-radius: 8px; border: 1px solid var(--line); }
  .ideaFlag.warn { border-color: var(--warn); color: var(--warn); }
  .ideaFlag.ok { border-color: var(--ok); color: var(--ok); }
  .ideaFlag.bad { border-color: var(--bad); color: var(--bad); }
  /* Phase E: channel state (color + text label are always shown together) */
  .chanBtn.cs-needs-decision { border-left: 4px solid var(--warn); }
  .chanBtn.cs-in-progress { border-left: 4px solid var(--accent); }
  .chanBtn.cs-unread { border-left: 4px solid #c792ff; }
  .chanBtn.cs-done { border-left: 4px solid var(--ok); }
  .chanBtn.cs-quiet { border-left: 4px solid var(--line); }
  .chanStateTag { font-size: 10px; padding: 0 5px; border-radius: 7px; border: 1px solid var(--line); margin-left: 4px; color: var(--muted); white-space: nowrap; }
  .chanStateTag.needs-decision { color: var(--warn); border-color: var(--warn); }
  .chanStateTag.in-progress { color: var(--accent); border-color: var(--accent); }
  .chanStateTag.unread { color: #c792ff; border-color: #c792ff; }
  .chanStateTag.done { color: var(--ok); border-color: var(--ok); }
  .chanStateTag.quiet { color: var(--muted); }
  .chStateBanner { font-size: 12px; padding: 2px 8px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel2); color: var(--fg); max-width: 100%; }
  .chStateBanner.cs-needs-decision { border-color: var(--warn); }
  .chStateBanner.cs-in-progress { border-color: var(--accent); }
  .chStateBanner.cs-unread { border-color: #c792ff; }
  .chStateBanner.cs-done { border-color: var(--ok); }
  #needsBtn.on { background: #29405e; border-color: var(--accent); }
  #needsBadge { border-color: var(--warn); color: var(--warn); margin-left: 3px; }
  .badge.needs-mark { border-color: var(--warn); color: var(--warn); background: rgba(255,180,84,.12); font-weight: 700; }
  #needsOnlyBtn.on { background: #29405e; border-color: var(--warn); color: var(--warn); }
  .msg.needs-highlight { outline: 2px solid var(--warn); outline-offset: 2px; animation: needsFlash 1s ease-in-out 3; }
  @keyframes needsFlash { 0%,100% { box-shadow: 0 0 0 0 rgba(255,180,84,0); } 50% { box-shadow: 0 0 0 6px rgba(255,180,84,.28); } }
  .needsPane { flex: 1; overflow-y: auto; padding: 12px; }
  .needsTop { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; flex-wrap: wrap; }
  .needsTop h2 { margin: 0; font-size: 16px; }
  .needsSection { font-size: 12px; color: var(--muted); margin: 14px 0 6px; text-transform: uppercase; letter-spacing: .05em; }
  .needsCard { background: var(--panel); border: 1px solid var(--line); border-left: 4px solid var(--line); border-radius: 8px; padding: 10px; margin-bottom: 8px; font-size: 13px; }
  .needsCard.k-approval_request { border-left-color: var(--warn); }
  .needsCard.k-ask { border-left-color: var(--accent); }
  .needsCard.k-gate { border-left-color: var(--bad); }
  .needsCard.k-stale_working, .needsCard.k-agent_stale { border-left-color: var(--bad); }
  .needsCard.k-ack_cant, .needsCard.k-discuss { border-left-color: var(--warn); }
  .needsCard.waitCard { border-left-color: var(--accent); opacity: .92; }
  .needsCard.expired { box-shadow: 0 0 0 1px var(--bad) inset; }
  .needsCard .nTitle { font-weight: 700; font-size: 14px; }
  .needsCard .nRow { margin-top: 4px; font-size: 12px; }
  .needsCard .nDetail { white-space: pre-wrap; word-break: break-word; margin-top: 4px; font-size: 12px; color: var(--muted); max-height: 96px; overflow: auto; }
  .needsCard .nActions { display: flex; gap: 5px; flex-wrap: wrap; margin-top: 8px; align-items: center; }
  .needsCard .noteInput { width: 180px; }
  .badge.gate-open { border-color: var(--warn); color: var(--warn); }
  .badge.gate-cleared { border-color: var(--ok); color: var(--ok); }
  .badge.dep-wait { border-color: var(--warn); color: var(--warn); }
  .badge.expiredTag { border-color: var(--bad); color: var(--bad); }
  .badge.kindTag { border-color: var(--accent); color: var(--accent); }
  .badge.routing-single { border-color: var(--accent); color: var(--accent); }
  .badge.routing-broadcast { border-color: var(--warn); color: var(--warn); }
  .badge.routing-none { opacity: .7; }
  .notifyOff { opacity: .55; }
  @media (max-width: 760px) { .sidebar { width: 150px; min-width: 130px; } .feedHead input { width: 120px; } }
</style>
</head>
<body>
<div id="login" hidden>
  <div class="loginBox">
    <h1>muse-bus</h1>
    <p class="muted">オーナートークンでログイン</p>
    <input id="tokenInput" type="password" placeholder="OWNER_TOKEN" autocomplete="current-password">
    <button id="loginBtn">ログイン</button>
    <div id="loginErr" class="err"></div>
  </div>
</div>
<div id="dropOverlay">ここにドロップして添付</div>
<div id="main" hidden>
  <header>
    <div class="brand"><button id="sidebarToggle" title="チャンネル欄の表示/非表示" aria-label="チャンネル欄の表示/非表示">☰<span id="sidebarPendingBadge" hidden></span></button> muse-bus <span id="pauseBadge" class="badge"></span></div>
    <div class="controls">
      <button id="needsBtn" title="要判断とWaitingを分けて表示">Needs you <span id="needsBadge" class="badge" hidden>0</span></button>
      <button id="ideasBtn">アイデア</button>
      <button id="notifyBtn" hidden>通知ON</button>
      <button id="pauseBtn">停止</button>
      <button id="logoutBtn">logout</button>
    </div>
  </header>
  <details id="agentStatusFold" class="fold agentFold">
    <summary>agentステータス <span id="agentStatusSummary"></span></summary>
    <section id="agentStatus" class="agentStatus"></section>
  </details>
  <div id="layout">
    <aside class="sidebar">
      <h3>チャンネル</h3>
      <div id="channels"></div>
      <details id="archivedFold" class="fold">
      <summary>アーカイブ済み <span id="archivedCount" class="badge">0</span></summary>
      <div id="archivedChannels"></div>
      </details>
      <div id="memberPanel"></div>
      <details id="channelCreateFold" class="fold">
      <summary>チャンネル作成</summary>
      <form id="channelCreate">
        <input id="ccId" placeholder="id (a-z0-9_-)" style="width:100%;margin-bottom:4px">
        <input id="ccTopic" placeholder="topic (任意)" style="width:100%;margin-bottom:4px">
        <select id="ccAccess" style="width:100%;margin-bottom:4px">
          <option value="invite">招待制 (invite)</option>
          <option value="open">全員参加 (open)</option>
        </select>
        <div id="ccMembers" class="muted"></div>
        <button type="submit" style="margin-top:4px">作成</button>
      </form>
      </details>
      <h3>承認待ち <span id="pendingCount" class="badge">0</span></h3>
      <div id="pendingList"></div>
    </aside>
    <main class="feedPane">
      <section id="needsPane" class="needsPane" hidden>
        <div class="needsTop"><h2>Needs you / Waiting</h2><span id="needsCounts" class="muted"></span><button id="needsRefreshBtn">更新</button></div>
        <h3 class="needsSection">Needs you（あなたの判断待ち） <span id="needsNeedsCount" class="badge">0</span></h3>
        <div id="needsList"></div>
        <h3 class="needsSection">Waiting（待機中・判断待ちではない） <span id="needsWaitingCount" class="badge">0</span></h3>
        <div id="waitingList"></div>
      </section>
      <section id="ideasPane" class="ideasPane" hidden>
        <div class="ideasTop"><h2>アイデアボード</h2><span id="ideasCounts" class="muted"></span><button id="ideaRefreshBtn">更新</button></div>
        <details id="ideaCreateFold" class="ideaCreateFold">
          <summary>アイデア登録（ownerは自動着手OK・priorityを設定可）</summary>
          <form id="ideaCreate">
            <div class="ideaFormGrid">
              <input id="ideaTitle" placeholder="タイトル (必須)" required>
              <select id="ideaPriority" title="priority (owner only)"><option value="1">priority 1</option><option value="0">priority 0</option><option value="2">priority 2 (高)</option></select>
              <input id="ideaExpected" type="number" min="0" max="100" step="0.1" value="0" placeholder="予想消費 週間枠%">
              <select id="ideaRisk"><option value="low">risk: low</option><option value="medium">risk: medium</option><option value="high">risk: high</option></select>
              <select id="ideaState"><option value="idea">state: idea</option><option value="ready">state: ready</option></select>
              <label class="muted"><input id="ideaExternal" type="checkbox" style="width:auto"> 対外・不可逆</label>
              <label class="muted"><input id="ideaAuto" type="checkbox" style="width:auto"> 自動着手OK</label>
            </div>
            <textarea id="ideaBackground" rows="2" placeholder="背景・狙い"></textarea>
            <textarea id="ideaMinimal" rows="2" placeholder="最小成果物" style="margin-top:4px"></textarea>
            <button type="submit" style="margin-top:6px">登録</button>
            <div id="ideaCreateErr" class="err"></div>
          </form>
        </details>
        <div id="ideasList"></div>
      </section>
      <div id="feedHead" class="feedHead">
        <strong id="chTitle"></strong>
        <span id="channelStateBanner" class="chStateBanner" hidden></span>
        <span id="archivedBadge" class="badge" hidden>アーカイブ中（閲覧のみ）</span>
        <button id="archiveToggleBtn" hidden>アーカイブ</button>
        <button id="exportMdBtn" title="全メッセージをMarkdownでダウンロード">export md</button>
        <button id="exportJsonBtn" title="全メッセージをJSONでダウンロード">export json</button>
        <span id="threadCtxHead" class="threadCtx"></span>
        <input id="searchInput" placeholder="全文検索 (FTS)">
        <button id="searchBtn">検索</button>
        <button id="clearSearchBtn" hidden>結果を閉じる</button>
        <button id="needsOnlyBtn" title="要判断のあるメッセージだけを表示">要判断のみ</button>
      </div>
      <div id="searchResults" hidden></div>
      <div id="feed"></div>
      <form id="composer">
        <details id="cDetails"><summary>詳細設定（type / priority / 担当 / pointer）</summary>
        <div class="crow">
          <select id="cType">
            <option value="discuss">discuss</option>
            <option value="decision">decision</option>
            <option value="task">task</option>
            <option value="notify">notify</option>
            <option value="approval_request">approval_request</option>
          </select>
          <select id="cPriority"><option value="0">P0</option><option value="1">P1</option><option value="2">P2</option></select>
          <select id="cAssignee" title="担当 (task/notify 必須)"><option value="">担当を選択</option></select>
          <select id="cTaskStatus" hidden><option value="todo">todo</option><option value="doing">doing</option><option value="done">done</option></select>
          <input id="cPointer" placeholder="pointer (任意)">
          <span id="threadCtx" class="threadCtx"></span>
        </div>
        </details>
        <div id="composerPill" class="composerPill">
          <button type="button" id="attachBtn" class="pillIcon" title="画像・PDFなどを添付 (25MBまで)" aria-label="ファイル添付"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
          <input type="file" id="cFile" multiple hidden>
          <textarea id="cBody" rows="1" placeholder="メッセージを入力 (Enter で送信、Shift+Enter で改行、画像貼り付け可)"></textarea>
          <button type="button" id="voiceBtn" class="pillIcon" title="音声入力（ブラウザ標準 Web Speech API）" aria-label="音声入力" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3M8.5 21h7"/></svg></button>
          <button type="submit" id="sendBtn" class="pillIcon sendIcon" title="送信 (Enter)" aria-label="送信" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg></button>
        </div>
        <div id="voiceInterim" class="voiceInterim" hidden></div>
        <span id="voiceStatus" class="voiceStatus" hidden></span>
        <span id="charCount" hidden>0字</span>
        <div id="attachList"></div>
        <div id="composerErr"></div>
      </form>
    </main>
  </div>
</div>
<script>
(function(){
  var state = { channels: [], agents: [], current: '', messages: [], lastSeq: 0, threadRoot: null, ws: null, paused: false, status: null, pending: [], cursors: {}, readSig: '', sending: false, loadGen: 0, ideasView: false, ideas: [], needsView: false, needs: { needs: [], waiting: [], counts: {}, by_kind: {} }, needsByMessage: {}, needsSig: '', needsOnly: false, channelStates: {}, push: {}, statusVersion: null, lastStatusFetch: 0, statusPolling: false, timersStarted: false };
  function $(id){ return document.getElementById(id); }
  function esc(s){
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function(c){
      if (c === '&') return '&amp;';
      if (c === '<') return '&lt;';
      if (c === '>') return '&gt;';
      if (c === '"') return '&quot;';
      return '&#39;';
    });
  }
  function fmtDateTime(iso){
    if (!iso) return '-';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('ja-JP', { hour12: false });
  }
  function shortId(id){ return String(id || '').slice(0, 14); }
  // Human-facing number: per-channel sequence starting at 1. m.seq is the
  // internal global backbone (cursors/acks) and is never shown.
  function dispNo(m){ return (m && m.channel_seq != null) ? m.channel_seq : (m ? m.seq : '?'); }
  function refNo(id){
    var hit = (state.messages || []).find(function(x){ return x.id === id; });
    return hit ? ('#' + dispNo(hit)) : shortId(id);
  }
  function taskRefLabel(id){
    var hit = (state.messages || []).find(function(x){ return x.id === id; });
    if (hit) {
      var body = String(hit.body || '').replace(/\s+/g, ' ').trim();
      return '#' + dispNo(hit) + (body ? (' ' + body.slice(0, 40)) : '');
    }
    return shortId(id);
  }
  // Internal agent ids stay muse-mac / muse-oppo / muse-x (tokens, hooks and
  // stored assignees depend on them); every visible label uses the real names.
  var DISPLAY_NAMES = { 'muse-mac': 'MacMuse', 'muse-oppo': 'OPPOMuse', 'muse-x': 'XMuse' };
  function displayName(id, fallback){
    if (DISPLAY_NAMES[id]) return DISPLAY_NAMES[id];
    return fallback || String(id || '');
  }
  function resolveAssignee(v){
    var t = String(v || '').trim();
    for (var id in DISPLAY_NAMES) if (DISPLAY_NAMES[id].toLowerCase() === t.toLowerCase()) return id;
    return t;
  }
  function renderFeedPreservingScroll(){
    if (!state.messages.length) return;
    var f = $('feed');
    var near = isNearBottom();
    var top = f.scrollTop;
    renderFeed();
    f.scrollTop = near ? f.scrollHeight : top;
  }
  function uuid(){
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'k-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  }
  async function api(path, opts){
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
    if (opts.body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
    var res = await fetch(path, init);
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (res.status === 401) showLogin();
    if (!res.ok || (data && data.ok === false)) {
      var msg = (data && (data.message || (data.errors && data.errors.join(', ')))) || ('HTTP ' + res.status);
      throw new Error(msg);
    }
    return data;
  }
  function showLogin(){ $('main').hidden = true; $('login').hidden = false; }
  function showMain(){ $('login').hidden = true; $('main').hidden = false; }
  function draftKey(ch){ return 'muse-bus-draft:' + ch; }
  function saveDraft(){
    if (!state.current) return;
    try {
      var v = $('cBody').value;
      if (v) localStorage.setItem(draftKey(state.current), v);
      else localStorage.removeItem(draftKey(state.current));
    } catch (e) {}
  }
  function restoreDraft(){
    var v = '';
    try { v = localStorage.getItem(draftKey(state.current)) || ''; } catch (e) {}
    $('cBody').value = v;
    updateComposerMeta();
  }
  function clearDraft(){
    try { localStorage.removeItem(draftKey(state.current)); } catch (e) {}
  }
  function updateSendVisibility(){
    var bodyEl = $('cBody');
    var hasInput = !!(bodyEl && (bodyEl.value || '').trim().length > 0) || !!(pendingFiles && pendingFiles.length > 0);
    var btn = $('sendBtn');
    if (btn) btn.hidden = !hasInput && !state.sending;
  }
  function updateComposerMeta(){
    var el = $('cBody');
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 180) + 'px';
    $('charCount').textContent = el.value.length + '字';
    updateSendVisibility();
  }
  function setComposerError(msg){ $('composerErr').textContent = msg || ''; }
  function setSending(on){
    state.sending = on;
    $('sendBtn').disabled = on || currentArchived();
    $('sendBtn').setAttribute('aria-label', on ? '送信中…' : '送信');
    $('sendBtn').title = on ? '送信中…' : '送信 (Enter)';
    $('sendBtn').classList.toggle('sending', !!on);
    $('attachBtn').disabled = on || currentArchived();
    updateSendVisibility();
    renderVoiceButton();
  }

  $('loginBtn').onclick = async function(){
    $('loginErr').textContent = '';
    try {
      await api('/api/owner/login', { method: 'POST', body: { token: $('tokenInput').value.trim() } });
      $('tokenInput').value = '';
      showMain();
      await boot();
    } catch (e) { $('loginErr').textContent = e.message; }
  };
  $('tokenInput').addEventListener('keydown', function(e){ if (e.key === 'Enter') $('loginBtn').click(); });
  $('logoutBtn').onclick = async function(){
    try { await api('/api/owner/logout', { method: 'POST' }); } catch (e) {}
    if (state.ws) { try { state.ws.onclose = null; state.ws.close(); } catch (e) {} state.ws = null; }
    if (voice.listening) abortVoiceRecognition();
    showLogin();
  };

  function applySidebar(){
    var hidden = false;
    try { hidden = localStorage.getItem('muse-bus-sidebar-hidden') === '1'; } catch (e) {}
    document.body.classList.toggle('sidebarHidden', hidden);
  }
  $('sidebarToggle').onclick = function(){
    var hidden = !document.body.classList.contains('sidebarHidden');
    document.body.classList.toggle('sidebarHidden', hidden);
    try { localStorage.setItem('muse-bus-sidebar-hidden', hidden ? '1' : '0'); } catch (e) {}
  };
  applySidebar();

  async function boot(){
    // Start polling before the first channel load: if that load fails, the
    // safety poll must still be running to recover the feed instead of
    // leaving a permanently blank pane. Stage 1 is the cheap version check;
    // /api/status only runs on version change or the 60s safety interval.
    if (!state.timersStarted) {
      state.timersStarted = true;
      setInterval(statusVersionPoll, 5000);
      setInterval(safetyPoll, 10000);
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    var ch = await api('/api/channels');
    state.channels = ch.channels || [];
    renderChannels();
    await refreshStatus();
    initNotifications();
    initVoiceInput();
    var hash = (location.hash || '').replace('#ch=', '');
    var firstActive = state.channels.find(function(c){ return !c.archived_at; });
    var initial = state.channels.some(function(c){ return c.id === hash; }) ? hash : (firstActive ? firstActive.id : (state.channels[0] ? state.channels[0].id : ''));
    if (initial) { try { await selectChannel(initial); } catch (e) {} }
  }

  function currentChannel(){
    for (var i = 0; i < state.channels.length; i++) if (state.channels[i].id === state.current) return state.channels[i];
    return null;
  }
  function agentOptions(selected, exclude){
    return state.agents.filter(function(a){ return !(exclude || []).includes(a.id); }).map(function(a){
      return '<option value="' + esc(a.id) + '"' + (a.id === selected ? ' selected' : '') + '>' + esc(a.name || a.id) + '</option>';
    }).join('');
  }
  function isArchivedChannel(c){ return !!(c && c.archived_at); }
  function currentArchived(){ return isArchivedChannel(currentChannel()); }
  function channelStateFor(c){
    return (c && state.channelStates[c.id]) || null;
  }
  function channelButton(c){
    var label = (c.name || c.id) + (c.access === 'invite' ? ' 🔒' : '') + (isArchivedChannel(c) ? ' (アーカイブ済み)' : '');
    var st = channelStateFor(c);
    var tag = '';
    if (st) {
      var badgeTxt = st.badge > 0 ? ' ' + st.badge : '';
      tag = ' <span class="chanStateTag ' + esc(st.css_class) + '">' + esc(st.label + badgeTxt) + '</span>';
    }
    var cls = 'chanBtn' + (c.id === state.current ? ' active' : '') + (isArchivedChannel(c) ? ' archived' : '') + (st ? ' cs-' + st.css_class : '');
    return '<button class="' + cls + '" data-channel="' + esc(c.id) + '">' + esc(label) + tag + '</button>';
  }
  function renderChannelStateBanner(){
    var banner = $('channelStateBanner');
    if (!banner) return;
    var c = currentChannel();
    var st = c ? channelStateFor(c) : null;
    if (!st || state.ideasView || state.needsView) { banner.hidden = true; banner.innerHTML = ''; return; }
    banner.hidden = false;
    banner.className = 'chStateBanner cs-' + st.css_class;
    var who = (st.waiting_on && st.waiting_on.length) ? ('待ち: ' + st.waiting_on.join(', ') + ' — ') : '';
    banner.innerHTML = '<span class="chanStateTag ' + esc(st.css_class) + '">' + esc(st.label) + (st.badge > 0 ? ' ' + esc(String(st.badge)) : '') + '</span> ' + esc(who + st.summary);
  }
  function renderChannels(){
    // Archived channels live in their own collapsed fold below the active
    // list; the fold element itself is static HTML so its open state
    // survives the 5s status re-render.
    var active = state.channels.filter(function(c){ return !isArchivedChannel(c); });
    var archived = state.channels.filter(isArchivedChannel);
    $('channels').innerHTML = active.map(channelButton).join('');
    $('archivedChannels').innerHTML = archived.length ? archived.map(channelButton).join('') : '<div class="muted">なし</div>';
    $('archivedCount').textContent = String(archived.length);
    renderMemberPanel();
    renderArchiveControls();
    renderChannelStateBanner();
  }
  function renderArchiveControls(){
    var c = currentChannel();
    var archived = isArchivedChannel(c);
    $('archivedBadge').hidden = !archived;
    var toggle = $('archiveToggleBtn');
    // general / decisions can never be archived (server also refuses).
    toggle.hidden = !c || c.id === 'general' || c.id === 'decisions';
    toggle.textContent = archived ? '復元' : 'アーカイブ';
    $('exportMdBtn').hidden = !c;
    $('exportJsonBtn').hidden = !c;
    // Archived = read-only: composer disabled until unarchived.
    $('cBody').disabled = archived;
    $('cBody').placeholder = archived
      ? 'アーカイブ中（閲覧のみ。復元すると投稿できます）'
      : 'メッセージを入力 (Enter で送信、Shift+Enter で改行、画像貼り付け可)';
    $('sendBtn').disabled = archived || state.sending;
    $('attachBtn').disabled = archived || state.sending;
    if (archived && voice.listening) abortVoiceRecognition();
    renderVoiceButton();
    updateSendVisibility();
  }
  $('archiveToggleBtn').onclick = async function(){
    var c = currentChannel();
    if (!c) return;
    var archived = isArchivedChannel(c);
    var msg = archived
      ? ('#' + c.id + ' を復元する？（投稿・ack・起床が再開）')
      : ('#' + c.id + ' をアーカイブする？（閲覧とexportのみ可、投稿・ack・起床は停止）');
    if (!window.confirm(msg)) return;
    try {
      await api('/api/channels/' + encodeURIComponent(c.id) + (archived ? '/unarchive' : '/archive'), { method: 'POST' });
      await refreshChannels();
      await refreshStatus();
      renderFeed();
    } catch (e) { window.alert(e.message); }
  };
  function downloadExport(format){
    if (!state.current) return;
    window.location.href = '/api/channels/' + encodeURIComponent(state.current) + '/export?format=' + format;
  }
  $('exportMdBtn').onclick = function(){ downloadExport('md'); };
  $('exportJsonBtn').onclick = function(){ downloadExport('json'); };
  function renderMemberPanel(){
    var c = currentChannel();
    var el = $('memberPanel');
    if (!c || c.access !== 'invite') { el.innerHTML = ''; return; }
    var members = c.members || [];
    var html = '<h3>メンバー (招待制)</h3>';
    if (!members.length) html += '<div class="muted">メンバーなし</div>';
    members.forEach(function(m){
      html += '<div class="muted" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:2px"><span>' + esc(m) + (c.created_by === m ? ' (作成者)' : '') + '</span>' +
        '<button data-action="memberRemove" data-agent="' + esc(m) + '">除外</button></div>';
    });
    html += '<div style="display:flex;gap:4px;margin-top:4px"><select id="memberAddSel" style="flex:1">' + agentOptions('', members) + '</select>' +
      '<button data-action="memberAdd">招待</button></div>';
    el.innerHTML = html;
  }
  function renderChannelCreateMembers(){
    var invite = $('ccAccess').value === 'invite';
    $('ccMembers').innerHTML = invite
      ? state.agents.map(function(a){
          return '<label style="display:block"><input type="checkbox" class="ccMember" value="' + esc(a.id) + '"> ' + esc(a.name || a.id) + '</label>';
        }).join('')
      : '<span>全員参加のためメンバー指定なし</span>';
  }
  $('ccAccess').addEventListener('change', renderChannelCreateMembers);
  $('channelCreate').addEventListener('submit', async function(ev){
    ev.preventDefault();
    var members = Array.prototype.map.call(document.querySelectorAll('.ccMember:checked'), function(x){ return x.value; });
    try {
      var res = await api('/api/channels', { method: 'POST', body: {
        id: $('ccId').value.trim(), topic: $('ccTopic').value.trim(),
        access: $('ccAccess').value, members: members
      }});
      $('ccId').value = ''; $('ccTopic').value = '';
      await refreshChannels();
      if (res.channel && res.channel.id) await selectChannel(res.channel.id);
    } catch (e) { window.alert(e.message); }
  });
  async function refreshChannels(){
    var ch = await api('/api/channels');
    state.channels = ch.channels || [];
    renderChannels();
  }
  $('memberPanel').addEventListener('click', async function(ev){
    var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-action]') : null;
    if (!btn || !state.current) return;
    try {
      if (btn.getAttribute('data-action') === 'memberAdd') {
        var sel = $('memberAddSel');
        if (!sel || !sel.value) return;
        await api('/api/channels/' + encodeURIComponent(state.current) + '/members', { method: 'POST', body: { agent_id: sel.value } });
      } else if (btn.getAttribute('data-action') === 'memberRemove') {
        if (!window.confirm(btn.getAttribute('data-agent') + ' を除外する？')) return;
        await api('/api/channels/' + encodeURIComponent(state.current) + '/members/' + encodeURIComponent(btn.getAttribute('data-agent')), { method: 'DELETE' });
      } else return;
      await refreshChannels();
      await refreshStatus();
    } catch (e) { window.alert(e.message); }
  });
  function onChannelListClick(ev){
    var b = ev.target.closest ? ev.target.closest('button[data-channel]') : null;
    if (b) selectChannel(b.getAttribute('data-channel'));
  }
  $('channels').addEventListener('click', onChannelListClick);
  $('archivedChannels').addEventListener('click', onChannelListClick);

  async function selectChannel(id){
    exitIdeasView();
    if (voice.listening) abortVoiceRecognition();
    if (state.current && state.current !== id) saveDraft();
    state.loadGen++;
    state.current = id;
    if (state.needsOnly) { state.needsOnly = false; renderNeedsOnlyButton(); }
    state.threadRoot = null;
    state.messages = [];
    state.lastSeq = 0;
    location.hash = 'ch=' + id;
    renderChannels();
    renderThreadCtx();
    $('chTitle').textContent = '#' + id;
    var gen = state.loadGen;
    await loadTail(id);
    if (gen !== state.loadGen) return;
    connectWs();
    restoreDraft();
    setComposerError('');
    $('cBody').focus();
  }
  async function loadTail(ch){
    var gen = state.loadGen;
    state.messages = [];
    state.lastSeq = 0;
    var data = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        data = await api('/api/messages?channel=' + encodeURIComponent(ch) + '&tail=1&limit=150');
        break;
      } catch (e) {
        if (gen !== state.loadGen || ch !== state.current) return;
        if (attempt === 2) {
          // Never leave a silent black pane: say what happened; the safety
          // poll keeps retrying in the background.
          $('feed').innerHTML = '<div class="muted">読み込み失敗: ' + esc(e.message) + '（自動で再試行します）</div>';
          return;
        }
        await new Promise(function(r){ setTimeout(r, 1000 * (attempt + 1)); });
        if (gen !== state.loadGen || ch !== state.current) return;
      }
    }
    // A newer channel/thread selection superseded this load while it was in
    // flight; applying it would paint the old channel under the new title.
    if (gen !== state.loadGen || ch !== state.current) return;
    (data.messages || []).forEach(upsertState);
    renderFeed();
    scrollBottom();
    // Owner read cursor: mark the opened channel read so channel-state unread
    // clears on the next status refresh (best effort, UI only).
    if (state.lastSeq > 0) {
      api('/api/channels/' + encodeURIComponent(ch) + '/read', { method: 'POST', body: { last_seq: state.lastSeq } })
        .catch(function(){});
    }
  }
  async function openThread(rootId){
    var gen = ++state.loadGen;
    state.threadRoot = rootId;
    renderThreadCtx();
    var data = await api('/api/messages?thread=' + encodeURIComponent(rootId));
    if (gen !== state.loadGen || rootId !== state.threadRoot) return;
    state.messages = [];
    state.lastSeq = 0;
    (data.messages || []).forEach(upsertState);
    renderFeed();
    scrollBottom();
  }
  async function reloadCurrent(){
    if (!state.current) return;
    if (state.threadRoot) await openThread(state.threadRoot);
    else await loadTail(state.current);
  }

  function connectWs(){
    if (state.ws) { try { state.ws.onclose = null; state.ws.close(); } catch (e) {} state.ws = null; }
    if (!state.current) return;
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    var ws;
    try { ws = new WebSocket(proto + '//' + location.host + '/api/ws?channel=' + encodeURIComponent(state.current)); } catch (e) { return; }
    state.ws = ws;
    ws.onmessage = function(ev){
      var p;
      try { p = JSON.parse(ev.data); } catch (e) { return; }
      if (!p) return;
      if (p.kind === 'message' || p.kind === 'message_update') {
        if (p.message) onLiveMessage(p.message);
      } else if (p.kind === 'read') {
        // Instant read receipt: cursor advance pushed over the same WebSocket.
        if (p.agent_id && p.channel_id && typeof p.last_seq === 'number') {
          if (!state.cursors[p.agent_id]) state.cursors[p.agent_id] = {};
          var prev = state.cursors[p.agent_id][p.channel_id] || 0;
          if (p.last_seq > prev) {
            state.cursors[p.agent_id][p.channel_id] = p.last_seq;
            state.readSig = JSON.stringify(state.cursors);
            renderFeedPreservingScroll();
          }
        }
      } else if (p.kind === 'delete') {
        state.messages = state.messages.filter(function(m){ return m.id !== p.id && m.thread_id !== p.id; });
        renderFeed();
      } else if (p.kind === 'channel_archive') {
        refreshChannels();
        renderFeed();
      } else if (p.kind === 'control') {
        state.paused = !!p.paused;
        renderPause();
      }
    };
    ws.onclose = function(){
      if (state.ws === ws) {
        state.ws = null;
        setTimeout(function(){ if (state.current) connectWs(); }, 3000);
      }
    };
    ws.onerror = function(){ try { ws.close(); } catch (e) {} };
  }
  function onLiveMessage(msg){
    if (!state.current || msg.channel_id !== state.current) return;
    if (state.threadRoot && msg.id !== state.threadRoot && msg.thread_id !== state.threadRoot) return;
    var near = isNearBottom();
    upsertState(msg);
    renderFeed();
    if (near) scrollBottom();
  }
  async function safetyPoll(){
    if (document.hidden) return;
    if (!state.current || !state.status) return;
    var gen = state.loadGen;
    var ch = state.current;
    var root = state.threadRoot;
    try {
      if (root) {
        // Thread safety poll is incremental (after_seq) instead of refetching
        // the whole thread; live updates also arrive via WebSocket push.
        var after = state.lastSeq || 0;
        var t = await api('/api/messages?thread=' + encodeURIComponent(root) + (after ? '&after_seq=' + after : ''));
        if (gen !== state.loadGen || ch !== state.current || root !== state.threadRoot) return;
        var tms = t.messages || [];
        if (tms.length) { tms.forEach(upsertState); renderFeed(); }
      } else if (!state.messages.length) {
        // Feed never loaded (first load failed): reload the tail.
        await loadTail(ch);
      } else {
        var d = await api('/api/messages?channel=' + encodeURIComponent(ch) + '&after_seq=' + state.lastSeq + '&limit=200');
        if (gen !== state.loadGen || ch !== state.current || state.threadRoot) return;
        var ms = d.messages || [];
        if (ms.length) { ms.forEach(upsertState); renderFeed(); }
      }
    } catch (e) {}
  }

  function upsertState(msg){
    if (!msg || !msg.id) return;
    // Never let another channel's message into the visible feed, whatever
    // async path delivered it (stale load, poll, or live push).
    if (state.current && msg.channel_id && msg.channel_id !== state.current) return;
    var found = false;
    for (var i = 0; i < state.messages.length; i++) {
      if (state.messages[i].id === msg.id) {
        var merged = Object.assign({}, state.messages[i], msg);
        if (!msg.acks) merged.acks = state.messages[i].acks || [];
        state.messages[i] = merged;
        found = true;
        break;
      }
    }
    if (!found) state.messages.push(msg);
    state.messages.sort(function(a, b){ return a.seq - b.seq; });
    if (msg.seq > state.lastSeq) state.lastSeq = msg.seq;
  }
  function isNearBottom(){ var f = $('feed'); return (f.scrollHeight - f.scrollTop - f.clientHeight) < 120; }
  function scrollBottom(){ var f = $('feed'); f.scrollTop = f.scrollHeight; }
  function renderFeed(){
    var list = state.messages;
    if (state.needsOnly) {
      list = state.messages.filter(function(m){ return needsForMessage(m.id).length > 0; });
    }
    $('feed').innerHTML = list.length
      ? list.map(renderMessage).join('')
      : '<div class="muted">' + (state.needsOnly ? '要判断のメッセージなし' : 'メッセージなし') + '</div>';
  }
  function needsForMessage(id){
    return (id && state.needsByMessage && state.needsByMessage[id]) || [];
  }
  function needsBadgeHtml(m){
    var list = needsForMessage(m.id);
    if (!list.length) return '';
    var seen = {};
    var labels = [];
    list.forEach(function(n){
      var label = NEEDS_KIND_LABELS[n.kind] || n.kind;
      if (!seen[label]) { seen[label] = 1; labels.push(label); }
    });
    var keys = list.map(function(n){ return n.item_key; }).join(', ');
    return ' <span class="badge needs-mark" data-needs-mark="' + esc(keys) + '" title="Needs you: ' + esc(keys) + '">要判断: ' + esc(labels.join(' / ')) + '</span>';
  }
  function renderNeedsOnlyButton(){
    var b = $('needsOnlyBtn');
    if (!b) return;
    b.classList.toggle('on', !!state.needsOnly);
    b.textContent = state.needsOnly ? '要判断のみ ON' : '要判断のみ';
    b.title = '要判断のあるメッセージだけを表示（現在のフィード/スレッド）';
  }
  $('needsOnlyBtn').onclick = function(){
    state.needsOnly = !state.needsOnly;
    renderNeedsOnlyButton();
    renderFeed();
  };
  // LINE-style read receipts: an agent has read a message when its channel
  // cursor (last_read_seq from /api/status) reached the message seq, or it
  // acked the message. Sender is excluded.
  function renderReads(m){
    var chan = null;
    state.channels.forEach(function(c){ if (c.id === m.channel_id) chan = c; });
    var agents = ((state.status && state.status.agents) || []).filter(function(a){
      if (a.role !== 'muse' || a.revoked_at || a.id === m.sender_id) return false;
      if (chan && chan.access === 'invite') return (chan.members || []).includes(a.id);
      return true;
    });
    if (!agents.length) return '';
    var acked = {};
    (m.acks || []).forEach(function(a){ acked[a.agent_id] = true; });
    var readCount = 0;
    var chips = agents.map(function(a){
      var cur = (state.cursors[a.id] || {})[m.channel_id];
      var read = acked[a.id] || (typeof cur === 'number' && cur >= m.seq);
      if (read) readCount++;
      return '<span class="read ' + (read ? 'yes' : 'no') + '">' + esc(displayName(a.id, a.name)) + (read ? ' 既読' : ' 未読') + '</span>';
    }).join(' ');
    var all = readCount === agents.length;
    var label = all ? '全員既読' : ('既読 ' + readCount + '/' + agents.length);
    return '<div class="reads"><span class="rlabel' + (all ? ' all' : '') + '">' + label + '</span>' + chips + '</div>';
  }
  var SENDER_COLORS = { 'owner': '#ffb454', 'muse-mac': '#5aa9ff', 'muse-oppo': '#43c78b', 'muse-x': '#c792ff' };
  var SENDER_PALETTE = ['#ff7bd5', '#7f8cff', '#4fd8d0', '#f2e06b', '#ff8a7a', '#9be15d'];
  function senderColor(id){
    if (SENDER_COLORS[id]) return SENDER_COLORS[id];
    var s = String(id || ''), n = 0;
    for (var i = 0; i < s.length; i++) n = (n * 31 + s.charCodeAt(i)) >>> 0;
    return SENDER_PALETTE[n % SENDER_PALETTE.length];
  }
  function routingBadge(m){
    var r = m.routing;
    if (!r || !r.mode) return '';
    var label, cls;
    if (r.mode === 'single') {
      if (r.target && r.target === m.sender_id) {
        label = '誰も起こさない（宛先=送信者 ' + displayName(r.target) + '）';
        cls = 'routing-none';
      } else {
        label = '→ ' + displayName(r.target || '');
        cls = 'routing-single';
      }
    }
    else if (r.mode === 'broadcast') { label = '全員起床'; cls = 'routing-broadcast'; }
    else if (r.mode === 'none') { label = '誰も起こさない'; cls = 'routing-none'; }
    else return '';
    var reason = r.fallback_reason ? String(r.fallback_reason) : '';
    if (reason) label += ' (' + reason + ')';
    var title = 'ルーティング: ' + r.mode + (r.target ? ' → ' + r.target : '') + (reason ? ' / fallback: ' + reason : '') + (r.escalate_at ? ' / エスカレーション ' + fmtDateTime(r.escalate_at) : '');
    return '<span class="badge ' + cls + '" title="' + esc(title) + '">' + esc(label) + '</span>';
  }
  function renderMessage(m){
    var h = '<div class="msg t-' + esc(m.type) + '" style="--sender:' + senderColor(m.sender_id) + '" data-msg-id="' + esc(m.id) + '">';
    h += '<div class="mhead"><span class="seq">#' + dispNo(m) + '</span><span class="badge">' + esc(m.type) + '</span>';
    if (m.priority > 0) h += '<span class="badge prio p' + m.priority + '">P' + m.priority + '</span>';
    h += routingBadge(m);
    h += needsBadgeHtml(m);
    h += '<span class="sender">' + esc(displayName(m.sender_id)) + '</span><span>' + esc(fmtDateTime(m.created_at)) + '</span>';
    if (m.thread_id) h += '<span class="badge">thread ' + esc(refNo(m.thread_id)) + '</span>';
    h += '</div>';
    if (m.body) h += '<div class="mbody">' + esc(m.body) + '</div>';
    var details = [];
    if (m.type === 'task' && m.assignee_id) details.push('担当: <b>' + esc(m.assignee_id) + '</b> (担当だけworking/状態変更可)');
    else if (m.assignee_id) details.push('宛先: ' + esc(displayName(m.assignee_id)));
    if (m.type === 'task') details.push('状態: <b>' + esc(m.task_status || 'todo') + '</b>');
    if (m.type === 'task' && Array.isArray(m.blocked_by) && m.blocked_by.length) {
      var depTxt = m.blocked_by.map(function(id){ return esc(taskRefLabel(id)); }).join(' / ');
      details.push('依存: ' + depTxt + (m.blocked ? ' <span class="badge dep-wait">Waiting: 依存待ち</span>' : ' (依存先done)'));
    }
    if (m.pointer) details.push('pointer: <code>' + esc(m.pointer) + '</code>');
    if (m.meta && m.meta.kind) details.push('kind: ' + esc(m.meta.kind));
    if (m.type === 'artifact' && m.meta && m.meta.name && m.meta.version && m.meta.filename && m.meta.r2_key) {
      var artVer = Number(m.meta.version);
      if (isFinite(artVer)) {
        var href = '/api/artifacts/' + encodeURIComponent(m.channel_id) + '/' + encodeURIComponent(m.meta.name) + '/v' + encodeURIComponent(String(Math.trunc(artVer))) + '/' + encodeURIComponent(m.meta.filename);
        details.push('artifact: <a href="' + href + '" target="_blank">' + esc(m.meta.name) + ' v' + esc(artVer) + ' / ' + esc(m.meta.filename) + '</a> sha256:' + esc(String(m.meta.sha256 || '').slice(0, 12)) + ' (' + esc(m.meta.size || '?') + 'B)');
        if (/\\.(png|jpe?g|gif|webp)$/i.test(String(m.meta.filename))) {
          details.push('<a href="' + href + '" target="_blank"><img class="mimg" src="' + href + '" alt="' + esc(m.meta.filename) + '"></a>');
        }
      }
    }
    var atts = Array.isArray(m.attachments) ? m.attachments : [];
    if (atts.length) {
      h += '<div class="mattach">' + atts.map(function(a){
        var href = '/api/artifacts/' + encodeURIComponent(m.channel_id) + '/' + encodeURIComponent(a.name)
          + '/v' + encodeURIComponent(String(Math.trunc(Number(a.version)))) + '/' + encodeURIComponent(a.filename);
        var label = esc(a.filename) + ' (' + esc(a.size || '?') + 'B)';
        if (/\\.(png|jpe?g|gif|webp)$/i.test(String(a.filename))) {
          return '<a href="' + href + '" target="_blank"><img class="mimg" src="' + href + '" alt="' + esc(a.filename) + '"></a>';
        }
        return '<a href="' + href + '" target="_blank">' + label + '</a>';
      }).join('') + '</div>';
      details.push('添付 ' + atts.length + '件');
    }
    if (details.length) h += '<div class="mdetails">' + details.join(' · ') + '</div>';
    if (m.type === 'approval_request') {
      h += '<div class="approval">承認: <span class="badge appr-' + esc(m.approval_status || 'pending') + '">' + esc(m.approval_status || 'pending') + '</span>';
      if (m.approval_decided_by) h += ' by ' + esc(displayName(m.approval_decided_by)) + ' @ ' + esc(fmtDateTime(m.approval_decided_at)) + (m.approval_note ? ' — ' + esc(m.approval_note) : '');
      if (m.approval_status === 'pending' && !currentArchived()) {
        h += ' <input class="noteInput" data-note-for="' + esc(m.id) + '" placeholder="note (任意)">';
        h += ' <button data-action="approve" data-id="' + esc(m.id) + '">承認</button> <button data-action="deny" class="danger" data-id="' + esc(m.id) + '">拒否</button>';
      }
      h += '</div>';
    }
    if (m.gate && m.gate.status === 'open') {
      h += '<div class="mdetails"><span class="badge gate-open">GATE: blocked</span> ' + esc(m.gate.reason || '') + ' — ownerのdecision記録で解除</div>';
    } else if (m.gate && m.gate.status === 'cleared') {
      h += '<div class="mdetails"><span class="badge gate-cleared">GATE解除済</span>' + (m.gate.decision_id ? ' decision ' + esc(refNo(m.gate.decision_id)) : '') + '</div>';
    }
    if (m.type === 'task' && m.blocked) {
      var deps = Array.isArray(m.blocked_by) ? m.blocked_by : [];
      var depLabels = deps.length ? deps.map(function(id){ return esc(taskRefLabel(id)); }).join(' / ') : '(none)';
      h += '<div class="mdetails"><span class="badge dep-wait">DEPENDENCY WAIT</span> 依存待ち: ' + depLabels + ' がdoneになるまでdispatchしません（Waiting）</div>';
    }
    if (m.meta && m.meta.copied) h += '<div class="copied">写した印: <code>' + esc(m.meta.copied.ref) + '</code> by ' + esc(displayName(m.meta.copied.by)) + ' @ ' + esc(fmtDateTime(m.meta.copied.at)) + '</div>';
    if (m.meta && m.meta.promoted_to) h += '<div class="copied">decisionへ昇格済: <code>' + esc(refNo(m.meta.promoted_to)) + '</code></div>';
    if (m.meta && m.meta.source_id) h += '<div class="copied">source: <code>' + esc(refNo(m.meta.source_id)) + '</code></div>';
    var acks = m.acks || [];
    if (acks.length) {
      h += '<div class="acks">' + acks.map(function(a){
        return '<span class="ack ack-' + esc(a.state) + '">' + esc(displayName(a.agent_id)) + ': ' + esc(a.state) + (a.note ? ' — ' + esc(a.note) : '') + '</span>';
      }).join(' ') + '</div>';
    }
    h += renderReads(m);
    h += '<div class="mact">';
    if (!currentArchived()) h += '<button data-action="reply" data-root="' + esc(m.thread_id || m.id) + '">返信</button> ';
    h += '<button data-action="thread" data-root="' + esc(m.thread_id || m.id) + '">スレッド表示</button> ';
    if (currentArchived()) { h += '</div></div>'; return h; }
    if (m.type === 'task') {
      ['todo', 'doing', 'done'].forEach(function(s){
        h += '<button data-action="task" data-id="' + esc(m.id) + '" data-status="' + s + '"' + (m.task_status === s ? ' class="on"' : '') + '>' + s + '</button> ';
      });
      h += '<select data-assign-for="' + esc(m.id) + '">' + agentOptions(m.assignee_id || '', []) + '</select> ';
      h += '<button data-action="assign" data-id="' + esc(m.id) + '">担当変更</button> ';
      if (!(m.gate && m.gate.status === 'open')) h += '<button data-action="gate" data-id="' + esc(m.id) + '" title="ownerのdecision記録までタスク実行をblock">gate設定</button> ';
    }
    if (m.type !== 'decision' && !(m.meta && m.meta.promoted_to)) h += '<button data-action="promote" data-id="' + esc(m.id) + '">decision昇格</button> ';
    if (m.type === 'decision' && !(m.meta && m.meta.copied)) h += '<button data-action="copied" data-id="' + esc(m.id) + '">写した印</button> ';
    h += '<button data-action="delete" class="danger" data-id="' + esc(m.id) + '">削除</button>';
    h += '</div></div>';
    return h;
  }
  function renderThreadCtx(){
    var label = state.threadRoot ? ('thread ' + refNo(state.threadRoot)) : '';
    $('threadCtx').innerHTML = state.threadRoot ? ('<span>' + esc(label) + '</span> <button type="button" data-action="clearThread">解除</button>') : '';
    $('threadCtxHead').innerHTML = state.threadRoot ? ('<span>スレッド表示中: ' + esc(label) + '</span> <button type="button" data-action="clearThread">全表示に戻る</button>') : '';
  }

  function highlightMessage(msgId){
    if (!msgId) return false;
    var nodes = document.querySelectorAll('#feed .msg');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.getAttribute && el.getAttribute('data-msg-id') === msgId) {
        el.classList.add('needs-highlight');
        if (el.scrollIntoView) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        setTimeout(function(){ el.classList.remove('needs-highlight'); }, 4000);
        return true;
      }
    }
    return false;
  }
  async function handleActionClick(ev){
    var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-action]') : null;
    if (!btn) return;
    var action = btn.getAttribute('data-action');
    var id = btn.getAttribute('data-id');
    try {
      if (action === 'reply') {
        state.threadRoot = btn.getAttribute('data-root');
        renderThreadCtx();
        $('cBody').focus();
      } else if (action === 'thread') {
        await openThread(btn.getAttribute('data-root'));
      } else if (action === 'clearThread') {
        state.threadRoot = null;
        renderThreadCtx();
        await reloadCurrent();
      } else if (action === 'approve' || action === 'deny') {
        var noteEl = document.querySelector('.noteInput[data-note-for="' + id + '"]');
        await api('/api/approvals/' + encodeURIComponent(id) + '/decision', {
          method: 'POST',
          body: { decision: action === 'approve' ? 'approved' : 'denied', note: noteEl ? noteEl.value : '' }
        });
        await refreshStatus();
        if (state.needsView) await loadNeeds(); else await reloadCurrent();
      } else if (action === 'gate') {
        var gateReason = window.prompt('gate理由（任意・ownerのdecision記録まで実行をblock）', '');
        if (gateReason === null) return;
        await api('/api/messages/' + encodeURIComponent(id) + '/gate', { method: 'POST', body: gateReason.trim() ? { reason: gateReason.trim() } : {} });
        await refreshStatus();
        if (state.needsView) await loadNeeds(); else await reloadCurrent();
      } else if (action === 'task') {
        await api('/api/messages/' + encodeURIComponent(id) + '/task', { method: 'POST', body: { status: btn.getAttribute('data-status') } });
      } else if (action === 'assign') {
        var assignSel = document.querySelector('select[data-assign-for="' + id + '"]');
        if (!assignSel || !assignSel.value) return;
        await api('/api/messages/' + encodeURIComponent(id) + '/assign', { method: 'POST', body: { assignee_id: assignSel.value } });
        await reloadCurrent();
      } else if (action === 'promote') {
        var bodyText = window.prompt('decision 1行（空なら元本文を自動採用）', '');
        if (bodyText === null) return;
        await api('/api/messages/' + encodeURIComponent(id) + '/promote', { method: 'POST', body: bodyText.trim() ? { body: bodyText.trim() } : {} });
        await refreshStatus();
        if (state.needsView) await loadNeeds();
      } else if (action === 'copied') {
        var ref = window.prompt('写した印 ref（例: muse-brain@<commit>:<path>#L12）', '');
        if (!ref) return;
        await api('/api/messages/' + encodeURIComponent(id) + '/copied', { method: 'POST', body: { ref: ref.trim() } });
      } else if (action === 'delete') {
        if (!window.confirm('tombstone 削除する？')) return;
        await api('/api/messages/' + encodeURIComponent(id), { method: 'DELETE' });
      } else if (action === 'jump') {
        var ch = btn.getAttribute('data-channel');
        var root = btn.getAttribute('data-root');
        var jumpMsgId = btn.getAttribute('data-msg') || '';
        if (ch && ch !== state.current) await selectChannel(ch);
        if (root) await openThread(root);
        if (jumpMsgId) highlightMessage(jumpMsgId);
      }
    } catch (e) { window.alert(e.message); }
  }
  $('feed').addEventListener('click', handleActionClick);
  $('pendingList').addEventListener('click', handleActionClick);
  $('searchResults').addEventListener('click', handleActionClick);
  $('needsPane').addEventListener('click', handleActionClick);
  $('threadCtx').addEventListener('click', handleActionClick);
  $('threadCtxHead').addEventListener('click', handleActionClick);

  function closePanes(){
    state.ideasView = false;
    state.needsView = false;
    $('ideasPane').hidden = true;
    $('needsPane').hidden = true;
    $('feedHead').hidden = false;
    $('feed').hidden = false;
    $('composer').hidden = false;
    $('ideasBtn').classList.remove('on');
    $('needsBtn').classList.remove('on');
    renderChannelStateBanner();
  }
  function exitIdeasView(){ closePanes(); }
  async function enterIdeasView(){
    closePanes();
    state.ideasView = true;
    $('ideasPane').hidden = false;
    $('feedHead').hidden = true;
    $('feed').hidden = true;
    $('composer').hidden = true;
    $('searchResults').hidden = true;
    $('ideasBtn').classList.add('on');
    await loadIdeas();
  }
  async function enterNeedsView(){
    closePanes();
    state.needsView = true;
    $('needsPane').hidden = false;
    $('feedHead').hidden = true;
    $('feed').hidden = true;
    $('composer').hidden = true;
    $('searchResults').hidden = true;
    $('needsBtn').classList.add('on');
    await loadNeeds();
  }
  $('ideasBtn').onclick = function(){ enterIdeasView(); };
  $('needsBtn').onclick = function(){ if (state.needsView) closePanes(); else enterNeedsView(); };
  $('needsRefreshBtn').onclick = function(){ loadNeeds(); };
  var NEEDS_KIND_LABELS = { approval_request: '承認依頼', ask: '質問(ask)', discuss: 'discuss返答', ack_cant: '実行不可', stale_working: '無更新working', agent_stale: '応答なし', gate: 'gate（decision待ち）' };
  function needsJumpHtml(item){
    if (!item.channel_id) return '';
    var root = item.root_id || item.thread_id || item.message_id;
    return '<button data-action="jump" data-channel="' + esc(item.channel_id) + '" data-root="' + esc(root) + '" data-msg="' + esc(item.message_id || '') + '">開く</button>';
  }
  function renderNeedsCard(item){
    var h = '<div class="needsCard k-' + esc(item.kind) + (item.expired ? ' expired' : '') + '" data-item-key="' + esc(item.item_key) + '">';
    h += '<div class="nTitle">' + esc(item.title || item.kind) + ' <span class="badge kindTag">' + esc(NEEDS_KIND_LABELS[item.kind] || item.kind) + '</span>';
    if (item.expired) h += ' <span class="badge expiredTag">期限切れ/超過</span>';
    if (item.read) h += ' <span class="badge">既読</span>';
    h += '</div>';
    h += '<div class="nRow muted">待ち: <b>' + esc(displayName(item.waiting_on, item.waiting_on)) + '</b> · [' + esc(item.channel_id || '-') + ']' + (item.seq ? ' #' + esc(String(item.seq)) : '') + (item.deadline ? ' · 期限 ' + esc(fmtDateTime(item.deadline)) : '') + '</div>';
    h += '<div class="nRow">判断: ' + esc(item.decision || '') + '</div>';
    if (item.detail) h += '<div class="nDetail">' + esc(item.detail) + '</div>';
    h += '<div class="nActions">';
    if (item.kind === 'approval_request') {
      h += '<input class="noteInput" data-note-for="' + esc(item.message_id) + '" placeholder="note (拒否は必須)">';
      h += ' <button data-action="approve" data-id="' + esc(item.message_id) + '">承認</button>';
      h += ' <button data-action="deny" class="danger" data-id="' + esc(item.message_id) + '">拒否</button>';
    } else if (item.kind === 'ask') {
      (item.options || []).forEach(function(o){
        if (typeof o.option_index === 'number') h += '<button data-needs-answer="' + esc(String(o.option_index)) + '" data-id="' + esc(item.message_id) + '">' + esc(o.label || o.option) + '</button> ';
      });
      if (!(item.options || []).length) h += '<button data-action="jump" data-channel="' + esc(item.channel_id) + '" data-root="' + esc(item.root_id || item.message_id) + '" data-msg="' + esc(item.message_id || '') + '">開いて回答</button> ';
    } else if (item.kind === 'gate') {
      h += '<button data-action="promote" data-id="' + esc(item.message_id) + '" title="owner decisionでgate解除">decision記録（owner）</button> ';
      h += '<span class="muted">※ decision記録のみで解除（解決ボタンなし）</span>';
    } else {
      h += '<button data-needs-resolve="' + esc(item.item_key) + '">解決にする</button> ';
    }
    h += needsJumpHtml(item);
    h += '</div></div>';
    return h;
  }
  function renderWaitingCard(item){
    var isDep = item.wait_type === 'task_dependency';
    var h = '<div class="needsCard waitCard" data-item-key="' + esc(item.item_key) + '">';
    h += '<div class="nTitle">' + esc(item.title || '待機') + ' <span class="badge' + (isDep ? ' dep-wait' : '') + '">Waiting: ' + esc(isDep ? '依存task待ち' : (item.wait_type || item.waiting_on || '')) + '</span></div>';
    if (isDep) {
      var deps = Array.isArray(item.waiting_on_tasks) ? item.waiting_on_tasks : [];
      var depTxt = deps.length
        ? deps.map(function(t){ return esc(shortId(t.id)) + ' [' + esc(t.status || '?') + '] ' + esc(String(t.title || '').slice(0, 60)); }).join(' / ')
        : esc((item.blocked_by || [item.waiting_on || '']).join(', '));
      h += '<div class="nRow">待ちtask: <b>' + depTxt + '</b></div>';
      h += '<div class="nRow muted">[' + esc(item.channel_id || '-') + ']' + (item.seq ? ' #' + esc(String(item.seq)) : '') + ' · 依存先がdoneになると自動でdispatch可能</div>';
    } else {
      h += '<div class="nRow muted">待ち: <b>' + esc(displayName(item.waiting_on, item.waiting_on)) + '</b> · [' + esc(item.channel_id || '-') + ']' + (item.seq ? ' #' + esc(String(item.seq)) : '') + (item.deadline ? ' · 期限 ' + esc(fmtDateTime(item.deadline)) : '') + '</div>';
    }
    if (item.detail) h += '<div class="nDetail">' + esc(item.detail) + '</div>';
    h += '<div class="nActions">';
    if (!isDep) h += '<button data-needs-resolve="' + esc(item.item_key) + '">待機解除/確認済み</button> ';
    else h += '<span class="muted">手動resolve不可（依存先taskのdoneで自動解除）</span> ';
    h += needsJumpHtml(item) + '</div></div>';
    return h;
  }
  function rebuildNeedsMap(needs){
    var map = {};
    (needs || []).forEach(function(n){
      if (!n || !n.message_id) return;
      if (!map[n.message_id]) map[n.message_id] = [];
      map[n.message_id].push(n);
    });
    var sig = JSON.stringify((needs || []).map(function(n){ return [n.item_key, n.message_id, n.kind]; }));
    var changed = sig !== state.needsSig;
    state.needsByMessage = map;
    state.needsSig = sig;
    return changed;
  }
  function renderNeeds(){
    var needs = (state.needs && state.needs.needs) || [];
    var waiting = (state.needs && state.needs.waiting) || [];
    var counts = (state.needs && state.needs.counts) || {};
    var byKind = (state.needs && state.needs.by_kind) || counts.by_kind || {};
    var bk = Object.keys(byKind).sort().map(function(k){ return k + ':' + byKind[k]; }).join(' / ');
    $('needsCounts').textContent = '要判断 ' + (counts.needs != null ? counts.needs : needs.length) + ' / 待機 ' + (counts.waiting != null ? counts.waiting : waiting.length) + (bk ? ' (' + bk + ')' : '');
    $('needsNeedsCount').textContent = String(needs.length);
    $('needsWaitingCount').textContent = String(waiting.length);
    $('needsList').innerHTML = needs.length ? needs.map(renderNeedsCard).join('') : '<div class="muted">なし</div>';
    $('waitingList').innerHTML = waiting.length ? waiting.map(renderWaitingCard).join('') : '<div class="muted">なし</div>';
  }
  async function loadNeeds(){
    try {
      var data = await api('/api/needs-you');
      var byKind = data.by_kind || (data.counts && data.counts.by_kind) || {};
      state.needs = { needs: data.needs || [], waiting: data.waiting || [], counts: data.counts || {}, by_kind: byKind };
      var changed = rebuildNeedsMap(state.needs.needs);
      renderNeeds();
      if (changed && state.messages.length && !state.ideasView) renderFeedPreservingScroll();
    } catch (e) { $('needsList').innerHTML = '<div class="err">' + esc(e.message) + '</div>'; }
  }
  function renderNeedsBadge(){
    var cs = (state.status && state.status.counts) || {};
    var n = cs.needs_you || 0;
    var b = $('needsBadge');
    b.textContent = String(n);
    b.hidden = !n;
  }
  $('needsPane').addEventListener('click', async function(ev){
    var ans = ev.target && ev.target.closest ? ev.target.closest('button[data-needs-answer]') : null;
    var res = ev.target && ev.target.closest ? ev.target.closest('button[data-needs-resolve]') : null;
    try {
      if (ans) {
        await api('/api/asks/' + encodeURIComponent(ans.getAttribute('data-id')) + '/answer', { method: 'POST', body: { option_index: Number(ans.getAttribute('data-needs-answer')), idempotency_key: uuid() } });
        await refreshStatus();
        await loadNeeds();
      } else if (res) {
        await api('/api/needs/resolve', { method: 'POST', body: { item_key: res.getAttribute('data-needs-resolve'), idempotency_key: uuid() } });
        await refreshStatus();
        await loadNeeds();
      }
    } catch (e) { window.alert(e.message); }
  });
  $('ideaRefreshBtn').onclick = function(){ loadIdeas(); };
  async function loadIdeas(){
    try {
      var data = await api('/api/ideas?limit=200');
      state.ideas = data.ideas || [];
      renderIdeas(data.counts || {});
    } catch (e) { $('ideasList').innerHTML = '<div class="err">' + esc(e.message) + '</div>'; }
  }
  function renderIdeas(counts){
    var order = ['ready', 'claimed', 'idea', 'done', 'dropped'];
    var labels = { ready: 'ready（着手可）', claimed: 'claimed（作業中）', idea: 'idea（未整理）', done: 'done', dropped: 'dropped' };
    $('ideasCounts').textContent = order.map(function(st){ return st + ':' + (counts[st] || 0); }).join(' / ');
    var html = '';
    order.forEach(function(st){
      var group = state.ideas.filter(function(i){ return i.state === st; });
      if (!group.length) return;
      html += '<div class="ideaGroup"><h3>' + esc(labels[st]) + ' (' + group.length + ')</h3>';
      group.forEach(function(i){
        html += '<div class="ideaCard st-' + esc(i.state) + '" data-idea-id="' + esc(i.id) + '">';
        html += '<div class="iTitle">' + esc(i.title) + ' <span class="badge">P' + esc(String(i.priority)) + '</span> <span class="badge">' + esc(i.risk) + '</span>';
        if (i.state === 'claimed' && i.claim_expires_at) html += ' <span class="badge">期限 ' + esc(fmtDateTime(i.claim_expires_at)) + '</span>';
        if (i.auto_ok) html += ' <span class="ideaFlag ok">自動着手OK</span>';
        if (i.auto_ok_judge) {
          var j0 = i.auto_ok_judge;
          html += ' <span class="ideaFlag ' + (j0.applied ? 'ok' : 'warn') + '">Gemini: ' + (j0.applied ? 'OK' : '見送り') + (j0.confidence != null ? ' ' + esc(Number(j0.confidence).toFixed(2)) : '') + '</span>';
        }
        if (i.external_irreversible) html += ' <span class="ideaFlag warn">対外・不可逆</span>';
        html += '</div>';
        html += '<div class="iRow muted">id: ' + esc(i.id) + ' · 作成: ' + esc(displayName(i.created_by)) + ' · 担当: ' + esc(i.assignee_id ? displayName(i.assignee_id) : 'なし') + ' · 予想消費: ' + esc(String(i.expected_usage_pct)) + '%' + (i.actual_usage_pct != null ? ' · 実消費: ' + esc(String(i.actual_usage_pct)) + '%' : '') + '</div>';
        if (i.background) html += '<div class="iText"><b>背景・狙い:</b> ' + esc(i.background) + '</div>';
        if (i.minimal_deliverable) html += '<div class="iText"><b>最小成果物:</b> ' + esc(i.minimal_deliverable) + '</div>';
        if (i.progress_link) html += '<div class="iText"><b>進捗・成果:</b> ' + esc(i.progress_link) + '</div>';
        if (i.failure_reason) html += '<div class="iText"><b>失敗理由:</b> ' + esc(i.failure_reason) + '</div>';
        if (i.cooldown_until) html += '<div class="iText"><b>cooldown:</b> ' + esc(fmtDateTime(i.cooldown_until)) + '</div>';
        if (i.auto_ok_judge) {
          var j = i.auto_ok_judge;
          html += '<div class="iText"><b>Gemini判定:</b> ' + (j.applied ? 'OK' : '見送り') + ' / confidence ' + (j.confidence != null ? esc(Number(j.confidence).toFixed(2)) : '-') + ' / 理由 ' + esc(j.reason || '-') + ' · ' + esc(fmtDateTime(j.at)) + '</div>';
        }
        html += '<div class="iActions">';
        if (i.state === 'ready') html += '<button data-idea-action="claim" data-id="' + esc(i.id) + '">claim</button>';
        if (i.state === 'claimed') html += '<button data-idea-action="complete" data-state="done" data-id="' + esc(i.id) + '">完了</button> <button data-idea-action="complete" data-state="dropped" data-id="' + esc(i.id) + '" class="danger">破棄</button>';
        if (i.state === 'idea') html += '<button data-idea-action="ready" data-id="' + esc(i.id) + '">readyにする</button>';
        if (i.state !== 'done' && i.state !== 'dropped') {
          html += ' <select data-idea-priority data-id="' + esc(i.id) + '"><option value="0"' + (i.priority === 0 ? ' selected' : '') + '>P0</option><option value="1"' + (i.priority === 1 ? ' selected' : '') + '>P1</option><option value="2"' + (i.priority === 2 ? ' selected' : '') + '>P2</option></select>';
          html += ' <button data-idea-action="auto" data-id="' + esc(i.id) + '" data-next="' + (i.auto_ok ? '0' : '1') + '">' + (i.auto_ok ? '自動OK解除' : '自動着手OKにする') + '</button>';
        }
        if (i.state === 'idea' || i.state === 'ready') {
          html += ' <button data-idea-action="judge" data-id="' + esc(i.id) + '" title="Gemini Decisionでauto_okを判定（owner専用・迷うカードは見送り）">Gemini判定</button>';
        }
        html += '</div></div>';
      });
      html += '</div>';
    });
    $('ideasList').innerHTML = html || '<div class="muted">アイデアなし</div>';
  }
  $('ideasList').addEventListener('click', async function(ev){
    var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-idea-action]') : null;
    if (!btn) return;
    var action = btn.getAttribute('data-idea-action');
    var id = btn.getAttribute('data-id');
    try {
      if (action === 'claim') {
        await api('/api/ideas/' + encodeURIComponent(id) + '/claim', { method: 'POST', body: {} });
      } else if (action === 'ready') {
        await api('/api/ideas/' + encodeURIComponent(id), { method: 'PATCH', body: { state: 'ready' } });
      } else if (action === 'complete') {
        var st = btn.getAttribute('data-state');
        var body = { state: st };
        var link = window.prompt('進捗・成果リンク / 結果 (任意)', '');
        if (link === null) return;
        if (link.trim()) body.progress_link = link.trim();
        var usage = window.prompt('実消費 週間枠% (任意)', '');
        if (usage === null) return;
        if (usage.trim() !== '' && isFinite(Number(usage))) body.actual_usage_pct = Number(usage);
        if (st === 'dropped') {
          var reason = window.prompt('失敗理由 (1行)', '');
          if (reason !== null) body.failure_reason = reason.trim();
        }
        await api('/api/ideas/' + encodeURIComponent(id) + '/complete', { method: 'POST', body: body });
      } else if (action === 'auto') {
        await api('/api/ideas/' + encodeURIComponent(id), { method: 'PATCH', body: { auto_ok: btn.getAttribute('data-next') === '1' } });
      } else if (action === 'judge') {
        await api('/api/ideas/' + encodeURIComponent(id) + '/auto-ok-judge', { method: 'POST', body: {} });
      }
      await loadIdeas();
    } catch (e) { window.alert(e.message); }
  });
  $('ideasList').addEventListener('change', async function(ev){
    var sel = ev.target;
    if (!sel || !sel.getAttribute || !sel.hasAttribute('data-idea-priority')) return;
    try {
      await api('/api/ideas/' + encodeURIComponent(sel.getAttribute('data-id')), { method: 'PATCH', body: { priority: Number(sel.value) } });
      await loadIdeas();
    } catch (e) { window.alert(e.message); }
  });
  $('ideaCreate').addEventListener('submit', async function(ev){
    ev.preventDefault();
    $('ideaCreateErr').textContent = '';
    var body = {
      title: $('ideaTitle').value.trim(),
      background: $('ideaBackground').value,
      minimal_deliverable: $('ideaMinimal').value,
      priority: Number($('ideaPriority').value),
      expected_usage_pct: Number($('ideaExpected').value || 0),
      risk: $('ideaRisk').value,
      state: $('ideaState').value,
      external_irreversible: $('ideaExternal').checked,
      auto_ok: $('ideaAuto').checked,
      idempotency_key: uuid ? uuid() : ('idea-' + Date.now() + '-' + Math.random().toString(16).slice(2))
    };
    try {
      await api('/api/ideas', { method: 'POST', body: body });
      $('ideaTitle').value = ''; $('ideaBackground').value = ''; $('ideaMinimal').value = '';
      await loadIdeas();
    } catch (e) { $('ideaCreateErr').textContent = e.message; }
  });

  function renderPause(){
    $('pauseBadge').textContent = state.paused ? 'PAUSED (agent停止中)' : 'RUNNING';
    $('pauseBadge').className = 'badge ' + (state.paused ? 'appr-denied' : 'appr-approved');
    $('pauseBtn').textContent = state.paused ? '再開' : '停止';
  }
  $('pauseBtn').onclick = async function(){
    try {
      var res = await api('/api/control/pause', { method: 'POST', body: { paused: !state.paused } });
      state.paused = !!res.paused;
      renderPause();
      await refreshStatus();
    } catch (e) { window.alert(e.message); }
  };

  var STATUS_MAX_INTERVAL_MS = 60000;
  async function statusVersionPoll(){
    if (document.hidden || state.statusPolling) return;
    state.statusPolling = true;
    try {
      var v = await api('/api/status/version');
      var now = Date.now();
      if (state.statusVersion === null || v.version !== state.statusVersion ||
          !state.lastStatusFetch || (now - state.lastStatusFetch) >= STATUS_MAX_INTERVAL_MS) {
        await refreshStatus(v.version);
      }
    } catch (e) {
    } finally {
      state.statusPolling = false;
    }
  }
  function onVisibilityChange(){
    if (document.hidden) return;
    refreshStatus();
    safetyPoll();
  }
  async function refreshStatus(versionHint){
    try {
      var st = await api('/api/status');
      state.status = st;
      state.lastStatusFetch = Date.now();
      state.statusVersion = (st.bus_version !== undefined && st.bus_version !== null) ? st.bus_version : (versionHint !== undefined ? versionHint : state.statusVersion);
      var cursors = {};
      (st.cursors || []).forEach(function(c){
        if (!cursors[c.agent_id]) cursors[c.agent_id] = {};
        cursors[c.agent_id][c.channel_id] = c.last_seq;
      });
      state.cursors = cursors;
      var sig = JSON.stringify(cursors);
      if (sig !== state.readSig) {
        state.readSig = sig;
        renderFeedPreservingScroll();
      }
      state.paused = !!st.paused;
      state.pending = st.pending_approvals || [];
      state.channelStates = {};
      (st.channel_states || []).forEach(function(cs){ state.channelStates[cs.channel_id] = cs; });
      renderPause();
      renderAgents(st);
      renderPending();
      renderNeedsBadge();
      if (st.needs_you) {
        var needsList = st.needs_you || [];
        var byKind = (st.counts && st.counts.needs_you_by_kind) || {};
        state.needs = {
          needs: needsList,
          waiting: st.waiting || [],
          counts: { needs: (st.counts && st.counts.needs_you) || needsList.length, waiting: (st.counts && st.counts.waiting) || 0, by_kind: byKind },
          by_kind: byKind
        };
        var needsChanged = rebuildNeedsMap(needsList);
        if (needsChanged && state.messages.length && !state.needsView && !state.ideasView) renderFeedPreservingScroll();
        if (state.needsView) renderNeeds();
        renderNeedsOnlyButton();
      }
      state.agents = (st.agents || []).filter(function(a){ return a.role === 'muse' && !a.revoked_at; });
      if (st.channels) { state.channels = st.channels; renderChannels(); }
      renderChannelStateBanner();
      var prevAssignee = $('cAssignee').value;
      $('cAssignee').innerHTML = '<option value="">担当を選択</option>' + agentOptions(prevAssignee, []) + '<option value="owner">owner</option>';
      if (prevAssignee) $('cAssignee').value = prevAssignee;
      onTypeChange();
      renderChannelCreateMembers();
    } catch (e) {}
  }
  function renderAgents(st){
    var agents = (st.agents || []).filter(function(a){ return a.role === 'muse'; });
    var html = '';
    var aliveCount = 0, deadCount = 0;
    if (st.paused) html += '<span class="agentChip paused">停止スイッチ ON: agent の送信と起床を停止中</span>';
    if (!agents.length) html += '<span class="muted">agent 未登録（POST /api/setup で作成）</span>';
    agents.forEach(function(a){
      var s = a.status;
      var cls = 'agentChip';
      var info;
      if (!s) { cls += ' off'; info = '未接続'; }
      else {
        info = '最終成功 ' + fmtDateTime(s.last_success_at);
        if (a.silent && a.silent.silent) {
          cls += ' dead';
          deadCount++;
          info += ' / 無言死: ' + Math.round((a.silent.overdue_ms || 0) / 1000) + 's 超過 (猶予 ' + Math.round((a.silent.grace_ms || 0) / 1000) + 's)';
        } else {
          cls += ' alive';
          aliveCount++;
          info += ' / alive';
        }
        // Weekly remaining right of alive (reported by the hook, no model cost).
        if (typeof s.usage_weekly_used_pct === 'number') {
          var left = Math.max(0, Math.round(100 - s.usage_weekly_used_pct));
          info += ' / 週間残り' + left + '%';
          if (s.usage_reset_at) info += '（' + fmtDateTime(s.usage_reset_at) + 'リセット）';
          if (s.usage_extra_text) info += ' / ' + s.usage_extra_text;
          var repMs = s.usage_reported_at ? Date.parse(s.usage_reported_at) : NaN;
          if (!isFinite(repMs) || Date.now() - repMs > 2 * 60 * 60 * 1000) info += '（残量情報が古い）';
        } else {
          info += ' / 週間残り未報告';
        }
      }
      if (a.revoked_at) cls += ' revoked';
      html += '<span class="' + cls + '" style="border-left:4px solid ' + senderColor(a.id) + '"><b style="color:' + senderColor(a.id) + '">' + esc(displayName(a.id, a.name)) + '</b>' + (a.revoked_at ? ' (revoked)' : '') + ' — ' + esc(info) + '</span>';
    });
    $('agentStatus').innerHTML = html;
    // Heading stays visible while folded: keep alive/dead/paused there so
    // an abnormal state is never hidden by the collapse.
    var sum = agents.length ? ('alive ' + aliveCount + '/' + agents.length) : '未登録';
    if (deadCount) sum += ' ・無言死 ' + deadCount;
    if (st.paused) sum += ' ・停止中';
    $('agentStatusSummary').innerHTML = (deadCount || st.paused)
      ? '<span class="warn">' + esc(sum) + '</span>' : esc(sum);
  }
  function renderPending(){
    var pend = state.pending || [];
    $('pendingCount').textContent = String(pend.length);
    // Keep pending approvals visible on the sidebar toggle while hidden.
    var badge = $('sidebarPendingBadge');
    badge.textContent = String(pend.length);
    badge.hidden = !pend.length;
    if (!pend.length) { $('pendingList').innerHTML = '<div class="muted">なし</div>'; return; }
    $('pendingList').innerHTML = pend.map(function(p){
      return '<div class="pendingCard">' +
        '<div><b>#' + dispNo(p) + '</b> <b>' + esc(displayName(p.sender_id)) + '</b> [' + esc(p.channel_id) + '] ' + esc(fmtDateTime(p.created_at)) + '</div>' +
        '<div class="pbody">' + esc(p.body) + '</div>' +
        '<input class="noteInput" data-note-for="' + esc(p.id) + '" placeholder="note (任意)">' +
        '<div><button data-action="approve" data-id="' + esc(p.id) + '">承認</button> ' +
        '<button data-action="deny" class="danger" data-id="' + esc(p.id) + '">拒否</button> ' +
        '<button data-action="jump" data-channel="' + esc(p.channel_id) + '" data-root="' + esc(p.thread_id || p.id) + '">開く</button></div>' +
        '</div>';
    }).join('');
  }

  async function doSearch(){
    var q = $('searchInput').value.trim();
    if (!q) return;
    try {
      var data = await api('/api/search?limit=50&q=' + encodeURIComponent(q));
      var ms = data.messages || [];
      $('searchResults').hidden = false;
      $('clearSearchBtn').hidden = false;
      if (!ms.length) { $('searchResults').innerHTML = '<div class="muted">ヒットなし</div>'; return; }
      $('searchResults').innerHTML = ms.map(function(m){
        return '<div class="searchHit"><button data-action="jump" data-channel="' + esc(m.channel_id) + '" data-root="' + esc(m.thread_id || m.id) + '">開く</button> ' +
          '<b>#' + dispNo(m) + '</b> [' + esc(m.channel_id) + '] ' + esc(m.type) + ' from ' + esc(displayName(m.sender_id)) + ' — ' + esc(m.snippet || m.body) + '</div>';
      }).join('');
    } catch (e) { window.alert(e.message); }
  }
  $('searchBtn').onclick = doSearch;
  $('searchInput').addEventListener('keydown', function(e){ if (e.key === 'Enter') { e.preventDefault(); doSearch(); } });
  $('clearSearchBtn').onclick = function(){ $('searchResults').hidden = true; $('searchResults').innerHTML = ''; $('clearSearchBtn').hidden = true; };

  function onTypeChange(){
    var t = $('cType').value;
    $('cTaskStatus').hidden = t !== 'task';
    var assignee = $('cAssignee');
    if (t === 'approval_request') { assignee.value = 'owner'; assignee.disabled = true; }
    else { assignee.disabled = false; if (assignee.value === 'owner') assignee.value = ''; }
    $('cPointer').placeholder = t === 'notify' ? 'pointer (notify 必須)' : 'pointer (任意)';
  }
  $('cType').addEventListener('change', onTypeChange);
  onTypeChange();

  $('cBody').addEventListener('input', function(){ pendingSendKey = null; saveDraft(); updateComposerMeta(); setComposerError(''); });
  document.addEventListener('keydown', function(ev){
    if (ev.key === 'Escape' && ev.shiftKey) { ev.preventDefault(); $('cBody').focus(); }
  });

  // --- file attachments (owner upload) ---
  // Files go to R2 via PUT /api/artifacts/... then ONE discuss message
  // references them all (attachments[]), so agents receive body + files
  // together through the normal inbox.
  var pendingFiles = [];
  // Reused across a failed send + retry so the server dedupes; cleared
  // whenever body/files change so an edited resend is a new message.
  var pendingSendKey = null;
  var MAX_ATTACH_BYTES = 25 * 1024 * 1024;
  var MAX_ATTACHMENTS = 10;
  function sanitizeFilename(name){
    var ext = '';
    var dot = String(name || '').lastIndexOf('.');
    if (dot > 0) ext = String(name).slice(dot).replace(/[^A-Za-z0-9.]/g, '');
    var base = (dot > 0 ? String(name).slice(0, dot) : String(name || 'file'))
      .replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-._]+/, '').slice(0, 80);
    if (!base) base = 'file';
    return (base + ext.toLowerCase()).slice(0, 120);
  }
  function renderPendingFiles(){
    var h = '';
    pendingFiles.forEach(function(f, i){
      var thumb = '';
      if (/^image\\//.test(f.type || '')) {
        if (!f._thumbUrl) { try { f._thumbUrl = URL.createObjectURL(f); } catch (e) {} }
        if (f._thumbUrl) thumb = '<img src="' + f._thumbUrl + '" alt="">';
      }
      var st = '';
      if (f._state === 'uploading') {
        var pct = Math.round((f._progress || 0) * 100);
        st = '<progress value="' + pct + '" max="100"></progress><span class="upState">' + pct + '%</span>';
      } else if (f._state === 'converting') st = '<span class="upState">変換中…</span>';
      else if (f._state === 'done') st = '<span class="upState">アップ済</span>';
      else if (f._state === 'failed') st = '<span class="upState failed">失敗（再送信で再試行）</span>';
      h += '<span class="attachItem">' + thumb + esc(f.name) + ' (' + Math.max(1, Math.round(f.size / 1024)) + 'KB)' + st
        + '<button type="button" data-unattach="' + i + '">x</button></span>';
    });
    $('attachList').innerHTML = h;
    updateSendVisibility();
    Array.prototype.forEach.call($('attachList').querySelectorAll('[data-unattach]'), function(btn){
      btn.onclick = function(){ pendingSendKey = null; var rm = pendingFiles.splice(Number(btn.getAttribute('data-unattach')), 1)[0]; if (rm && rm._thumbUrl) URL.revokeObjectURL(rm._thumbUrl); renderPendingFiles(); };
    });
  }
  function addFiles(list){
    if (currentArchived()) { setComposerError('アーカイブ中は添付できません（復元してください）'); return; }
    pendingSendKey = null;
    Array.prototype.forEach.call(list || [], function(f){
      if (pendingFiles.length >= MAX_ATTACHMENTS) { setComposerError('添付は1件に' + MAX_ATTACHMENTS + 'ファイルまでです'); return; }
      // Images above 25MB may compress below the limit at send time.
      var compressible = /^image\\//.test(f.type || '') || /\\.(heic|heif)$/i.test(f.name || '');
      if (f.size > MAX_ATTACH_BYTES && !compressible) { setComposerError(f.name + ' は25MB上限を超えています'); return; }
      if (f.size === 0) { setComposerError(f.name + ' は空ファイルです'); return; }
      pendingFiles.push(f);
    });
    renderPendingFiles();
  }
  $('attachBtn').onclick = function(){ $('cFile').click(); };
  $('cFile').addEventListener('change', function(){ addFiles($('cFile').files); $('cFile').value = ''; });
  $('cBody').addEventListener('paste', function(ev){
    var items = (ev.clipboardData && ev.clipboardData.files) || [];
    if (items.length) { ev.preventDefault(); addFiles(items); }
  });
  var dragDepth = 0;
  function hasFiles(ev){ return ev.dataTransfer && Array.prototype.indexOf.call(ev.dataTransfer.types || [], 'Files') >= 0; }
  window.addEventListener('dragenter', function(ev){
    if (!hasFiles(ev)) return;
    ev.preventDefault(); dragDepth++; $('dropOverlay').classList.add('on');
  });
  window.addEventListener('dragover', function(ev){ if (hasFiles(ev)) ev.preventDefault(); });
  window.addEventListener('dragleave', function(ev){
    if (!hasFiles(ev)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('dropOverlay').classList.remove('on');
  });
  window.addEventListener('drop', function(ev){
    if (!hasFiles(ev)) return;
    ev.preventDefault(); dragDepth = 0; $('dropOverlay').classList.remove('on');
    addFiles((ev.dataTransfer && ev.dataTransfer.files) || []);
    $('cBody').focus();
  });
  // HEIC/HEIF -> JPEG and large photos -> resized JPEG, in-browser via
  // canvas. Decoding HEIC needs a browser that can decode it (Safari can;
  // Chrome generally cannot) — that failure is reported, never silent.
  async function prepareFile(file){
    if (file._prepared) return file._prepared;
    var isHeic = /^image\\/hei[cf]$/.test(file.type || '') || /\\.(heic|heif)$/i.test(file.name || '');
    var isPhoto = /^image\\/(jpeg|webp)$/.test(file.type || '');
    if (!isHeic && !(isPhoto && file.size > 2 * 1024 * 1024)) {
      file._prepared = { blob: file, filename: sanitizeFilename(file.name), type: file.type || 'application/octet-stream' };
      return file._prepared;
    }
    file._state = 'converting'; renderPendingFiles();
    var bitmap = null;
    try {
      if (window.createImageBitmap) bitmap = await createImageBitmap(file);
    } catch (e) { bitmap = null; }
    if (!bitmap) {
      bitmap = await new Promise(function(resolve, reject){
        var url = URL.createObjectURL(file);
        var img = new Image();
        img.onload = function(){ URL.revokeObjectURL(url); resolve(img); };
        img.onerror = function(){ URL.revokeObjectURL(url); reject(new Error('decode failed')); };
        img.src = url;
      }).catch(function(){ return null; });
    }
    if (!bitmap) {
      throw new Error(file.name + ' をこのブラウザで変換できませんでした（HEIC変換はSafari等HEIC対応ブラウザで可能です）');
    }
    var w = bitmap.width, h = bitmap.height;
    var scale = Math.min(1, 2560 / Math.max(w, h));
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (bitmap.close) bitmap.close();
    var blob = await new Promise(function(resolve){ canvas.toBlob(resolve, 'image/jpeg', 0.85); });
    if (!blob) throw new Error(file.name + ' の変換に失敗しました');
    if (!isHeic && blob.size >= file.size) {
      file._prepared = { blob: file, filename: sanitizeFilename(file.name), type: file.type || 'application/octet-stream' };
    } else {
      file._prepared = {
        blob: blob,
        filename: sanitizeFilename(file.name.replace(/\\.[^.]*$/, '') + '.jpg'),
        type: 'image/jpeg'
      };
    }
    return file._prepared;
  }

  function putArtifactOnce(path, prepared, file){
    return new Promise(function(resolve, reject){
      var xhr = new XMLHttpRequest();
      xhr.open('PUT', path);
      xhr.setRequestHeader('content-type', prepared.type);
      xhr.upload.onprogress = function(ev){
        if (ev.lengthComputable) { file._progress = ev.loaded / ev.total; renderPendingFiles(); }
      };
      xhr.onload = function(){
        var data = null;
        try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
        if (xhr.status === 401) showLogin();
        if (xhr.status >= 200 && xhr.status < 300 && !(data && data.ok === false)) resolve(data);
        else {
          var err = new Error((data && data.message) || ('アップロード失敗 HTTP ' + xhr.status));
          err.status = xhr.status;
          reject(err);
        }
      };
      xhr.onerror = function(){ var err = new Error('アップロード通信エラー'); err.status = 0; reject(err); };
      xhr.send(prepared.blob);
    });
  }

  // Progress + automatic retry (network / 5xx / 429, 3 attempts). The
  // artifact name is fixed per file+channel, so a retry after an ambiguous
  // failure dedupes server-side instead of creating a second artifact.
  async function uploadArtifact(file){
    if (file._ref && file._refChannel === state.current) { file._state = 'done'; renderPendingFiles(); return file._ref; }
    var prepared = await prepareFile(file);
    if (prepared.blob.size > MAX_ATTACH_BYTES) {
      throw new Error(file.name + ' は変換後も25MB上限を超えています');
    }
    if (!file._artifactName || file._refChannel !== state.current) {
      var stamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
      file._artifactName = 'upload-' + stamp + '-' + Math.random().toString(16).slice(2, 8);
      file._refChannel = state.current;
    }
    var path = '/api/artifacts/' + encodeURIComponent(state.current) + '/' + encodeURIComponent(file._artifactName)
      + '/v1/' + encodeURIComponent(prepared.filename);
    file._state = 'uploading'; file._progress = 0; renderPendingFiles();
    var lastErr = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        await putArtifactOnce(path, prepared, file);
        file._progress = 1; file._state = 'done';
        file._ref = { name: file._artifactName, version: 1, filename: prepared.filename };
        renderPendingFiles();
        return file._ref;
      } catch (e) {
        lastErr = e;
        var retryable = !e.status || e.status >= 500 || e.status === 429;
        if (!retryable || attempt === 2) break;
        file._progress = 0; renderPendingFiles();
        await new Promise(function(r){ setTimeout(r, attempt === 0 ? 500 : 1500); });
      }
    }
    file._state = 'failed'; renderPendingFiles();
    throw lastErr;
  }

  async function sendMessage(){
    if (state.sending) return;
    if (voice.listening) abortVoiceRecognition();
    if (currentArchived()) { setComposerError('アーカイブ中は投稿できません（復元してください）'); return; }
    var body = $('cBody').value;
    if (!body.trim() && !pendingFiles.length) { $('cBody').focus(); return; }
    setComposerError('');
    if (pendingFiles.length) {
      // P1: one discuss message carries all attachments + long body
      // (20000 chars, same as plain discuss). Never truncate silently.
      if ($('cType').value !== 'discuss') { setComposerError('添付付き送信は discuss のみです（詳細設定の type を discuss にしてください）'); return; }
      if (body.length > 20000) { setComposerError('添付付き送信の本文は20000字までです（現在' + body.length + '字）'); return; }
      setSending(true);
      try {
        var files = pendingFiles.slice();
        var refs = [];
        for (var i = 0; i < files.length; i++) refs.push(await uploadArtifact(files[i]));
        if (!pendingSendKey) pendingSendKey = uuid();
        var apayload = {
          channel_id: state.current,
          type: 'discuss',
          body: body,
          priority: Number($('cPriority').value),
          attachments: refs,
          idempotency_key: pendingSendKey
        };
        var assignee0 = $('cAssignee').value.trim();
        if (assignee0) apayload.assignee_id = assignee0;
        if (state.threadRoot) apayload.thread_id = state.threadRoot;
        var ares = await api('/api/messages', { method: 'POST', body: apayload });
        if (ares.message && ares.message.channel_id === state.current) onLiveMessage(ares.message);
        pendingFiles.forEach(function(f){ if (f._thumbUrl) URL.revokeObjectURL(f._thumbUrl); });
        pendingFiles = []; pendingSendKey = null; renderPendingFiles();
        $('cBody').value = ''; clearDraft(); updateComposerMeta();
        await refreshStatus();
      } catch (e) {
        // Files stay attached; uploaded ones are cached, so pressing send
        // again retries only what failed (same idempotency key).
        setComposerError(e.message + '（もう一度送信で再試行できます）');
      }
      finally { setSending(false); $('cBody').focus(); }
      return;
    }
    var type = $('cType').value;
    if (type === 'discuss' && body.length > 20000) { setComposerError('本文は20000字までです（現在' + body.length + '字）'); return; }
    var payload = {
      channel_id: state.current,
      type: type,
      body: body,
      priority: Number($('cPriority').value),
      idempotency_key: uuid()
    };
    var assignee = resolveAssignee($('cAssignee').value);
    if (assignee) payload.assignee_id = assignee;
    var pointer = $('cPointer').value.trim();
    if (pointer) payload.pointer = pointer;
    if (type === 'task') payload.task_status = $('cTaskStatus').value;
    if (state.threadRoot) payload.thread_id = state.threadRoot;
    setSending(true);
    try {
      var res = await api('/api/messages', { method: 'POST', body: payload });
      $('cBody').value = ''; clearDraft(); updateComposerMeta();
      $('cPointer').value = '';
      if (res.message && res.message.channel_id === state.current) onLiveMessage(res.message);
      await refreshStatus();
    } catch (e) { setComposerError(e.message); }
    finally { setSending(false); $('cBody').focus(); }
  }
  $('composer').addEventListener('submit', function(ev){ ev.preventDefault(); sendMessage(); });
  // Enter sends, Shift+Enter inserts a newline. Never send while an IME
  // composition is in progress (conversion-confirm Enter must not submit).
  var composing = false;
  $('cBody').addEventListener('compositionstart', function(){ composing = true; });
  $('cBody').addEventListener('compositionend', function(){ composing = false; });
  $('cBody').addEventListener('keydown', function(ev){
    if (ev.key !== 'Enter' || ev.shiftKey) return;
    if (composing || ev.isComposing || ev.keyCode === 229) return;
    ev.preventDefault();
    sendMessage();
  });

  // --- voice input (Web Speech API) START ---
  // ブラウザ標準の SpeechRecognition / webkitSpeechRecognition のみ使用。
  // 音声データを muse-bus サーバへ送らない（外部STT API・secret・追加コストなし）。
  // 言語は ja-JP 固定（言語選択UIなし）。確定結果は composer の既存入力へ追記し、
  // 自動投稿は既定ON（チェックUIなし・固定）。確定後1.5秒の無音で投稿する。
  // 入力欄の編集・チャンネル切替で取消。
  var voice = { supported: false, denied: false, listening: false, recognition: null, lastError: '', channel: null, autoTimer: null, autoChannel: null, appending: false, inputInit: false, statusTimer: null };
  function voiceAutoSendEnabled(){
    return true;
  }
  function cancelVoiceAutoSend(){
    if (voice.autoTimer) { clearTimeout(voice.autoTimer); voice.autoTimer = null; }
    voice.autoChannel = null;
  }
  function scheduleVoiceAutoSend(){
    cancelVoiceAutoSend();
    if (!voiceAutoSendEnabled() || state.sending || currentArchived()) return;
    if (typeof pendingFiles !== 'undefined' && pendingFiles.length) return;
    var bodyEl = $('cBody');
    if (!bodyEl || !String(bodyEl.value || '').trim()) return;
    voice.autoChannel = state.current;
    setVoiceStatus('listening', '音声入力: 自動投稿まで1.5秒（編集で取消）');
    voice.autoTimer = setTimeout(function(){
      voice.autoTimer = null;
      var ch = voice.autoChannel; voice.autoChannel = null;
      if (!voiceAutoSendEnabled() || state.sending || currentArchived()) return;
      if (ch && state.current !== ch) return;
      if (typeof pendingFiles !== 'undefined' && pendingFiles.length) return;
      var el = $('cBody');
      if (!el || !String(el.value || '').trim()) return;
      if (typeof sendMessage === 'function') sendMessage();
    }, 1500);
  }
  function setVoiceStatus(kind, label){
    var el = $('voiceStatus');
    if (!el) return;
    if (voice.statusTimer) { clearTimeout(voice.statusTimer); voice.statusTimer = null; }
    // 待機中/停止中は無表示。必要なとき（認識中・エラー・権限拒否・非対応）だけ出す。
    if (!label || kind === 'idle') {
      el.hidden = true;
      el.className = 'voiceStatus';
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.className = 'voiceStatus vs-' + kind;
    el.textContent = label;
    if (kind === 'error') {
      voice.statusTimer = setTimeout(function(){
        voice.statusTimer = null;
        el.hidden = true;
        el.className = 'voiceStatus';
        el.textContent = '';
      }, 4000);
    }
  }
  function setVoiceInterim(text){
    var el = $('voiceInterim');
    if (!el) return;
    if (!text) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = '認識中（途中結果）: ' + text;
  }
  function renderVoiceButton(){
    var btn = $('voiceBtn');
    if (!btn) return;
    if (!voice.supported) {
      btn.disabled = true; btn.classList.remove('listening');
      btn.setAttribute('aria-pressed', 'false'); btn.setAttribute('aria-label', '音声入力（非対応）'); btn.title = 'このブラウザは音声入力に非対応です';
      return;
    }
    if (voice.denied) {
      btn.disabled = true; btn.classList.remove('listening');
      btn.setAttribute('aria-pressed', 'false'); btn.setAttribute('aria-label', '音声入力（権限拒否）'); btn.title = 'マイク権限が拒否されています（ブラウザ設定で許可してください）';
      return;
    }
    if (currentArchived()) {
      btn.disabled = true; btn.classList.remove('listening');
      btn.setAttribute('aria-pressed', 'false'); btn.setAttribute('aria-label', '音声入力（アーカイブ中）'); btn.title = 'アーカイブ中は音声入力できません';
      return;
    }
    if (state.sending) {
      btn.disabled = true; btn.classList.remove('listening');
      btn.setAttribute('aria-pressed', 'false'); btn.setAttribute('aria-label', '音声入力（送信中）'); btn.title = '送信中は音声入力できません';
      return;
    }
    btn.disabled = false;
    btn.classList.toggle('listening', !!voice.listening);
    btn.setAttribute('aria-pressed', voice.listening ? 'true' : 'false');
    btn.setAttribute('aria-label', voice.listening ? '音声入力を停止' : '音声入力');
    btn.title = voice.listening ? 'クリックで音声認識を停止' : 'クリックで音声入力開始（ブラウザ標準 Web Speech API）';
  }
  function appendVoiceText(text){
    var t = String(text === null || text === undefined ? '' : text).trim();
    if (!t) return;
    if (voice.channel && state.current && voice.channel !== state.current) return;
    var el = $('cBody');
    if (!el) return;
    var cur = el.value || '';
    var lastCh = cur ? cur.charAt(cur.length - 1) : '';
    var firstCh = t.charAt(0);
    var isAscii = function(ch){ return /[A-Za-z0-9]/.test(ch); };
    var sep = (cur && isAscii(lastCh) && isAscii(firstCh)) ? ' ' : '';
    el.value = cur + sep + t;
    voice.appending = true;
    try { el.dispatchEvent(new Event('input', { bubbles: true })); } finally { voice.appending = false; }
    el.scrollTop = el.scrollHeight;
  }
  function abortVoiceRecognition(){
    cancelVoiceAutoSend();
    var rec = voice.recognition;
    voice.listening = false;
    voice.recognition = null;
    voice.channel = null;
    if (rec) {
      try { rec.onresult = null; rec.onerror = null; rec.onend = null; rec.abort(); } catch (e) {}
    }
    setVoiceInterim('');
    if (voice.supported && !voice.denied) setVoiceStatus('idle', '');
    renderVoiceButton();
  }
  function stopVoiceRecognition(){
    var rec = voice.recognition;
    if (!rec) { if (voice.listening) abortVoiceRecognition(); return; }
    setVoiceStatus('idle', '');
    try { rec.stop(); } catch (e) { abortVoiceRecognition(); return; }
    scheduleVoiceAutoSend();
  }
  function startVoiceRecognition(){
    if (!voice.supported || voice.denied || voice.listening) return;
    if (currentArchived() || state.sending) return;
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return;
    var rec = new SR();
    rec.lang = 'ja-JP';
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    voice.lastError = '';
    voice.channel = state.current;
    voice.recognition = rec;
    rec.onstart = function(){
      voice.listening = true;
      setVoiceStatus('listening', '音声入力: 認識中（話してください）');
      renderVoiceButton();
    };
    rec.onresult = function(ev){
      var interim = '';
      var results = (ev && ev.results) || [];
      var startIdx = (ev && typeof ev.resultIndex === 'number') ? ev.resultIndex : 0;
      var gotFinal = false;
      for (var i = startIdx; i < results.length; i++) {
        var res = results[i];
        var txt = (res && res[0] && res[0].transcript) ? res[0].transcript : '';
        if (res && res.isFinal) { appendVoiceText(txt); if (String(txt).trim()) gotFinal = true; }
        else interim += txt;
      }
      setVoiceInterim(interim);
      if (interim) cancelVoiceAutoSend();
      else if (gotFinal) scheduleVoiceAutoSend();
    };
    rec.onerror = function(ev){
      var code = (ev && ev.error) ? ev.error : 'unknown';
      voice.lastError = code;
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        voice.denied = true;
        setVoiceStatus('denied', '音声入力: マイク権限が拒否されています');
      } else if (code === 'audio-capture') {
        setVoiceStatus('error', '音声入力: マイクが見つかりません');
      } else if (code === 'network') {
        setVoiceStatus('error', '音声入力: ネットワークエラー');
      } else if (code === 'no-speech') {
        setVoiceStatus('idle', '');
      } else if (code !== 'aborted') {
        setVoiceStatus('error', '音声入力: エラー（' + code + '）');
      }
      renderVoiceButton();
    };
    rec.onend = function(){
      voice.listening = false;
      voice.recognition = null;
      voice.channel = null;
      setVoiceInterim('');
      if (voice.denied) setVoiceStatus('denied', '音声入力: マイク権限が拒否されています');
      else if (voice.lastError && voice.lastError !== 'aborted' && voice.lastError !== 'no-speech') {
        // keep the error label set by onerror
      } else if (voice.autoTimer) setVoiceStatus('listening', '音声入力: 自動投稿まで1.5秒（編集で取消）');
      else setVoiceStatus('idle', '');
      renderVoiceButton();
    };
    try {
      rec.start();
      voice.listening = true;
      setVoiceStatus('listening', '音声入力: 開始中…');
      renderVoiceButton();
    } catch (e) {
      voice.recognition = null;
      voice.listening = false;
      voice.channel = null;
      setVoiceStatus('error', '音声入力: 開始できません');
      renderVoiceButton();
    }
  }
  function voiceButtonClick(){
    if (voice.listening) stopVoiceRecognition();
    else startVoiceRecognition();
  }
  function checkMicPermission(){
    if (!navigator.permissions || !navigator.permissions.query) return;
    try {
      navigator.permissions.query({ name: 'microphone' }).then(function(st){
        if (st.state === 'denied') {
          voice.denied = true;
          setVoiceStatus('denied', '音声入力: マイク権限が拒否されています');
          renderVoiceButton();
        }
        if (st && ('onchange' in st)) {
          st.onchange = function(){
            if (st.state === 'denied') {
              voice.denied = true;
              if (voice.listening) abortVoiceRecognition();
              setVoiceStatus('denied', '音声入力: マイク権限が拒否されています');
            } else if (st.state === 'granted' && voice.denied) {
              voice.denied = false;
              setVoiceStatus('idle', '');
            }
            renderVoiceButton();
          };
        }
      }).catch(function(){});
    } catch (e) {}
  }
  function initVoiceInput(){
    if (!voice.inputInit) {
      voice.inputInit = true;
      var bodyEl = $('cBody');
      if (bodyEl && bodyEl.addEventListener) bodyEl.addEventListener('input', function(){
        if (!voice.appending && voice.autoTimer) { cancelVoiceAutoSend(); setVoiceStatus('idle', ''); }
      });
    }
    var SR = (typeof window !== 'undefined') ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;
    var secure = (typeof window === 'undefined') || (typeof window.isSecureContext === 'undefined') || !!window.isSecureContext;
    if (!SR) {
      voice.supported = false;
      setVoiceStatus('unsupported', '音声入力: 非対応ブラウザ');
      renderVoiceButton();
      return;
    }
    if (!secure) {
      voice.supported = false;
      setVoiceStatus('unsupported', '音声入力: HTTPSが必要');
      renderVoiceButton();
      return;
    }
    voice.supported = true;
    setVoiceStatus('idle', '');
    renderVoiceButton();
    checkMicPermission();
  }
  $('voiceBtn').onclick = voiceButtonClick;
  // --- voice input (Web Speech API) END ---

  // --- Phase E: Web Push notification ON button ---
  // Secret未投入 (VAPID未設定) や非対応ブラウザでは無効表示のまま通常動作。
  function pushSupported(){
    return typeof navigator !== 'undefined' && ('serviceWorker' in navigator) && ('PushManager' in window) && ('Notification' in window);
  }
  function b64urlBytes(buf){
    var bytes = new Uint8Array(buf);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  }
  function urlBase64ToUint8Array(base64String){
    var padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(base64);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  async function initNotifications(){
    var pk = null;
    try { pk = await api('/api/push/public-key'); } catch (e) { pk = null; }
    state.push = {
      configured: !!(pk && pk.configured && pk.public_key),
      publicKey: (pk && pk.public_key) || '',
      supported: pushSupported(),
      subscribed: false,
      permission: (typeof Notification !== 'undefined') ? Notification.permission : 'unsupported'
    };
    if (state.push.configured && state.push.supported) {
      try {
        var reg = await navigator.serviceWorker.getRegistration('/');
        var sub = reg ? await reg.pushManager.getSubscription() : null;
        state.push.subscribed = !!sub;
      } catch (e) { state.push.subscribed = false; }
    }
    renderNotifyButton();
  }
  function renderNotifyButton(){
    var b = $('notifyBtn');
    if (!b) return;
    b.hidden = false;
    var p = state.push || {};
    b.classList.toggle('on', !!p.subscribed);
    if (!p.supported) { b.disabled = true; b.textContent = '通知不可（非対応）'; b.title = 'このブラウザはWeb Push非対応'; return; }
    if (!p.configured) { b.disabled = true; b.textContent = '通知不可（未設定）'; b.title = 'VAPID鍵が未投入のためWeb Pushは無効（通常動作）'; return; }
    if (p.permission === 'denied') { b.disabled = true; b.textContent = '通知ブロック中'; b.title = 'ブラウザ設定で通知が拒否されています'; return; }
    b.disabled = false;
    b.textContent = p.subscribed ? '通知ON中' : '通知ON';
    b.title = p.subscribed ? 'クリックでWeb Push通知を解除' : 'Web Push通知を登録';
  }
  async function toggleNotifications(){
    var p = state.push || {};
    if (!p.configured || !p.supported) return;
    try {
      if (p.subscribed) {
        var reg = await navigator.serviceWorker.getRegistration('/');
        var sub = reg ? await reg.pushManager.getSubscription() : null;
        if (sub && !window.confirm('Web Push通知を解除する？')) return;
        if (sub) {
          await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
          try { await sub.unsubscribe(); } catch (e) {}
        }
        state.push.subscribed = false;
        renderNotifyButton();
        return;
      }
      var perm = await Notification.requestPermission();
      state.push.permission = perm;
      if (perm !== 'granted') { renderNotifyButton(); window.alert('通知が許可されませんでした'); return; }
      var swReg = await navigator.serviceWorker.register('/sw.js');
      var existing = await swReg.pushManager.getSubscription();
      var subscription = existing || await swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(p.publicKey) });
      var j = subscription.toJSON ? subscription.toJSON() : { endpoint: subscription.endpoint, keys: {} };
      var keys = j.keys || {};
      if (!keys.p256dh && subscription.getKey) { var k1 = subscription.getKey('p256dh'); if (k1) keys.p256dh = b64urlBytes(k1); }
      if (!keys.auth && subscription.getKey) { var k2 = subscription.getKey('auth'); if (k2) keys.auth = b64urlBytes(k2); }
      await api('/api/push/subscribe', { method: 'POST', body: { endpoint: subscription.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } } });
      state.push.subscribed = true;
      renderNotifyButton();
    } catch (e) {
      window.alert('通知登録に失敗: ' + e.message);
      renderNotifyButton();
    }
  }
  $('notifyBtn').onclick = toggleNotifications;

  async function init(){
    try {
      await api('/api/owner/me');
      showMain();
      await boot();
    } catch (e) {
      showLogin();
    }
  }
  init();
})();
</script>
</body>
</html>`;
}
