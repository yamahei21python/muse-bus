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
  textarea { resize: vertical; width: 100%; }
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
  .agentStatus { display: flex; gap: 8px; flex-wrap: wrap; padding: 6px 14px; background: #12151b; border-bottom: 1px solid var(--line); font-size: 12px; }
  .agentChip { padding: 3px 9px; border-radius: 12px; border: 1px solid var(--line); background: var(--panel); }
  .agentChip.alive { border-color: #24563e; }
  .agentChip.dead { border-color: var(--bad); color: #ffd0d0; background: #3a1c1c; }
  .agentChip.off { color: var(--muted); }
  .agentChip.paused { border-color: var(--warn); color: var(--warn); }
  #layout { display: flex; flex: 1; min-height: 0; }
  .sidebar { width: 260px; min-width: 220px; background: var(--panel); border-right: 1px solid var(--line); padding: 10px; overflow-y: auto; }
  .sidebar h3 { font-size: 12px; color: var(--muted); margin: 12px 0 6px; text-transform: uppercase; letter-spacing: .05em; }
  .chanBtn { display: block; width: 100%; text-align: left; margin-bottom: 4px; padding: 6px 8px; }
  .chanBtn.active { background: #29405e; border-color: var(--accent); }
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
  .msg { background: var(--panel); border: 1px solid var(--line); border-left: 4px solid var(--line); border-radius: 8px; padding: 8px 10px; margin-bottom: 8px; }
  .msg.t-notify { border-left-color: #7f8cff; }
  .msg.t-discuss { border-left-color: #5aa9ff; }
  .msg.t-task { border-left-color: #43c78b; }
  .msg.t-artifact { border-left-color: #c792ff; }
  .msg.t-approval_request { border-left-color: #ffb454; }
  .msg.t-decision { border-left-color: #ff7bd5; background: #1d1622; }
  .mhead { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
  .mhead .sender { color: var(--fg); font-weight: 600; }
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
  #composer { border-top: 1px solid var(--line); background: var(--panel); padding: 8px 12px; }
  .crow { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 6px; align-items: center; }
  .crow2 { display: flex; gap: 8px; align-items: flex-end; }
  .crow2 button[type=submit] { padding: 8px 16px; background: #29405e; border-color: var(--accent); }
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
<div id="main" hidden>
  <header>
    <div class="brand">muse-bus <span id="pauseBadge" class="badge"></span></div>
    <div class="controls">
      <button id="pauseBtn">停止</button>
      <button id="logoutBtn">logout</button>
    </div>
  </header>
  <section id="agentStatus" class="agentStatus"></section>
  <div id="layout">
    <aside class="sidebar">
      <h3>チャンネル</h3>
      <div id="channels"></div>
      <h3>承認待ち <span id="pendingCount" class="badge">0</span></h3>
      <div id="pendingList"></div>
    </aside>
    <main class="feedPane">
      <div id="feedHead" class="feedHead">
        <strong id="chTitle"></strong>
        <span id="threadCtxHead" class="threadCtx"></span>
        <input id="searchInput" placeholder="全文検索 (FTS)">
        <button id="searchBtn">検索</button>
        <button id="clearSearchBtn" hidden>結果を閉じる</button>
      </div>
      <div id="searchResults" hidden></div>
      <div id="feed"></div>
      <form id="composer">
        <div class="crow">
          <select id="cType">
            <option value="discuss">discuss</option>
            <option value="decision">decision</option>
            <option value="task">task</option>
            <option value="notify">notify</option>
            <option value="approval_request">approval_request</option>
          </select>
          <select id="cPriority"><option value="0">P0</option><option value="1">P1</option><option value="2">P2</option></select>
          <input id="cAssignee" list="agentList" placeholder="宛先 (task/notify 必須)">
          <datalist id="agentList"></datalist>
          <select id="cTaskStatus" hidden><option value="todo">todo</option><option value="doing">doing</option><option value="done">done</option></select>
          <input id="cPointer" placeholder="pointer (任意)">
          <span id="threadCtx" class="threadCtx"></span>
        </div>
        <div class="crow2">
          <textarea id="cBody" rows="2" placeholder="本文 (Enter で送信、Shift+Enter で改行)"></textarea>
          <button type="submit">送信</button>
        </div>
      </form>
    </main>
  </div>
</div>
<script>
(function(){
  var state = { channels: [], current: '', messages: [], lastSeq: 0, threadRoot: null, ws: null, paused: false, status: null, pending: [], cursors: {}, readSig: '' };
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
    showLogin();
  };

  async function boot(){
    var ch = await api('/api/channels');
    state.channels = ch.channels || [];
    renderChannels();
    await refreshStatus();
    var hash = (location.hash || '').replace('#ch=', '');
    var initial = state.channels.some(function(c){ return c.id === hash; }) ? hash : (state.channels[0] ? state.channels[0].id : '');
    if (initial) await selectChannel(initial);
    setInterval(refreshStatus, 5000);
    setInterval(safetyPoll, 10000);
  }

  function renderChannels(){
    var html = '';
    state.channels.forEach(function(c){
      html += '<button class="chanBtn' + (c.id === state.current ? ' active' : '') + '" data-channel="' + esc(c.id) + '">' + esc(c.name || c.id) + '</button>';
    });
    $('channels').innerHTML = html;
  }
  $('channels').addEventListener('click', function(ev){
    var b = ev.target.closest ? ev.target.closest('button[data-channel]') : null;
    if (b) selectChannel(b.getAttribute('data-channel'));
  });

  async function selectChannel(id){
    state.current = id;
    state.threadRoot = null;
    state.messages = [];
    state.lastSeq = 0;
    location.hash = 'ch=' + id;
    renderChannels();
    renderThreadCtx();
    $('chTitle').textContent = '#' + id;
    await loadTail(id);
    connectWs();
  }
  async function loadTail(ch){
    state.messages = [];
    state.lastSeq = 0;
    var data = await api('/api/messages?channel=' + encodeURIComponent(ch) + '&tail=1&limit=150');
    (data.messages || []).forEach(upsertState);
    renderFeed();
    scrollBottom();
  }
  async function openThread(rootId){
    state.threadRoot = rootId;
    renderThreadCtx();
    var data = await api('/api/messages?thread=' + encodeURIComponent(rootId));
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
      } else if (p.kind === 'delete') {
        state.messages = state.messages.filter(function(m){ return m.id !== p.id && m.thread_id !== p.id; });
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
    if (!state.current || !state.status) return;
    try {
      if (state.threadRoot) {
        var t = await api('/api/messages?thread=' + encodeURIComponent(state.threadRoot));
        state.messages = [];
        state.lastSeq = 0;
        (t.messages || []).forEach(upsertState);
        renderFeed();
      } else {
        var d = await api('/api/messages?channel=' + encodeURIComponent(state.current) + '&after_seq=' + state.lastSeq + '&limit=200');
        var ms = d.messages || [];
        if (ms.length) { ms.forEach(upsertState); renderFeed(); }
      }
    } catch (e) {}
  }

  function upsertState(msg){
    if (!msg || !msg.id) return;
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
    $('feed').innerHTML = state.messages.map(renderMessage).join('');
  }
  // LINE-style read receipts: an agent has read a message when its channel
  // cursor (last_read_seq from /api/status) reached the message seq, or it
  // acked the message. Sender is excluded.
  function renderReads(m){
    var agents = ((state.status && state.status.agents) || []).filter(function(a){
      return a.role === 'muse' && !a.revoked_at && a.id !== m.sender_id;
    });
    if (!agents.length) return '';
    var acked = {};
    (m.acks || []).forEach(function(a){ acked[a.agent_id] = true; });
    var readCount = 0;
    var chips = agents.map(function(a){
      var cur = (state.cursors[a.id] || {})[m.channel_id];
      var read = acked[a.id] || (typeof cur === 'number' && cur >= m.seq);
      if (read) readCount++;
      return '<span class="read ' + (read ? 'yes' : 'no') + '">' + esc(a.id) + (read ? ' 既読' : ' 未読') + '</span>';
    }).join(' ');
    var all = readCount === agents.length;
    var label = all ? '全員既読' : ('既読 ' + readCount + '/' + agents.length);
    return '<div class="reads"><span class="rlabel' + (all ? ' all' : '') + '">' + label + '</span>' + chips + '</div>';
  }
  function renderMessage(m){
    var h = '<div class="msg t-' + esc(m.type) + '" data-msg-id="' + esc(m.id) + '">';
    h += '<div class="mhead"><span class="seq">#' + m.seq + '</span><span class="badge">' + esc(m.type) + '</span>';
    if (m.priority > 0) h += '<span class="badge prio p' + m.priority + '">P' + m.priority + '</span>';
    h += '<span class="sender">' + esc(m.sender_id) + '</span><span>' + esc(fmtDateTime(m.created_at)) + '</span>';
    if (m.thread_id) h += '<span class="badge">thread ' + esc(shortId(m.thread_id)) + '</span>';
    h += '</div>';
    if (m.body) h += '<div class="mbody">' + esc(m.body) + '</div>';
    var details = [];
    if (m.assignee_id) details.push('宛先: ' + esc(m.assignee_id));
    if (m.type === 'task') details.push('状態: <b>' + esc(m.task_status || 'todo') + '</b>');
    if (m.pointer) details.push('pointer: <code>' + esc(m.pointer) + '</code>');
    if (m.meta && m.meta.kind) details.push('kind: ' + esc(m.meta.kind));
    if (m.type === 'artifact' && m.meta && m.meta.name && m.meta.version && m.meta.filename && m.meta.r2_key) {
      var artVer = Number(m.meta.version);
      if (isFinite(artVer)) {
        var href = '/api/artifacts/' + encodeURIComponent(m.channel_id) + '/' + encodeURIComponent(m.meta.name) + '/v' + encodeURIComponent(String(Math.trunc(artVer))) + '/' + encodeURIComponent(m.meta.filename);
        details.push('artifact: <a href="' + href + '" target="_blank">' + esc(m.meta.name) + ' v' + esc(artVer) + ' / ' + esc(m.meta.filename) + '</a> sha256:' + esc(String(m.meta.sha256 || '').slice(0, 12)) + ' (' + esc(m.meta.size || '?') + 'B)');
      }
    }
    if (details.length) h += '<div class="mdetails">' + details.join(' · ') + '</div>';
    if (m.type === 'approval_request') {
      h += '<div class="approval">承認: <span class="badge appr-' + esc(m.approval_status || 'pending') + '">' + esc(m.approval_status || 'pending') + '</span>';
      if (m.approval_decided_by) h += ' by ' + esc(m.approval_decided_by) + ' @ ' + esc(fmtDateTime(m.approval_decided_at)) + (m.approval_note ? ' — ' + esc(m.approval_note) : '');
      if (m.approval_status === 'pending') {
        h += ' <input class="noteInput" data-note-for="' + esc(m.id) + '" placeholder="note (任意)">';
        h += ' <button data-action="approve" data-id="' + esc(m.id) + '">承認</button> <button data-action="deny" class="danger" data-id="' + esc(m.id) + '">拒否</button>';
      }
      h += '</div>';
    }
    if (m.meta && m.meta.copied) h += '<div class="copied">写した印: <code>' + esc(m.meta.copied.ref) + '</code> by ' + esc(m.meta.copied.by) + ' @ ' + esc(fmtDateTime(m.meta.copied.at)) + '</div>';
    if (m.meta && m.meta.promoted_to) h += '<div class="copied">decisionへ昇格済: <code>' + esc(shortId(m.meta.promoted_to)) + '</code></div>';
    if (m.meta && m.meta.source_id) h += '<div class="copied">source: <code>' + esc(shortId(m.meta.source_id)) + '</code></div>';
    var acks = m.acks || [];
    if (acks.length) {
      h += '<div class="acks">' + acks.map(function(a){
        return '<span class="ack ack-' + esc(a.state) + '">' + esc(a.agent_id) + ': ' + esc(a.state) + (a.note ? ' — ' + esc(a.note) : '') + '</span>';
      }).join(' ') + '</div>';
    }
    h += renderReads(m);
    h += '<div class="mact">';
    h += '<button data-action="reply" data-root="' + esc(m.thread_id || m.id) + '">返信</button> ';
    h += '<button data-action="thread" data-root="' + esc(m.thread_id || m.id) + '">スレッド表示</button> ';
    if (m.type === 'task') {
      ['todo', 'doing', 'done'].forEach(function(s){
        h += '<button data-action="task" data-id="' + esc(m.id) + '" data-status="' + s + '"' + (m.task_status === s ? ' class="on"' : '') + '>' + s + '</button> ';
      });
    }
    if (m.type !== 'decision' && !(m.meta && m.meta.promoted_to)) h += '<button data-action="promote" data-id="' + esc(m.id) + '">decision昇格</button> ';
    if (m.type === 'decision' && !(m.meta && m.meta.copied)) h += '<button data-action="copied" data-id="' + esc(m.id) + '">写した印</button> ';
    h += '<button data-action="delete" class="danger" data-id="' + esc(m.id) + '">削除</button>';
    h += '</div></div>';
    return h;
  }
  function renderThreadCtx(){
    var label = state.threadRoot ? ('thread ' + shortId(state.threadRoot)) : '';
    $('threadCtx').innerHTML = state.threadRoot ? ('<span>' + esc(label) + '</span> <button type="button" data-action="clearThread">解除</button>') : '';
    $('threadCtxHead').innerHTML = state.threadRoot ? ('<span>スレッド表示中: ' + esc(label) + '</span> <button type="button" data-action="clearThread">全表示に戻る</button>') : '';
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
        await reloadCurrent();
      } else if (action === 'task') {
        await api('/api/messages/' + encodeURIComponent(id) + '/task', { method: 'POST', body: { status: btn.getAttribute('data-status') } });
      } else if (action === 'promote') {
        var bodyText = window.prompt('decision 1行（空なら元本文を自動採用）', '');
        if (bodyText === null) return;
        await api('/api/messages/' + encodeURIComponent(id) + '/promote', { method: 'POST', body: bodyText.trim() ? { body: bodyText.trim() } : {} });
        await refreshStatus();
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
        if (ch && ch !== state.current) await selectChannel(ch);
        if (root) await openThread(root);
      }
    } catch (e) { window.alert(e.message); }
  }
  $('feed').addEventListener('click', handleActionClick);
  $('pendingList').addEventListener('click', handleActionClick);
  $('searchResults').addEventListener('click', handleActionClick);
  $('threadCtx').addEventListener('click', handleActionClick);
  $('threadCtxHead').addEventListener('click', handleActionClick);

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

  async function refreshStatus(){
    try {
      var st = await api('/api/status');
      state.status = st;
      var cursors = {};
      (st.cursors || []).forEach(function(c){
        if (!cursors[c.agent_id]) cursors[c.agent_id] = {};
        cursors[c.agent_id][c.channel_id] = c.last_seq;
      });
      state.cursors = cursors;
      var sig = JSON.stringify(cursors);
      if (sig !== state.readSig) {
        state.readSig = sig;
        if (state.messages.length) {
          var f = $('feed');
          var near = isNearBottom();
          var top = f.scrollTop;
          renderFeed();
          f.scrollTop = near ? f.scrollHeight : top;
        }
      }
      state.paused = !!st.paused;
      state.pending = st.pending_approvals || [];
      renderPause();
      renderAgents(st);
      renderPending();
      var dl = $('agentList');
      dl.innerHTML = (st.agents || []).filter(function(a){ return a.role === 'muse' && !a.revoked_at; }).map(function(a){
        return '<option value="' + esc(a.id) + '">';
      }).join('');
    } catch (e) {}
  }
  function renderAgents(st){
    var agents = (st.agents || []).filter(function(a){ return a.role === 'muse'; });
    var html = '';
    if (st.paused) html += '<span class="agentChip paused">停止スイッチ ON: agent の送信と起床を停止中</span>';
    if (!agents.length) html += '<span class="muted">agent 未登録（POST /api/setup で作成）</span>';
    agents.forEach(function(a){
      var s = a.status;
      var cls = 'agentChip';
      var info;
      if (!s) { cls += ' off'; info = '未接続'; }
      else {
        info = '最終成功 ' + fmtDateTime(s.last_success_at) + ' / 次回予定 ' + fmtDateTime(s.next_planned_at);
        if (a.silent && a.silent.silent) {
          cls += ' dead';
          info += ' / 無言死: ' + Math.round((a.silent.overdue_ms || 0) / 1000) + 's 超過 (猶予 ' + Math.round((a.silent.grace_ms || 0) / 1000) + 's)';
        } else {
          cls += ' alive';
          info += ' / alive';
        }
      }
      if (a.revoked_at) cls += ' revoked';
      html += '<span class="' + cls + '"><b>' + esc(a.name) + '</b>' + (a.revoked_at ? ' (revoked)' : '') + ' — ' + esc(info) + '</span>';
    });
    $('agentStatus').innerHTML = html;
  }
  function renderPending(){
    var pend = state.pending || [];
    $('pendingCount').textContent = String(pend.length);
    if (!pend.length) { $('pendingList').innerHTML = '<div class="muted">なし</div>'; return; }
    $('pendingList').innerHTML = pend.map(function(p){
      return '<div class="pendingCard">' +
        '<div><b>' + esc(p.sender_id) + '</b> [' + esc(p.channel_id) + '] ' + esc(fmtDateTime(p.created_at)) + '</div>' +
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
          '<b>#' + m.seq + '</b> [' + esc(m.channel_id) + '] ' + esc(m.type) + ' from ' + esc(m.sender_id) + ' — ' + esc(m.snippet || m.body) + '</div>';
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

  async function sendMessage(){
    var type = $('cType').value;
    var payload = {
      channel_id: state.current,
      type: type,
      body: $('cBody').value,
      priority: Number($('cPriority').value),
      idempotency_key: uuid()
    };
    var assignee = $('cAssignee').value.trim();
    if (assignee) payload.assignee_id = assignee;
    var pointer = $('cPointer').value.trim();
    if (pointer) payload.pointer = pointer;
    if (type === 'task') payload.task_status = $('cTaskStatus').value;
    if (state.threadRoot) payload.thread_id = state.threadRoot;
    try {
      var res = await api('/api/messages', { method: 'POST', body: payload });
      $('cBody').value = '';
      $('cPointer').value = '';
      if (res.message && res.message.channel_id === state.current) onLiveMessage(res.message);
      await refreshStatus();
    } catch (e) { window.alert(e.message); }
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
