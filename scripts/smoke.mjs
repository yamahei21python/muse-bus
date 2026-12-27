#!/usr/bin/env node
// End-to-end smoke test against a running muse-bus (local `wrangler dev` or deployed).
// Usage: node scripts/smoke.mjs [baseUrl] [ownerToken]
//   baseUrl default http://127.0.0.1:8787, ownerToken default dev-owner-token

import { createHash, randomUUID } from 'node:crypto';

const base = (process.argv[2] || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const ownerToken = process.argv[3] || 'dev-owner-token';

let passed = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log(`PASS ${name}`);
  } else {
    failures.push(name);
    console.log(`FAIL ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
  }
}

async function call(method, path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  const init = { method, headers };
  if (opts.body !== undefined) {
    if (opts.body instanceof Uint8Array) {
      init.body = opts.body;
    } else {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
  }
  const res = await fetch(base + path, init);
  if (opts.raw) return { status: res.status, res, headers: res.headers };
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json, headers: res.headers };
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

async function baselineRead(token, channels) {
  for (const c of channels) {
    const tail = await call('GET', `/api/messages?channel=${encodeURIComponent(c.id)}&tail=1&limit=1`, { token });
    const msgs = (tail.json && tail.json.messages) || [];
    const latest = msgs.length ? msgs[msgs.length - 1].seq : 0;
    if (latest > 0) {
      await call('POST', '/api/cursors', { token, body: { channel_id: c.id, last_seq: latest } });
    }
  }
}

async function openWs(channel, token) {
  const u = new URL(base);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/api/ws';
  u.search = `?channel=${encodeURIComponent(channel)}`;
  const events = [];
  const ws = new WebSocket(u.toString(), ['muse-bus', `bearer.${token}`]);
  ws.addEventListener('message', (ev) => {
    try { events.push(JSON.parse(ev.data)); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ws open timeout')), 5000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('ws error')); });
  });
  return { ws, events };
}

async function waitFor(fn, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

async function main() {
  const health = await call('GET', '/health');
  check('health', health.status === 200 && health.json && health.json.ok === true, health);

  // --- web UI: Enter-to-send composer + read receipts markup ---
  const appRes = await fetch(base + '/app');
  const appHtml = await appRes.text();
  check('app serves 200 html', appRes.status === 200 && appHtml.includes('muse-bus'), { status: appRes.status });
  check(
    'composer is Enter to send, Shift+Enter newline, IME-safe',
    appHtml.includes('Enter で送信、Shift+Enter で改行') &&
      appHtml.includes('compositionstart') &&
      appHtml.includes('isComposing') &&
      appHtml.includes('keyCode === 229'),
  );
  check('read receipt UI present', appHtml.includes('既読') && appHtml.includes('未読') && appHtml.includes('renderReads'));
  // Regression: a slow fetch for the previous channel must not overwrite the
  // feed after switching channels (general messages shown under #decisions).
  check(
    'channel switch discards stale loads',
    appHtml.includes('loadGen') &&
      appHtml.includes('gen !== state.loadGen') &&
      appHtml.includes('msg.channel_id !== state.current'),
  );

  // --- owner login (cookie) ---
  const badLogin = await call('POST', '/api/owner/login', { body: { token: 'wrong-token' } });
  check('owner login rejects wrong token', badLogin.status === 401);
  const login = await call('POST', '/api/owner/login', { body: { token: ownerToken } });
  const setCookie = login.headers.get('set-cookie') || '';
  const cookie = setCookie.split(';')[0];
  check('owner login sets cookie', login.status === 200 && cookie.startsWith('muse_owner='), { status: login.status, setCookie });
  const meCookie = await call('GET', '/api/owner/me', { cookie });
  check('owner cookie auth works', meCookie.status === 200 && meCookie.json.owner === true);

  // --- setup + tokens ---
  const setup = await call('POST', '/api/setup', { token: ownerToken, body: {} });
  check('setup succeeds', setup.status === 200 && setup.json && setup.json.ok === true, setup.json);
  const tokens = {};
  for (const a of (setup.json && setup.json.agents) || []) {
    if (a.token) tokens[a.id] = a.token;
  }
  for (const id of ['muse-mac', 'muse-oppo', 'muse-x']) {
    if (!tokens[id]) {
      const rot = await call('POST', `/api/agents/${id}/rotate`, { token: ownerToken });
      check(`rotate ${id} for token`, rot.status === 200 && typeof rot.json.token === 'string', rot.json);
      tokens[id] = rot.json.token;
    }
  }
  const MAC = tokens['muse-mac'];
  const OPPO = tokens['muse-oppo'];
  const X = tokens['muse-x'];
  check('all three agent tokens available', !!(MAC && OPPO && X));

  // --- fresh channel ---
  const channelId = 'smoke-' + randomUUID().replace(/-/g, '').slice(0, 8);
  const chCreate = await call('POST', '/api/channels', { token: ownerToken, body: { id: channelId, topic: 'smoke test' } });
  check('create channel', chCreate.status === 201, chCreate.json);

  const channelsRes = await call('GET', '/api/channels', { token: ownerToken });
  const channels = (channelsRes.json && channelsRes.json.channels) || [];
  await baselineRead(OPPO, channels);
  await baselineRead(X, channels);

  // --- WebSocket fanout ---
  let wsHandle = null;
  try {
    wsHandle = await openWs(channelId, ownerToken);
    check('websocket connects', !!wsHandle);
  } catch (err) {
    check('websocket connects', false, String(err && err.message));
  }

  // --- discuss + idempotency ---
  const key1 = 'smoke-' + randomUUID();
  const body1 = 'smoke discuss alpha-' + randomUUID().slice(0, 8);
  const m1 = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'discuss', body: body1, idempotency_key: key1 },
  });
  check('send discuss (201)', m1.status === 201 && m1.json.message && m1.json.deduplicated === false, m1.json);
  const discussId = m1.json && m1.json.message ? m1.json.message.id : '';

  const m1dup = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'discuss', body: body1, idempotency_key: key1 },
  });
  check(
    'idempotent retry dedup',
    m1dup.status === 200 && m1dup.json.deduplicated === true && m1dup.json.message.id === discussId,
    m1dup.json,
  );

  if (wsHandle) {
    const pushed = await waitFor(() => wsHandle.events.find((e) => e.kind === 'message' && e.message && e.message.id === discussId));
    check('websocket receives live message', !!pushed);
  }

  // --- signal / unread / cursor ---
  const sigOpp0 = await call('GET', '/api/signal', { token: OPPO });
  check(
    'oppo signal sees unread + required fields',
    sigOpp0.status === 200 && sigOpp0.json.unread >= 1 && sigOpp0.json.channels.some((c) => c.channel_id === channelId && c.unread >= 1) && typeof sigOpp0.json.key === 'string',
    sigOpp0.json,
  );
  const unreadOpp = await call('GET', '/api/messages?unread=1&limit=50', { token: OPPO });
  const unreadIds = ((unreadOpp.json && unreadOpp.json.messages) || []).map((m) => m.id);
  check('unread endpoint includes discuss', unreadOpp.status === 200 && unreadIds.includes(discussId));
  const sigOppAuto = await call('GET', '/api/signal', { token: OPPO });
  check(
    'unread fetch auto-advances cursor (systemic read receipt)',
    sigOppAuto.status === 200 && sigOppAuto.json.channels.find((c) => c.channel_id === channelId).unread === 0,
    sigOppAuto.json,
  );
  await call('POST', '/api/cursors', { token: OPPO, body: { channel_id: channelId, last_seq: m1.json.message.seq } });
  const sigOpp1 = await call('GET', '/api/signal', { token: OPPO });
  check(
    'cursor advance clears unread',
    sigOpp1.status === 200 && sigOpp1.json.channels.find((c) => c.channel_id === channelId).unread === 0,
    sigOpp1.json,
  );
  // owner status carries all agent cursors for read receipts
  const statusCursors = await call('GET', '/api/status', { token: ownerToken });
  const oppoCursor = ((statusCursors.json && statusCursors.json.cursors) || []).find(
    (c) => c.agent_id === 'muse-oppo' && c.channel_id === channelId,
  );
  const statusVer = await call('GET', '/api/status/version', { token: ownerToken });
  const statusVerAgent = await call('GET', '/api/status/version', { token: MAC });
  check(
    'status/version owner-only cheap poll returns numeric version',
    statusVer.status === 200 && typeof statusVer.json.version === 'number' && statusVerAgent.status === 403,
    { owner: statusVer.json, agent: statusVerAgent.status },
  );
  await call('POST', '/api/heartbeat', {
    token: OPPO,
    body: { interval_ms: 15000, usage: { weekly_used_pct: 6, reset_at: '2027-01-01T11:02:00.000Z', extra_text: '追加残り48億トークン' } },
  });
  const statusUsage = await call('GET', '/api/status', { token: ownerToken });
  const oppoView = ((statusUsage.json && statusUsage.json.agents) || []).find((a) => a.id === 'muse-oppo');
  check(
    'heartbeat usage report shows in owner status',
    !!oppoView && oppoView.status && oppoView.status.usage_weekly_used_pct === 6 && !!oppoView.status.usage_reported_at,
    oppoView && oppoView.status,
  );
  // --- Phase A: limited agent peer status ---
  const peersRes = await call('GET', '/api/peers', { token: MAC });
  const oppoPeer = ((peersRes.json && peersRes.json.peers) || []).find((p) => p.id === 'muse-oppo');
  const peerKeys = Object.keys(oppoPeer || {}).sort().join(',');
  check(
    'agent /api/peers returns limited status (id/alive/last/next/remaining/reset)',
    peersRes.status === 200 &&
      !!oppoPeer &&
      oppoPeer.state === 'alive' &&
      !!oppoPeer.last_success_at &&
      !!oppoPeer.next_planned_at &&
      oppoPeer.weekly_remaining_pct === 94 &&
      oppoPeer.weekly_reset_at === '2027-01-01T11:02:00.000Z' &&
      oppoPeer.usage_stale === false &&
      peerKeys ===
        'id,last_seen_at,last_success_at,next_planned_at,state,unread_by_channel,unread_total,usage_reported_at,usage_stale,weekly_remaining_pct,weekly_reset_at' &&
      !!oppoPeer.last_seen_at &&
      typeof oppoPeer.unread_total === 'number' &&
      Array.isArray(oppoPeer.unread_by_channel),
    { status: peersRes.status, oppoPeer, peerKeys },
  );
  const peersSerialized = JSON.stringify(peersRes.json || {});
  check(
    'agent /api/peers contains no approval/cursor/body/token/task fields',
    !/(approval|cursor|pending_approvals|token|"body"|task_status|"last_seq")/.test(peersSerialized) &&
      !((peersRes.json && peersRes.json.peers) || []).some((p) => p.id === 'owner'),
    peersRes.json,
  );
  const peersOwner = await call('GET', '/api/peers', { token: ownerToken });
  check('owner token rejected on agent-only /api/peers', peersOwner.status === 403 && peersOwner.json.error === 'agent_only', peersOwner.json);
  await call('POST', '/api/heartbeat', {
    token: OPPO,
    body: { interval_ms: 15000, usage: { weekly_used_pct: 43, reset_at: '2027-01-01T11:02:00.000Z', reported_at: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString() } },
  });
  const peersStale = await call('GET', '/api/peers', { token: MAC });
  const oppoStalePeer = ((peersStale.json && peersStale.json.peers) || []).find((p) => p.id === 'muse-oppo');
  check(
    'peers flags usage older than 6h as stale and withholds remaining%',
    !!oppoStalePeer && oppoStalePeer.usage_stale === true && oppoStalePeer.weekly_remaining_pct === null,
    oppoStalePeer,
  );
  await call('POST', '/api/heartbeat', {
    token: OPPO,
    body: { interval_ms: 15000, usage: { weekly_used_pct: 6, reset_at: '2027-01-01T11:02:00.000Z' } },
  });
  check(
    'owner status exposes agent cursors for read receipts',
    statusCursors.status === 200 && !!oppoCursor && oppoCursor.last_seq >= m1.json.message.seq,
    statusCursors.json && statusCursors.json.cursors,
  );
  const cursorBack = await call('POST', '/api/cursors', { token: OPPO, body: { channel_id: channelId, last_seq: 0 } });
  const sigOpp2 = await call('GET', '/api/signal', { token: OPPO });
  if (wsHandle) {
    const readPushed = await waitFor(() =>
      wsHandle.events.find(
        (e) => e.kind === 'read' && e.agent_id === 'muse-oppo' && e.channel_id === channelId && e.last_seq >= m1.json.message.seq,
      ),
    );
    check('websocket receives instant read receipt on cursor advance', !!readPushed, wsHandle.events.filter((e) => e.kind === 'read'));
    wsHandle.ws.close();
  }
  check(
    'cursor cannot move backwards',
    cursorBack.status === 200 && sigOpp2.json.channels.find((c) => c.channel_id === channelId).unread === 0,
    cursorBack.json,
  );

  // --- thread + loop guard ---
  const root = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'discuss', body: 'loop-root', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('thread root created', root.status === 201, root.json);
  const rootId = root.json.message.id;
  let agentSuccess = 1; // root counts
  let blocked = null;
  for (let i = 0; i < 35; i++) {
    const token = i % 2 === 0 ? OPPO : MAC;
    const r = await call('POST', '/api/messages', {
      token,
      body: {
        channel_id: channelId,
        type: 'discuss',
        body: 'loop reply ' + i,
        thread_id: rootId,
        idempotency_key: 'smoke-' + randomUUID(),
      },
    });
    if (r.status === 201) agentSuccess++;
    else { blocked = r; break; }
  }
  check(
    'autonomous loop limit blocks after 30 agent messages',
    agentSuccess === 30 && blocked && blocked.status === 429 && blocked.json.error === 'autonomous_loop_limit',
    { agentSuccess, blocked: blocked && blocked.json },
  );
  const ownerReply = await call('POST', '/api/messages', {
    token: ownerToken,
    body: { channel_id: channelId, type: 'discuss', body: 'owner chimes in', thread_id: rootId, idempotency_key: 'smoke-' + randomUUID() },
  });
  check('owner can post in capped thread', ownerReply.status === 201, ownerReply.json);
  const afterOwner = await call('POST', '/api/messages', {
    token: OPPO,
    body: { channel_id: channelId, type: 'discuss', body: 'after owner', thread_id: rootId, idempotency_key: 'smoke-' + randomUUID() },
  });
  check('owner reply resets loop guard', afterOwner.status === 201, afterOwner.json);
  const threadView = await call('GET', `/api/messages?thread=${rootId}`, { token: X });
  check('thread view includes root + replies', threadView.status === 200 && threadView.json.messages.length >= 12, { n: threadView.json.messages && threadView.json.messages.length });

  // --- validation failures ---
  const badNotify = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'notify', body: 'wake', assignee_id: 'muse-oppo', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('notify without pointer rejected', badNotify.status === 400 && (badNotify.json.errors || []).includes('notify_needs_pointer'), badNotify.json);
  const badTask = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'task', body: 'x', task_status: 'todo', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('task without assignee rejected', badTask.status === 400 && (badTask.json.errors || []).includes('assignee_required'), badTask.json);
  const chattyTask = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'task', body: 'x', assignee_id: 'muse-oppo', task_status: 'todo', meta: { chat: 'hi' }, idempotency_key: 'smoke-' + randomUUID() },
  });
  check('task chat meta rejected by type', chattyTask.status === 400 && (chattyTask.json.errors || []).includes('meta_key_not_allowed:chat'), chattyTask.json);
  const longTask = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'task', body: 'x'.repeat(281), assignee_id: 'muse-oppo', task_status: 'todo', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('task body > 280 rejected', longTask.status === 400 && (longTask.json.errors || []).includes('body_too_long'), longTask.json);
  const multilineDecision = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'decision', body: 'line1\nline2', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('multiline decision rejected', multilineDecision.status === 400 && (multilineDecision.json.errors || []).includes('decision_must_be_single_line'), multilineDecision.json);

  // --- task + ack lifecycle ---
  const sigBefore = await call('GET', '/api/signal', { token: OPPO });
  const pendingBefore = sigBefore.json.pending_tasks;
  const task = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'task', body: 'prepare things', assignee_id: 'muse-oppo', task_status: 'todo', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('task created', task.status === 201 && task.json.message.task_status === 'todo', task.json);
  const taskId = task.json.message.id;
  const taskDispatch = task.json.message.dispatch_id;
  check('task has initial dispatch_id', typeof taskDispatch === 'string' && taskDispatch.startsWith('dsp_'), task.json.message);
  const sigTask = await call('GET', '/api/signal', { token: OPPO });
  check(
    'signal flags required ack + pending task',
    sigTask.json.required_ack_ids.includes(taskId) && sigTask.json.pending_tasks === pendingBefore + 1,
    { required: sigTask.json.required_ack_ids, pending: sigTask.json.pending_tasks, pendingBefore },
  );

  const ackWrongAgent = await call('POST', `/api/messages/${taskId}/ack`, { token: X, body: { state: 'working' } });
  check('non-assignee ack rejected', ackWrongAgent.status === 403 && ackWrongAgent.json.error === 'task_ack_assignee_only', ackWrongAgent.json);
  const ackNoState = await call('POST', `/api/messages/${taskId}/ack`, { token: OPPO, body: {} });
  check('ack without state rejected', ackNoState.status === 400 && (ackNoState.json.errors || []).includes('ack_state_required'), ackNoState.json);
  const ackCantNoNote = await call('POST', `/api/messages/${taskId}/ack`, { token: OPPO, body: { state: 'cant' } });
  check('cant ack without reason rejected', ackCantNoNote.status === 400 && (ackCantNoNote.json.errors || []).includes('cant_requires_reason'), ackCantNoNote.json);
  const ackWorking = await call('POST', `/api/messages/${taskId}/ack`, { token: OPPO, body: { state: 'working' } });
  check('ack working accepted', ackWorking.status === 200 && ackWorking.json.ack.state === 'working', ackWorking.json);
  const macEvents = await call('GET', '/api/events?limit=100', { token: MAC });
  const ackEvent = ((macEvents.json && macEvents.json.events) || []).find((e) => e.reason === 'ack' && e.message_id === taskId);
  check(
    'sender gets ack event with updated message',
    macEvents.status === 200 &&
      !!ackEvent &&
      !!ackEvent.message &&
      ackEvent.message.task_status === 'doing' &&
      ackEvent.message.acks.some((a) => a.state === 'working'),
    macEvents.json,
  );
  const maxEventSeq = ((macEvents.json && macEvents.json.events) || []).reduce((mx, e) => Math.max(mx, e.seq), 0);
  const seen = await call('POST', '/api/events/seen', { token: MAC, body: { last_seq: maxEventSeq } });
  check('event cursor advances', seen.status === 200 && seen.json.cursor.last_seq === maxEventSeq, seen.json);
  const sigMacAfterSeen = await call('GET', '/api/signal', { token: MAC });
  check('signal updates cleared after seen', sigMacAfterSeen.json.updates === 0, { updates: sigMacAfterSeen.json.updates });
  const taskAfterAck = await call('GET', `/api/messages/${taskId}`, { token: OPPO });
  check(
    'working ack auto-moves task todo -> doing',
    taskAfterAck.status === 200 && taskAfterAck.json.message.task_status === 'doing' && taskAfterAck.json.message.acks.length === 1,
    taskAfterAck.json,
  );
  const ackCant = await call('POST', `/api/messages/${taskId}/ack`, { token: OPPO, body: { state: 'cant', note: 'blocked on X' } });
  check('cant ack with reason accepted', ackCant.status === 200 && ackCant.json.ack.state === 'cant' && ackCant.json.ack.note === 'blocked on X', ackCant.json);
  const taskDone = await call('POST', `/api/messages/${taskId}/task`, {
    token: OPPO,
    body: {
      status: 'done',
      dispatch_id: taskDispatch,
      idempotency_key: 'smoke-done-' + randomUUID(),
      worker_done: {
        outcome: 'succeeded',
        summary: 'prepared things',
        files_modified: ['things.txt'],
        test_results: 'smoke ok',
        remaining: 'none',
      },
    },
  });
  check('assignee marks task done with worker_done', taskDone.status === 200 && taskDone.json.message.task_status === 'done', taskDone.json);
  const sigMacTaskUpdate = await call('GET', '/api/signal', { token: MAC });
  check(
    'task status change reaches sender via updates',
    sigMacTaskUpdate.json.updates >= 1 &&
      sigMacTaskUpdate.json.update_items.some((e) => e.message_id === taskId && e.reason === 'task'),
    sigMacTaskUpdate.json,
  );
  const macEvents2 = await call('GET', '/api/events?limit=100', { token: MAC });
  const ev2max = ((macEvents2.json && macEvents2.json.events) || []).reduce((mx, e) => Math.max(mx, e.seq), 0);
  if (ev2max > maxEventSeq) await call('POST', '/api/events/seen', { token: MAC, body: { last_seq: ev2max } });
  const taskDoneByWrong = await call('POST', `/api/messages/${taskId}/task`, { token: X, body: { status: 'todo' } });
  check('non-assignee task update rejected', taskDoneByWrong.status === 403, taskDoneByWrong.json);
  const sigAfterTask = await call('GET', '/api/signal', { token: OPPO });
  check('pending task count back to baseline', sigAfterTask.json.pending_tasks === pendingBefore, { after: sigAfterTask.json.pending_tasks, pendingBefore });

  // --- approval flow ---
  const approval = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'approval_request', body: 'approve smoke deploy?', idempotency_key: 'smoke-' + randomUUID() },
  });
  check(
    'approval_request created (pending, assignee owner, priority 1)',
    approval.status === 201 && approval.json.message.approval_status === 'pending' && approval.json.message.assignee_id === 'owner' && approval.json.message.priority === 1,
    approval.json,
  );
  const approvalId = approval.json.message.id;
  const statusPending = await call('GET', '/api/status', { token: ownerToken });
  check(
    'owner status lists pending approval',
    statusPending.status === 200 && statusPending.json.pending_approvals.some((p) => p.id === approvalId),
    statusPending.json,
  );
  const agentDecide = await call('POST', `/api/approvals/${approvalId}/decision`, { token: OPPO, body: { decision: 'approved' } });
  check('agent token cannot decide approval', agentDecide.status === 403 && agentDecide.json.error === 'owner_only', agentDecide.json);
  const agentAckApproval = await call('POST', `/api/messages/${approvalId}/ack`, { token: OPPO, body: { state: 'no_reply' } });
  check('agent cannot ack owner approval_request', agentAckApproval.status === 403 && agentAckApproval.json.error === 'approval_owner_only', agentAckApproval.json);
  const ownerDecide = await call('POST', `/api/approvals/${approvalId}/decision`, { token: ownerToken, body: { decision: 'approved', note: 'ok go' } });
  check(
    'owner approves (cookie/token) + requester notify',
    ownerDecide.status === 200 && ownerDecide.json.message.approval_status === 'approved' && ownerDecide.json.notification && ownerDecide.json.notification.assignee_id === 'muse-mac',
    ownerDecide.json,
  );
  const redecide = await call('POST', `/api/approvals/${approvalId}/decision`, { token: ownerToken, body: { decision: 'denied' } });
  check('second decision returns 409', redecide.status === 409 && redecide.json.error === 'already_decided', redecide.json);
  const macSignal = await call('GET', '/api/signal', { token: MAC });
  const notifId = ownerDecide.json.notification && ownerDecide.json.notification.id;
  check('requester signal flags approval notify ack', macSignal.json.required_ack_ids.includes(notifId), macSignal.json.required_ack_ids);
  const macUnread = await call('GET', '/api/messages?unread=1&limit=50', { token: MAC });
  const notifMsg = ((macUnread.json && macUnread.json.messages) || []).find((m) => m.id === notifId);
  check(
    'requester unread includes notify with pointer',
    !!notifMsg && notifMsg.assignee_id === 'muse-mac' && notifMsg.pointer === `message:${approvalId}`,
    notifMsg,
  );
  const ackNotif = await call('POST', `/api/messages/${notifId}/ack`, { token: MAC, body: { state: 'no_reply' } });
  check('requester acks notify no_reply', ackNotif.status === 200 && ackNotif.json.ack.state === 'no_reply', ackNotif.json);

  // --- decision / copied / promote ---
  const decisionByOther = await call('POST', '/api/messages', {
    token: OPPO,
    body: { channel_id: channelId, type: 'decision', body: 'not allowed', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('non-writer decision rejected', decisionByOther.status === 403 && decisionByOther.json.error === 'decision_writer_only', decisionByOther.json);
  const decision = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'decision', body: 'adopt muse-bus for the three muses', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('writer decision accepted', decision.status === 201 && decision.json.message.type === 'decision', decision.json);
  const decisionId = decision.json.message.id;
  const copiedBad = await call('POST', `/api/messages/${discussId}/copied`, { token: MAC, body: { ref: 'x' } });
  check('copied mark only on decision', copiedBad.status === 400 && copiedBad.json.error === 'only_decision_can_be_marked_copied', copiedBad.json);
  const copiedByOther = await call('POST', `/api/messages/${decisionId}/copied`, { token: OPPO, body: { ref: 'x' } });
  check('non-writer copied mark rejected', copiedByOther.status === 403, copiedByOther.json);
  const copiedOk = await call('POST', `/api/messages/${decisionId}/copied`, { token: MAC, body: { ref: 'muse-brain@abc123:decisions.md#L1' } });
  check(
    'copied mark recorded',
    copiedOk.status === 200 && copiedOk.json.message.meta.copied && copiedOk.json.message.meta.copied.ref === 'muse-brain@abc123:decisions.md#L1',
    copiedOk.json,
  );

  const promoteSrc = await call('POST', '/api/messages', {
    token: OPPO,
    body: { channel_id: channelId, type: 'discuss', body: 'we should standardize on one bus for muses', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('promote source created', promoteSrc.status === 201, promoteSrc.json);
  const promoteSrcId = promoteSrc.json.message.id;
  const promoteByOther = await call('POST', `/api/messages/${promoteSrcId}/promote`, { token: OPPO, body: {} });
  check('non-writer promote rejected', promoteByOther.status === 403, promoteByOther.json);
  const promoted = await call('POST', `/api/messages/${promoteSrcId}/promote`, { token: MAC, body: {} });
  check(
    'promote creates decision with source_id + marks source',
    promoted.status === 201 && promoted.json.message.type === 'decision' && promoted.json.message.meta.source_id === promoteSrcId,
    promoted.json,
  );
  const srcAfter = await call('GET', `/api/messages/${promoteSrcId}`, { token: OPPO });
  check('source meta.promoted_to set', srcAfter.status === 200 && srcAfter.json.message.meta.promoted_to === promoted.json.message.id, srcAfter.json);
  const promotedAgain = await call('POST', `/api/messages/${promoteSrcId}/promote`, { token: MAC, body: {} });
  check(
    'promote retry is deduplicated',
    promotedAgain.status === 200 && promotedAgain.json.deduplicated === true && promotedAgain.json.message.id === promoted.json.message.id,
    promotedAgain.json,
  );
  const oppoEvents = await call('GET', '/api/events?limit=100', { token: OPPO });
  check(
    'source sender gets promoted event',
    oppoEvents.status === 200 && (oppoEvents.json.events || []).some((e) => e.reason === 'promoted' && e.message_id === promoteSrcId),
    oppoEvents.json,
  );
  const promoteSrc2 = await call('POST', '/api/messages', {
    token: OPPO,
    body: { channel_id: channelId, type: 'discuss', body: 'promote then delete decision', idempotency_key: 'smoke-' + randomUUID() },
  });
  const p2 = await call('POST', `/api/messages/${promoteSrc2.json.message.id}/promote`, { token: MAC, body: {} });
  const delDec = await call('DELETE', `/api/messages/${p2.json.message.id}`, { token: ownerToken });
  const p2again = await call('POST', `/api/messages/${promoteSrc2.json.message.id}/promote`, { token: MAC, body: {} });
  check(
    'promote works again if previous decision was tombstoned',
    delDec.status === 200 && p2again.status === 201 && p2again.json.message.id !== p2.json.message.id,
    { del: delDec.status, again: p2again.json },
  );

  // --- artifacts ---
  const artName = 'spec';
  const artV1 = Buffer.from('# spec v1\n' + randomUUID(), 'utf8');
  const artPath1 = `/api/artifacts/${channelId}/${artName}/v1/spec.md`;
  const put1 = await call('PUT', artPath1, {
    token: MAC,
    body: new Uint8Array(artV1),
    headers: { 'content-type': 'text/markdown' },
  });
  check(
    'artifact upload v1 (201)',
    put1.status === 201 && put1.json.artifact.sha256 === sha256Hex(artV1) && put1.json.artifact.size === artV1.length,
    put1.json,
  );
  const put1Dup = await call('PUT', artPath1, {
    token: MAC,
    body: new Uint8Array(artV1),
    headers: { 'content-type': 'text/markdown' },
  });
  check('artifact identical re-upload dedup', put1Dup.status === 200 && put1Dup.json.deduplicated === true, put1Dup.json);
  const put1Diff = await call('PUT', artPath1, {
    token: OPPO,
    body: new Uint8Array(Buffer.from('different content', 'utf8')),
    headers: { 'content-type': 'text/markdown' },
  });
  check('artifact overwrite blocked (409)', put1Diff.status === 409 && put1Diff.json.error === 'artifact_version_immutable', put1Diff.json);
  const getArt = await call('GET', artPath1, { cookie, raw: true });
  const getArtBytes = Buffer.from(await getArt.res.arrayBuffer());
  check(
    'artifact download via owner cookie matches bytes',
    getArt.status === 200 && getArtBytes.equals(artV1) && getArt.headers.get('x-content-sha256') === sha256Hex(artV1),
    { status: getArt.status, len: getArtBytes.length },
  );
  const getArtAgent = await call('GET', artPath1, { token: X, raw: true });
  check('artifact download via agent token', getArtAgent.status === 200);
  const artV2 = Buffer.from('spec v2 content', 'utf8');
  const put2 = await call('PUT', `/api/artifacts/${channelId}/${artName}/v2/spec.md`, {
    token: MAC,
    body: new Uint8Array(artV2),
    headers: { 'content-type': 'text/markdown' },
  });
  check('artifact v2 upload', put2.status === 201, put2.json);
  const artMsg = await call('POST', '/api/messages', {
    token: MAC,
    body: {
      channel_id: channelId,
      type: 'artifact',
      artifact: { name: artName, version: 1, filename: 'spec.md' },
      body: 'spec v1',
      idempotency_key: 'smoke-' + randomUUID(),
    },
  });
  check(
    'artifact message resolves metadata',
    artMsg.status === 201 && artMsg.json.message.meta.sha256 === sha256Hex(artV1) && artMsg.json.message.meta.version === 1 && !!artMsg.json.message.meta.r2_key,
    artMsg.json,
  );
  const artMissing = await call('POST', '/api/messages', {
    token: MAC,
    body: {
      channel_id: channelId,
      type: 'artifact',
      artifact: { name: 'nope', version: 1, filename: 'nope.bin' },
      idempotency_key: 'smoke-' + randomUUID(),
    },
  });
  check('artifact message for missing upload rejected', artMissing.status === 400 && artMissing.json.error === 'artifact_not_uploaded', artMissing.json);
  const artExternal = await call('POST', '/api/messages', {
    token: OPPO,
    body: {
      channel_id: channelId,
      type: 'artifact',
      pointer: 'https://box.example/share/xyz',
      body: 'external box artifact',
      meta: { name: 'evil', version: 1, filename: 'x', sha256: 'deadbeef', lineage: 'ok' },
      idempotency_key: 'smoke-' + randomUUID(),
    },
  });
  check(
    'artifact message with external pointer accepted + client artifact meta stripped',
    artExternal.status === 201 &&
      artExternal.json.message.pointer === 'https://box.example/share/xyz' &&
      artExternal.json.message.meta.name === undefined &&
      artExternal.json.message.meta.sha256 === undefined &&
      artExternal.json.message.meta.lineage === 'ok',
    artExternal.json,
  );

  // --- pause switch ---
  const pauseOn = await call('POST', '/api/control/pause', { token: ownerToken, body: { paused: true } });
  check('owner pauses', pauseOn.status === 200 && pauseOn.json.paused === true, pauseOn.json);
  const blockedSend = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'discuss', body: 'should be blocked', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('agent send blocked while paused (423)', blockedSend.status === 423 && blockedSend.json.error === 'agents_paused', blockedSend.json);
  const ownerSendPaused = await call('POST', '/api/messages', {
    token: ownerToken,
    body: { channel_id: channelId, type: 'discuss', body: 'owner still talks', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('owner send allowed while paused', ownerSendPaused.status === 201, ownerSendPaused.json);
  const sigPaused = await call('GET', '/api/signal', { token: MAC });
  check('signal reports paused', sigPaused.json.paused === true);
  const pauseOff = await call('POST', '/api/control/pause', { token: ownerToken, body: { paused: false } });
  check('owner resumes', pauseOff.status === 200 && pauseOff.json.paused === false, pauseOff.json);
  const sendAfterResume = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'discuss', body: 'back online', idempotency_key: 'smoke-' + randomUUID() },
  });
  check('agent send works after resume', sendAfterResume.status === 201, sendAfterResume.json);

  // --- search + tombstone ---
  const searchToken = 'zqtoken' + randomUUID().replace(/-/g, '').slice(0, 10);
  const searchMsg = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'discuss', body: `searchable ${searchToken} content`, idempotency_key: 'smoke-' + randomUUID() },
  });
  check('search fixture created', searchMsg.status === 201, searchMsg.json);
  const searchMsgId = searchMsg.json.message.id;
  const searchRes = await call('GET', `/api/search?q=${searchToken}`, { token: OPPO });
  check(
    'FTS search finds message with snippet',
    searchRes.status === 200 && (searchRes.json.messages || []).some((m) => m.id === searchMsgId && typeof m.snippet === 'string' && m.snippet.includes(searchToken)),
    searchRes.json,
  );
  const searchOp = await call('GET', '/api/search?q=' + encodeURIComponent(searchToken + ' OR'), { token: OPPO });
  check(
    'FTS handles operator words safely (no syntax error)',
    searchOp.status === 200 && Array.isArray(searchOp.json.messages) && !searchOp.json.messages.some((m) => m.id === searchMsgId),
    { status: searchOp.status, json: searchOp.json },
  );
  const delByAgent = await call('DELETE', `/api/messages/${searchMsgId}`, { token: MAC });
  check('agent cannot delete', delByAgent.status === 403, delByAgent.json);
  const delOk = await call('DELETE', `/api/messages/${searchMsgId}`, { token: ownerToken });
  check('owner tombstone delete', delOk.status === 200, delOk.json);
  const getDeleted = await call('GET', `/api/messages/${searchMsgId}`, { token: OPPO });
  check('deleted message returns 404', getDeleted.status === 404);
  const searchAfterDelete = await call('GET', `/api/search?q=${searchToken}`, { token: OPPO });
  check(
    'FTS removes tombstoned message',
    searchAfterDelete.status === 200 && !(searchAfterDelete.json.messages || []).some((m) => m.id === searchMsgId),
    searchAfterDelete.json,
  );

  // --- heartbeat + silent death ---
  const nowMs = Date.now();
  const hb1 = await call('POST', '/api/heartbeat', { token: MAC, body: { last_success_at: new Date(nowMs).toISOString(), next_planned_at: new Date(nowMs + 15000).toISOString(), interval_ms: 15000 } });
  check('heartbeat accepted', hb1.status === 200 && hb1.json.ok === true && typeof hb1.json.grace_ms === 'number', hb1.json);
  const st1 = await call('GET', '/api/status', { token: ownerToken });
  const mac1 = (st1.json.agents || []).find((a) => a.id === 'muse-mac');
  check('status shows agent last success + next planned + alive', !!mac1 && !!mac1.status && mac1.silent.silent === false, mac1);
  await call('POST', '/api/heartbeat', { token: MAC, body: { last_success_at: new Date(nowMs - 400000).toISOString(), next_planned_at: new Date(nowMs - 400000).toISOString(), interval_ms: 15000 } });
  const st2 = await call('GET', '/api/status', { token: ownerToken });
  const mac2 = (st2.json.agents || []).find((a) => a.id === 'muse-mac');
  check('silent death detected on overdue heartbeat', mac2 && mac2.silent.silent === true && mac2.silent.overdue_ms > 300000, mac2 && mac2.silent);
  const peersSilent = await call('GET', '/api/peers', { token: OPPO });
  const macPeerSilent = ((peersSilent.json && peersSilent.json.peers) || []).find((p) => p.id === 'muse-mac');
  check('peers reports silent peer (muse-mac overdue)', peersSilent.status === 200 && !!macPeerSilent && macPeerSilent.state === 'silent', macPeerSilent);
  await call('POST', '/api/heartbeat', { token: MAC, body: { last_success_at: new Date().toISOString(), next_planned_at: new Date(Date.now() + 15000).toISOString(), interval_ms: 15000 } });
  const st3 = await call('GET', '/api/status', { token: ownerToken });
  const mac3 = (st3.json.agents || []).find((a) => a.id === 'muse-mac');
  check('silent death clears after fresh heartbeat', mac3 && mac3.silent.silent === false, mac3 && mac3.silent);

  // --- auth boundaries + token rotation/revocation ---
  const sigOwner = await call('GET', '/api/signal', { token: ownerToken });
  check('signal rejects owner token', sigOwner.status === 403 && sigOwner.json.error === 'agent_only', sigOwner.json);
  const statusAgent = await call('GET', '/api/status', { token: MAC });
  check('status rejects agent token', statusAgent.status === 403 && statusAgent.json.error === 'owner_only', statusAgent.json);
  const agentsAgent = await call('GET', '/api/agents', { token: MAC });
  check('agents list stays owner_only for agent token', agentsAgent.status === 403 && agentsAgent.json.error === 'owner_only', agentsAgent.json);
  const eventsOwner = await call('GET', '/api/events', { token: ownerToken });
  check('events rejects owner token', eventsOwner.status === 403 && eventsOwner.json.error === 'agent_only', eventsOwner.json);
  const noAuth = await call('GET', '/api/messages?channel=' + channelId, {});
  check('missing auth rejected', noAuth.status === 401);
  const badBearer = await call('GET', '/api/messages?channel=' + channelId, { token: 'mb_deadbeef' });
  check('bad bearer rejected', badBearer.status === 401);

  const tmpAgent = 'smoke-tmp-' + randomUUID().slice(0, 6);
  const createdAgent = await call('POST', '/api/agents', { token: ownerToken, body: { name: tmpAgent } });
  check('create agent returns token once', createdAgent.status === 201 && /^mb_[0-9a-f]+$/.test(createdAgent.json.token || ''), createdAgent.json);
  const tmpTok1 = createdAgent.json.token;
  const tokCheck1 = await call('GET', '/api/channels', { token: tmpTok1 });
  check('new agent token works', tokCheck1.status === 200);
  const rotated = await call('POST', `/api/agents/${tmpAgent}/rotate`, { token: ownerToken });
  const tmpTok2 = rotated.json && rotated.json.token;
  const oldTok = await call('GET', '/api/channels', { token: tmpTok1 });
  const newTok = await call('GET', '/api/channels', { token: tmpTok2 });
  check('rotate invalidates old token, new works', oldTok.status === 401 && newTok.status === 200, { old: oldTok.status, neu: newTok.status });
  const revoked = await call('POST', `/api/agents/${tmpAgent}/revoke`, { token: ownerToken });
  const revokedTok = await call('GET', '/api/channels', { token: tmpTok2 });
  check('revoke invalidates token', revoked.status === 200 && revokedTok.status === 401, { revoked: revoked.status, check: revokedTok.status });

  // --- channel archive ---
  const archCh = 'smoke-arch-' + randomUUID().replace(/-/g, '').slice(0, 8);
  await call('POST', '/api/channels', { token: ownerToken, body: { id: archCh, topic: 'archive smoke' } });
  const archMsg = await call('POST', '/api/messages', { token: ownerToken, body: { channel_id: archCh, type: 'discuss', body: 'before archive', idempotency_key: 'smoke-' + randomUUID() } });
  check('archive: seed message posted', archMsg.status === 201, archMsg.json);
  const archByAgent = await call('POST', `/api/channels/${archCh}/archive`, { token: MAC, body: {} });
  check('archive: agent cannot archive', archByAgent.status === 403, archByAgent.json);
  const archRes = await call('POST', `/api/channels/${archCh}/archive`, { token: ownerToken, body: {} });
  check('archive: owner archives', archRes.status === 200 && archRes.json.archived === true && !!archRes.json.channel.archived_at, archRes.json);
  const archAgain = await call('POST', `/api/channels/${archCh}/archive`, { token: ownerToken, body: {} });
  check('archive: idempotent', archAgain.status === 200 && archAgain.json.changed === false, archAgain.json);
  const postArchived = await call('POST', '/api/messages', { token: ownerToken, body: { channel_id: archCh, type: 'discuss', body: 'nope', idempotency_key: 'smoke-' + randomUUID() } });
  check('archive: posting rejected 423', postArchived.status === 423 && postArchived.json.error === 'channel_archived', postArchived.json);
  const sigArch = await call('GET', '/api/signal', { token: OPPO });
  check('archive: excluded from signal', sigArch.status === 200 && !(sigArch.json.channels || []).some((c) => c.channel_id === archCh), sigArch.json && sigArch.json.channels);
  const unreadArch = await call('GET', '/api/messages?unread=1&channel=' + archCh, { token: OPPO });
  check('archive: excluded from unread', unreadArch.status === 200 && (unreadArch.json.messages || []).length === 0, unreadArch.json);
  const readArchived = await call('GET', `/api/messages?channel=${archCh}&tail=1&limit=10`, { token: ownerToken });
  check('archive: history still readable', readArchived.status === 200 && (readArchived.json.messages || []).length === 1, readArchived.json);
  const exportArch = await call('GET', `/api/channels/${archCh}/export?format=json`, { token: ownerToken });
  check('archive: export returns messages', exportArch.status === 200 && (exportArch.json.messages || []).length === 1 && exportArch.json.channel.id === archCh, exportArch.json && (exportArch.json.messages || []).length);
  const exportAgent = await call('GET', `/api/channels/${archCh}/export?format=json`, { token: MAC });
  check('archive: export follows read visibility', exportAgent.status === 200, exportAgent.json);
  const unarchRes = await call('POST', `/api/channels/${archCh}/unarchive`, { token: ownerToken, body: {} });
  check('archive: unarchive clears archived_at', unarchRes.status === 200 && unarchRes.json.channel.archived_at === null, unarchRes.json);
  const postAfterUnarch = await call('POST', '/api/messages', { token: ownerToken, body: { channel_id: archCh, type: 'discuss', body: 'back again', idempotency_key: 'smoke-' + randomUUID() } });
  check('archive: posting works after unarchive', postAfterUnarch.status === 201, postAfterUnarch.json);


  // --- Phase C1: idea board + manual claim ---
  const ideaAgentCreate = await call('POST', '/api/ideas', {
    token: MAC,
    body: { title: 'smoke idea ' + randomUUID().slice(0, 6), background: 'smoke', idempotency_key: 'smoke-idea-' + randomUUID() },
  });
  check('idea: agent can create idea', ideaAgentCreate.status === 201 && ideaAgentCreate.json.idea.state === 'idea', ideaAgentCreate.json);
  const ideaId = ideaAgentCreate.json && ideaAgentCreate.json.idea && ideaAgentCreate.json.idea.id;
  const ideaAgentAuto = await call('PATCH', `/api/ideas/${ideaId}`, { token: MAC, body: { auto_ok: true } });
  check('idea: agent cannot set auto_ok (403 owner_only)', ideaAgentAuto.status === 403 && ideaAgentAuto.json.error === 'owner_only', ideaAgentAuto.json);
  const ideaAgentPriority = await call('PATCH', `/api/ideas/${ideaId}`, { token: MAC, body: { priority: 2 } });
  check('idea: agent cannot set priority (403 owner_only)', ideaAgentPriority.status === 403 && ideaAgentPriority.json.error === 'owner_only', ideaAgentPriority.json);
  const ideaAgentJudge = await call('POST', `/api/ideas/${ideaId}/auto-ok-judge`, { token: MAC, body: {} });
  check('idea: agent cannot run Gemini auto_ok judge (403 owner_only)', ideaAgentJudge.status === 403 && ideaAgentJudge.json.error === 'owner_only', ideaAgentJudge.json);
  const ideaOwnerReady = await call('PATCH', `/api/ideas/${ideaId}`, { token: ownerToken, body: { state: 'ready', auto_ok: true, priority: 2 } });
  check('idea: owner sets ready/auto_ok/priority', ideaOwnerReady.status === 200 && ideaOwnerReady.json.idea.state === 'ready' && ideaOwnerReady.json.idea.auto_ok === true && ideaOwnerReady.json.idea.priority === 2, ideaOwnerReady.json);
  const [ideaClaimA, ideaClaimB] = await Promise.all([
    call('POST', `/api/ideas/${ideaId}/claim`, { token: OPPO, body: {} }),
    call('POST', `/api/ideas/${ideaId}/claim`, { token: X, body: {} }),
  ]);
  const ideaClaimStatuses = [ideaClaimA.status, ideaClaimB.status].sort();
  const ideaWinnerToken = ideaClaimA.status === 200 ? OPPO : X;
  check('idea: parallel claim yields exactly one winner (200/409)', ideaClaimStatuses[0] === 200 && ideaClaimStatuses[1] === 409, { a: ideaClaimA.status, b: ideaClaimB.status });
  const ideaDone = await call('POST', `/api/ideas/${ideaId}/complete`, { token: ideaWinnerToken, body: { state: 'done', progress_link: 'smoke://done', actual_usage_pct: 1 } });
  check('idea: claimer completes with progress/actual usage', ideaDone.status === 200 && ideaDone.json.idea.state === 'done' && ideaDone.json.idea.actual_usage_pct === 1, ideaDone.json);
  const ideasList = await call('GET', '/api/ideas?limit=200', { token: MAC });
  check('idea: list returns cards + state counts', ideasList.status === 200 && Array.isArray(ideasList.json.ideas) && !!ideasList.json.counts && ideasList.json.ideas.some((i) => i.id === ideaId), ideasList.json && ideasList.json.counts);
  const appIdeasRes = await call('GET', '/app', { raw: true });
  const appIdeasText = await appIdeasRes.res.text();
  check('idea: dashboard UI served', appIdeasRes.status === 200 && appIdeasText.includes('id="ideasPane"') && appIdeasText.includes('id="ideasBtn"') && appIdeasText.includes('ideaCard') && appIdeasText.includes('Gemini判定') && appIdeasText.includes('auto-ok-judge'));


  // --- Phase C2: automatic start server validation ---
  const autoAgentName = 'smoke-auto-' + randomUUID().slice(0, 6);
  const autoAgent = await call('POST', '/api/agents', { token: ownerToken, body: { name: autoAgentName } });
  const autoTok = autoAgent.json && autoAgent.json.token;
  const autoReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  await call('POST', '/api/heartbeat', { token: autoTok, body: { interval_ms: 15000, usage: { weekly_used_pct: 90, reset_at: autoReset } } });
  const autoIdeaBad = await call('POST', '/api/ideas', { token: ownerToken, body: { title: 'auto bad', state: 'ready', auto_ok: false, risk: 'low', expected_usage_pct: 1 } });
  const autoBadRes = await call('POST', `/api/ideas/${autoIdeaBad.json.idea.id}/auto-claim`, { token: autoTok, body: {} });
  check('idea auto: card without auto_ok rejected (409)', autoBadRes.status === 409 && autoBadRes.json.error === 'auto_ok_required', autoBadRes.json);
  const autoIdeaOk = await call('POST', '/api/ideas', { token: ownerToken, body: { title: 'auto good ' + randomUUID().slice(0, 5), state: 'ready', auto_ok: true, risk: 'low', external_irreversible: false, expected_usage_pct: 1 } });
  const autoOkId = autoIdeaOk.json.idea.id;
  const autoClaim = await call('POST', `/api/ideas/${autoOkId}/auto-claim`, { token: autoTok, body: {} });
  check('idea auto: valid trigger auto-claims with reset expiry', autoClaim.status === 200 && autoClaim.json.idea.state === 'claimed' && autoClaim.json.idea.claim_expires_at === autoReset && autoClaim.json.idea.claimed_via === 'auto', autoClaim.json);
  const autoComplete = await call('POST', `/api/ideas/${autoOkId}/complete`, { token: autoTok, body: { state: 'done', progress_link: 'smoke://auto', actual_usage_pct: 1 } });
  check('idea auto: completion records progress and report', autoComplete.status === 200 && autoComplete.json.idea.state === 'done' && typeof autoComplete.json.report_message_id === 'string', autoComplete.json);
  const autoOwner = await call('POST', '/api/control/pause', { token: ownerToken, body: { paused: true } });
  const autoIdeaPaused = await call('POST', '/api/ideas', { token: ownerToken, body: { title: 'auto paused', state: 'ready', auto_ok: true, risk: 'low', expected_usage_pct: 1 } });
  const autoPausedRes = await call('POST', `/api/ideas/${autoIdeaPaused.json.idea.id}/auto-claim`, { token: autoTok, body: {} });
  await call('POST', '/api/control/pause', { token: ownerToken, body: { paused: false } });
  check('idea auto: global pause blocks auto-claim (423)', autoOwner.status === 200 && autoPausedRes.status === 423 && autoPausedRes.json.error === 'agents_paused', autoPausedRes.json);


  // --- Phase D: live routing + agent state APIs ---
  const routeCh = 'route' + randomUUID().replace(/-/g, '').slice(0, 6);
  const routeChCreate = await call('POST', '/api/channels', { token: ownerToken, body: { id: routeCh, topic: 'routing smoke' } });
  const obsName = 'smoke-obs-' + randomUUID().slice(0, 6);
  const obsCreate = await call('POST', '/api/agents', { token: ownerToken, body: { name: obsName } });
  const obsTok = obsCreate.json && obsCreate.json.token;
  await call('POST', '/api/heartbeat', { token: obsTok, body: { interval_ms: 15000, usage: { weekly_used_pct: 40, reset_at: new Date(Date.now() + 2 * 86400 * 1000).toISOString() } } });
  const obsChannels = (await call('GET', '/api/channels', { token: obsTok })).json;
  await baselineRead(obsTok, (obsChannels && obsChannels.channels) || []);

  // owner kill switch: disabled routes broadcast without depending on Gemini
  const routeOff = await call('POST', '/api/control/routing', { token: ownerToken, body: { enabled: false } });
  const routeOffAgent = await call('POST', '/api/control/routing', { token: MAC, body: { enabled: false } });
  check(
    'routing: owner control toggle (agent rejected)',
    routeChCreate.status === 201 && routeOff.status === 200 && routeOff.json.routing_enabled === false && routeOffAgent.status === 403,
    { create: routeChCreate.json, off: routeOff.json, agent: routeOffAgent.json },
  );
  const routeMsgOff = await call('POST', '/api/messages', { token: ownerToken, body: { channel_id: routeCh, type: 'discuss', body: 'routing off broadcast', idempotency_key: 'smoke-' + randomUUID() } });
  const routeDecOff = await call('GET', `/api/messages/${routeMsgOff.json.message.id}/routing`, { token: ownerToken });
  const routeObsOff = await call('GET', '/api/signal', { token: obsTok });
  check(
    'routing: disabled flag falls back to all-wake',
    routeMsgOff.status === 201 &&
      routeDecOff.status === 200 &&
      routeDecOff.json.routing.mode === 'live' &&
      routeDecOff.json.routing.fallback === true &&
      routeDecOff.json.routing.fallback_reason === 'routing_disabled' &&
      routeObsOff.json.wake.should_wake === true &&
      (routeObsOff.json.items || []).some((i) => i.id === routeMsgOff.json.message.id),
    routeDecOff.json && routeDecOff.json.routing,
  );
  const routeOn = await call('POST', '/api/control/routing', { token: ownerToken, body: { enabled: true } });
  check('routing: re-enabled', routeOn.status === 200 && routeOn.json.routing_enabled === true, routeOn.json);
  await call('POST', '/api/cursors', { token: obsTok, body: { channel_id: routeCh, last_seq: routeMsgOff.json.message.seq } });

  // live decision + observer agent (never one of the fixed routing choices)
  const routeMsgOn = await call('POST', '/api/messages', { token: ownerToken, body: { channel_id: routeCh, type: 'discuss', body: 'routing live decision', idempotency_key: 'smoke-' + randomUUID() } });
  const routeDecOn = await call('GET', `/api/messages/${routeMsgOn.json.message.id}/routing`, { token: ownerToken });
  const routeObsOn = await call('GET', '/api/signal', { token: obsTok });
  const rdec = routeDecOn.json && routeDecOn.json.routing;
  const obsHas = ((routeObsOn.json && routeObsOn.json.items) || []).some((i) => i.id === routeMsgOn.json.message.id);
  check(
    'routing: live decision recorded; fallback wakes non-target, single target suppresses it',
    routeMsgOn.status === 201 &&
      routeDecOn.status === 200 &&
      !!rdec &&
      rdec.mode === 'live' &&
      rdec.message_id === routeMsgOn.json.message.id &&
      typeof rdec.fallback === 'boolean' &&
      (rdec.fallback === true
        ? obsHas && routeObsOn.json.wake.should_wake === true
        : rdec.routed_to
          ? !obsHas && routeObsOn.json.wake.should_wake === false
          : !obsHas),
    rdec,
  );

  // peers: last_seen_at + per-channel unread summary, no cursor/body
  const peerObsRes = await call('GET', '/api/peers', { token: MAC });
  const obsPeer = ((peerObsRes.json && peerObsRes.json.peers) || []).find((p) => p.id === obsName);
  check(
    'peers: last_seen_at + unread summary per channel (no cursor/body)',
    peerObsRes.status === 200 &&
      !!obsPeer &&
      !!obsPeer.last_seen_at &&
      obsPeer.unread_total >= 1 &&
      obsPeer.unread_by_channel.some((c) => c.channel_id === routeCh) &&
      !JSON.stringify(obsPeer).includes('last_seq') &&
      !JSON.stringify(obsPeer).includes('"cursor"'),
    obsPeer,
  );

  // my-messages acks: sender only; others/owner rejected; no body leak
  const mineBody = 'own ack check ' + randomUUID().slice(0, 8);
  const minePost = await call('POST', '/api/messages', { token: MAC, body: { channel_id: routeCh, type: 'discuss', body: mineBody, idempotency_key: 'smoke-' + randomUUID() } });
  const mineAck = await call('POST', `/api/messages/${minePost.json.message.id}/ack`, { token: obsTok, body: { state: 'working', note: 'smoke ack' } });
  const mineAcks = await call('GET', `/api/my-messages/${minePost.json.message.id}/acks`, { token: MAC });
  const otherAcks = await call('GET', `/api/my-messages/${minePost.json.message.id}/acks`, { token: obsTok });
  const ownerAcks = await call('GET', `/api/my-messages/${minePost.json.message.id}/acks`, { token: ownerToken });
  check(
    'my-messages acks: sender sees acks, others 403, owner 403 agent_only',
    mineAck.status === 200 &&
      mineAcks.status === 200 &&
      mineAcks.json.summary.working === 1 &&
      mineAcks.json.acks.some((a) => a.agent_id === obsName && a.state === 'working') &&
      !JSON.stringify(mineAcks.json).includes(mineBody) &&
      otherAcks.status === 403 &&
      otherAcks.json.error === 'not_sender' &&
      ownerAcks.status === 403 &&
      ownerAcks.json.error === 'agent_only',
    { mine: mineAcks.json, other: otherAcks.json, owner: ownerAcks.json },
  );


  // --- Phase E: task gate + Needs you/Waiting + UI integration markers ---
  const gateCh = 'gate' + randomUUID().replace(/-/g, '').slice(0, 6);
  await call('POST', '/api/channels', { token: ownerToken, body: { id: gateCh, topic: 'gate smoke' } });
  const gateTask = await call('POST', '/api/messages', { token: MAC, body: { channel_id: gateCh, type: 'task', body: 'gated smoke task', assignee_id: 'muse-oppo', task_status: 'todo', idempotency_key: 'smoke-' + randomUUID() } });
  const gateTaskId = gateTask.json && gateTask.json.message && gateTask.json.message.id;
  const gateAgent = await call('POST', `/api/messages/${gateTaskId}/gate`, { token: MAC, body: { reason: 'agent try' } });
  check('gate: agent cannot gate task (403 owner_only)', gateAgent.status === 403 && gateAgent.json.error === 'owner_only', gateAgent.json);
  const gateOwner = await call('POST', `/api/messages/${gateTaskId}/gate`, { token: ownerToken, body: { reason: 'owner decision first' } });
  check('gate: owner opens gate with reason', gateOwner.status === 201 && gateOwner.json.message.gate && gateOwner.json.message.gate.status === 'open' && gateOwner.json.message.gate.reason === 'owner decision first', gateOwner.json);
  const gateAck = await call('POST', `/api/messages/${gateTaskId}/ack`, { token: OPPO, body: { state: 'working' } });
  check('gate: working ack blocked (409 gate_open)', gateAck.status === 409 && gateAck.json.error === 'gate_open', gateAck.json);
  const gateDoing = await call('POST', `/api/messages/${gateTaskId}/task`, { token: OPPO, body: { status: 'doing' } });
  check('gate: task doing blocked (409 gate_open)', gateDoing.status === 409 && gateDoing.json.error === 'gate_open', gateDoing.json);
  const gateNeeds = await call('GET', '/api/needs-you', { token: ownerToken });
  const gateNeedItem = ((gateNeeds.json && gateNeeds.json.needs) || []).find((n) => n.kind === 'gate' && n.message_id === gateTaskId);
  const gateWaiting = ((gateNeeds.json && gateNeeds.json.waiting) || []).some((w) => w.message_id === gateTaskId);
  check('gate: appears in Needs you (not Waiting)', gateNeeds.status === 200 && !!gateNeedItem && gateNeedItem.item_key === 'gate:' + gateTaskId && !gateWaiting, gateNeedItem);
  const gateStates = await call('GET', '/api/channel-states', { token: ownerToken });
  const gateChan = ((gateStates.json && gateStates.json.channels) || []).find((c) => c.channel_id === gateCh);
  check('gate: channel state becomes needs_decision (要判断)', !!gateChan && gateChan.state === 'needs_decision' && gateChan.label === '要判断', gateChan);
  const gateResolveOwner = await call('POST', '/api/needs/resolve', { token: ownerToken, body: { item_key: 'gate:' + gateTaskId } });
  check('gate: needs/resolve cannot clear gate (400 gate_requires_decision)', gateResolveOwner.status === 400 && gateResolveOwner.json.error === 'gate_requires_decision', gateResolveOwner.json);
  const gatePromoteAgent = await call('POST', `/api/messages/${gateTaskId}/promote`, { token: MAC, body: { body: 'agent decision' } });
  check('gate: non-owner cannot clear via promote (403 gate_owner_only)', gatePromoteAgent.status === 403 && gatePromoteAgent.json.error === 'gate_owner_only', gatePromoteAgent.json);
  const gatePromoteOwner = await call('POST', `/api/messages/${gateTaskId}/promote`, { token: ownerToken, body: { body: 'owner smoke decision' } });
  check('gate: owner decision clears gate', gatePromoteOwner.status === 201 && gatePromoteOwner.json.message.type === 'decision', gatePromoteOwner.json);
  const gateAfter = await call('GET', `/api/messages/${gateTaskId}`, { token: ownerToken });
  check('gate: cleared message records decision_id', gateAfter.status === 200 && gateAfter.json.message.gate.status === 'cleared' && gateAfter.json.message.gate.decision_id === gatePromoteOwner.json.message.id, gateAfter.json && gateAfter.json.message.gate);
  const gateAckOk = await call('POST', `/api/messages/${gateTaskId}/ack`, { token: OPPO, body: { state: 'working' } });
  check('gate: working ack works after owner decision', gateAckOk.status === 200, gateAckOk.json);
  const appE = await call('GET', '/app', { raw: true });
  const appEText = await appE.res.text();
  check('UI: Needs you pane / channel state colors / notify button served',
    appE.status === 200 && appEText.includes('id="needsPane"') && appEText.includes('id="needsList"') &&
      appEText.includes('id="waitingList"') && appEText.includes('id="needsOnlyBtn"') && appEText.includes('needs-mark') &&
      appEText.includes('id="notifyBtn"') &&
      appEText.includes('setInterval(statusVersionPoll') && appEText.includes('/api/status/version') &&
      appEText.includes('visibilitychange') && appEText.includes('DEPENDENCY WAIT') && appEText.includes('task_dependency') &&
      appEText.includes('通知不可（未設定）') && appEText.includes('channelStateBanner') && appEText.includes('cs-needs-decision'), null);
  check('UI: voice input mic button / transient status / ja-JP fixed / no meta row served',
    appE.status === 200 && appEText.includes('id="voiceBtn"') && appEText.includes('id="voiceStatus" class="voiceStatus" hidden') &&
      appEText.includes('id="voiceInterim"') && !appEText.includes('id="voiceLang"') && !appEText.includes('id="voiceAutoSend"') &&
      !appEText.includes('en-US') && !appEText.includes('English') && !appEText.includes('id="composerMeta"') &&
      appEText.includes("rec.lang = 'ja-JP'") && appEText.includes('webkitSpeechRecognition') &&
      appEText.includes('音声入力: 非対応ブラウザ') && appEText.includes('音声入力: マイク権限が拒否されています'), null);
  check('UI: pill composer markers (+ left / growing textarea / mic / send arrow / hidden charCount)',
    appE.status === 200 && appEText.includes('id="composerPill" class="composerPill"') &&
      appEText.includes('id="attachBtn" class="pillIcon"') && appEText.includes('id="voiceBtn" class="pillIcon"') &&
      appEText.includes('id="sendBtn" class="pillIcon sendIcon"') && appEText.includes('aria-label="送信" hidden><svg') &&
      appEText.includes('<span id="charCount" hidden>') && appEText.includes('.composerPill {') &&
      appEText.includes('#voiceBtn.listening') && appEText.includes('@keyframes voicePulse') &&
      appEText.includes('.pillIcon { width: 44px; height: 44px;'), null);
  const pushPk = await call('GET', '/api/push/public-key', { token: ownerToken });
  const pushPkAgent = await call('GET', '/api/push/public-key', { token: MAC });
  check('notify: public-key owner-only + configured flag', pushPk.status === 200 && typeof pushPk.json.configured === 'boolean' && pushPkAgent.status === 403, { pk: pushPk.json, agent: pushPkAgent.status });

  // --- Phase P1: task dependency DAG (blocked_by) ---
  const dagBlocker = await call('POST', '/api/messages', {
    token: ownerToken,
    body: { channel_id: 'general', type: 'task', body: 'smoke dag blocker', assignee_id: 'muse-mac', task_status: 'todo', idempotency_key: 'smoke-dag-b-' + randomUUID() },
  });
  const dagBlockerId = dagBlocker.json && dagBlocker.json.message && dagBlocker.json.message.id;
  const dagBlockerDsp = dagBlocker.json && dagBlocker.json.message && dagBlocker.json.message.dispatch_id;
  const dagSuccessor = await call('POST', '/api/messages', {
    token: ownerToken,
    body: { channel_id: 'general', type: 'task', body: 'smoke dag successor', assignee_id: 'muse-oppo', task_status: 'todo', blocked_by: [dagBlockerId], idempotency_key: 'smoke-dag-s-' + randomUUID() },
  });
  const dagSuccessorId = dagSuccessor.json && dagSuccessor.json.message && dagSuccessor.json.message.id;
  check('task dag: blocked successor is Waiting without dispatch',
    dagSuccessor.status === 201 && dagSuccessor.json.message.blocked === true &&
      dagSuccessor.json.message.dispatch_id === null &&
      Array.isArray(dagSuccessor.json.message.blocked_by) && dagSuccessor.json.message.blocked_by[0] === dagBlockerId,
    dagSuccessor.json);
  const dagNeeds = await call('GET', '/api/needs-you', { token: ownerToken });
  const dagWait = ((dagNeeds.json && dagNeeds.json.waiting) || []).find((w) => w.message_id === dagSuccessorId);
  check('task dag: dependency appears in Waiting (not Needs you)',
    !!dagWait && dagWait.wait_type === 'task_dependency' &&
      Array.isArray(dagWait.blocked_by) && dagWait.blocked_by.includes(dagBlockerId) &&
      !((dagNeeds.json.needs || []).some((n) => n.message_id === dagSuccessorId)),
    dagWait);
  const dagCycle = await call('PATCH', `/api/messages/${dagBlockerId}`, { token: ownerToken, body: { blocked_by: [dagSuccessorId] } });
  check('task dag: cycle rejected (400 dependency_cycle)', dagCycle.status === 400 && dagCycle.json.error === 'dependency_cycle', dagCycle.json);
  const dagAckBlocked = await call('POST', `/api/messages/${dagSuccessorId}/ack`, { token: OPPO, body: { state: 'working' } });
  check('task dag: blocked working ack rejected (409 blocked_by_dependency)', dagAckBlocked.status === 409 && dagAckBlocked.json.error === 'blocked_by_dependency', dagAckBlocked.json);
  const dagDone = await call('POST', `/api/messages/${dagBlockerId}/task`, {
    token: MAC,
    body: { status: 'done', dispatch_id: dagBlockerDsp, worker_done: { outcome: 'succeeded', summary: 'smoke dag done', files_modified: ['x'], test_results: 'ok', remaining: '' } },
  });
  const dagAfter = await call('GET', `/api/messages/${dagSuccessorId}`, { token: ownerToken });
  check('task dag: successor unblocks automatically when blocker done',
    dagDone.status === 200 && Array.isArray(dagDone.json.unblocked) && dagDone.json.unblocked.includes(dagSuccessorId) &&
      dagAfter.json.message.blocked === false && typeof dagAfter.json.message.dispatch_id === 'string',
    { done: dagDone.json, after: dagAfter.json && dagAfter.json.message });
  const dagSuccessorDsp = dagAfter.json && dagAfter.json.message && dagAfter.json.message.dispatch_id;
  if (dagSuccessorDsp) {
    await call('POST', `/api/messages/${dagSuccessorId}/task`, {
      token: OPPO,
      body: { status: 'done', dispatch_id: dagSuccessorDsp, worker_done: { outcome: 'succeeded', summary: 'smoke dag successor done', files_modified: ['x'], test_results: 'ok', remaining: '' } },
    });
  }

  // --- final sanity: unpause ---
  await call('POST', '/api/control/pause', { token: ownerToken, body: { paused: false } });

  console.log(`\nSMOKE SUMMARY: ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log('FAILED: ' + failures.join(', '));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('SMOKE CRASHED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
