#!/usr/bin/env node
// 管制塔 P0 acceptance smoke: needs-you aggregation, channel state, ask, worker_done + dispatch fencing.
// Usage: node scripts/smoke-p0.mjs [baseUrl] [ownerToken]
// Requires migrations/0001_control_tower_p0.sql applied to the target D1.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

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
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(base + path, init);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json, headers: res.headers };
}

function key(prefix = 'p0') {
  return `${prefix}-${randomUUID()}`;
}

async function setOwnerRead(channelId, token) {
  const tail = await call('GET', `/api/messages?channel=${encodeURIComponent(channelId)}&tail=1&limit=1`, { token });
  const msgs = (tail.json && tail.json.messages) || [];
  const last = msgs.length ? msgs[msgs.length - 1].seq : 0;
  await call('POST', `/api/channels/${encodeURIComponent(channelId)}/read`, { token, body: { last_seq: last } });
  return last;
}

async function needs(token) {
  const r = await call('GET', '/api/needs-you', { token });
  return { status: r.status, items: (r.json && r.json.needs) || [], waiting: (r.json && r.json.waiting) || [], json: r.json };
}

async function chanState(channelId, token) {
  const r = await call('GET', '/api/channel-states', { token });
  return { state: (r.json && r.json.channels || []).find((c) => c.channel_id === channelId) || null, json: r.json };
}

async function clearEvents(token) {
  const ev = await call('GET', '/api/events?limit=100', { token });
  const max = ((ev.json && ev.json.events) || []).reduce((m, e) => Math.max(m, e.seq), 0);
  if (max > 0) await call('POST', '/api/events/seen', { token, body: { last_seq: max } });
}

function backdateLocal(taskId, iso) {
  const sql = [
    `UPDATE messages SET created_at='${iso}' WHERE id='${taskId}';`,
    `UPDATE acks SET updated_at='${iso}' WHERE message_id='${taskId}';`,
    `UPDATE task_dispatches SET updated_at='${iso}', created_at='${iso}' WHERE message_id='${taskId}';`,
  ].join(' ');
  execFileSync('npx', ['wrangler', 'd1', 'execute', 'muse-bus', '--local', '--command', sql], {
    cwd: process.cwd(),
    stdio: 'pipe',
  });
}

async function main() {
  const health = await call('GET', '/health');
  check('health', health.status === 200 && health.json && health.json.ok === true);

  const setup = await call('POST', '/api/setup', { token: ownerToken, body: {} });
  check('setup', setup.status === 200 && setup.json.ok === true, setup.json);
  const tokens = {};
  for (const a of (setup.json && setup.json.agents) || []) if (a.token) tokens[a.id] = a.token;
  for (const id of ['muse-mac', 'muse-oppo', 'muse-x']) {
    if (!tokens[id]) {
      const rot = await call('POST', `/api/agents/${id}/rotate`, { token: ownerToken });
      tokens[id] = rot.json.token;
    }
  }
  const MAC = tokens['muse-mac'];
  const OPPO = tokens['muse-oppo'];
  const X = tokens['muse-x'];

  const channelId = 'p0-' + randomUUID().replace(/-/g, '').slice(0, 8);
  const chCreate = await call('POST', '/api/channels', { token: ownerToken, body: { id: channelId, topic: 'P0 acceptance' } });
  check('create p0 channel', chCreate.status === 201, chCreate.json);
  await setOwnerRead(channelId, ownerToken);

  // --- Waiting separated from Needs you + in_progress blue state ---
  const waitTask = await call('POST', '/api/messages', {
    token: MAC,
    body: {
      channel_id: channelId,
      type: 'task',
      body: 'wait for CI',
      assignee_id: 'muse-oppo',
      task_status: 'todo',
      meta: { waiting: 'ci' },
      idempotency_key: key(),
    },
  });
  check('waiting task created', waitTask.status === 201, waitTask.json);
  const waitTaskId = waitTask.json.message.id;
  let ny = await needs(ownerToken);
  check('waiting appears in Waiting group, not Needs you',
    ny.waiting.some((w) => w.message_id === waitTaskId && w.wait_type === 'ci') &&
      !ny.items.some((n) => n.message_id === waitTaskId),
    ny.json);
  await setOwnerRead(channelId, ownerToken);
  let cs = await chanState(channelId, ownerToken);
  check('waiting-only channel is in_progress (blue)', cs.state && cs.state.state === 'in_progress' && cs.state.label === '進行中', cs.state);
  const waitResolve = await call('POST', '/api/needs/resolve', {
    token: ownerToken,
    body: { item_key: `waiting:${waitTaskId}`, idempotency_key: key() },
  });
  check('waiting resolve accepted', waitResolve.status === 201 && waitResolve.json.ok === true, waitResolve.json);
  ny = await needs(ownerToken);
  check('waiting resolved disappears', !ny.waiting.some((w) => w.message_id === waitTaskId), ny.json);

  // --- approval: needs-you fields, read != resolved, unread 0 still needs_decision, deny reason, first resolution kept ---
  const approval = await call('POST', '/api/messages', {
    token: MAC,
    body: {
      channel_id: channelId,
      type: 'approval_request',
      body: 'deploy P0?',
      meta: { deadline: '2027-01-01T00:00:00Z' },
      idempotency_key: key(),
    },
  });
  check('approval_request created', approval.status === 201 && approval.json.message.approval_status === 'pending', approval.json);
  const approvalId = approval.json.message.id;
  await setOwnerRead(channelId, ownerToken); // mark read -> unread 0
  ny = await needs(ownerToken);
  const apprItem = ny.items.find((n) => n.kind === 'approval_request' && n.message_id === approvalId);
  check('Needs you contains approval with waiting_on/decision/options/deadline/link/read',
    !!apprItem &&
      apprItem.waiting_on === 'owner' &&
      typeof apprItem.decision === 'string' && apprItem.decision.length > 0 &&
      Array.isArray(apprItem.options) && apprItem.options.length === 2 &&
      apprItem.deadline === '2027-01-01T00:00:00.000Z' &&
      typeof apprItem.link === 'string' && apprItem.link.includes(approvalId) &&
      apprItem.read === true,
    apprItem);
  cs = await chanState(channelId, ownerToken);
  check('unread=0 but needs item -> channel state needs_decision (orange + badge)',
    cs.state &&
      cs.state.unread === 0 &&
      cs.state.state === 'needs_decision' &&
      cs.state.color === 'orange' &&
      cs.state.label === '要判断' &&
      cs.state.badge >= 1,
    cs.state);

  const agentDecide = await call('POST', `/api/approvals/${approvalId}/decision`, { token: OPPO, body: { decision: 'approved' } });
  check('agent cannot decide approval (403)', agentDecide.status === 403 && agentDecide.json.error === 'owner_only', agentDecide.json);
  const agentAck = await call('POST', `/api/messages/${approvalId}/ack`, { token: OPPO, body: { state: 'no_reply' } });
  check('agent cannot ack approval (403)', agentAck.status === 403 && agentAck.json.error === 'approval_owner_only', agentAck.json);
  const denyNoReason = await call('POST', `/api/approvals/${approvalId}/decision`, { token: ownerToken, body: { decision: 'denied' } });
  check('deny without reason rejected (400)', denyNoReason.status === 400 && (denyNoReason.json.errors || []).includes('deny_requires_reason'), denyNoReason.json);
  const apprOk = await call('POST', `/api/approvals/${approvalId}/decision`, { token: ownerToken, body: { decision: 'approved', note: 'go' } });
  check('owner approves -> requester notify', apprOk.status === 200 && apprOk.json.message.approval_status === 'approved' && !!apprOk.json.notification, apprOk.json);
  const apprAgain = await call('POST', `/api/approvals/${approvalId}/decision`, { token: ownerToken, body: { decision: 'denied', note: 'late' } });
  check('second decision is 409 (first resolution kept)', apprAgain.status === 409 && apprAgain.json.error === 'already_decided', apprAgain.json);
  ny = await needs(ownerToken);
  check('approval disappears from Needs you after decision', !ny.items.some((n) => n.message_id === approvalId), ny.json);

  // --- owner-addressed discuss unresolved -> answered by owner reply ---
  const disc = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'discuss', body: 'owner please advise', assignee_id: 'owner', idempotency_key: key() },
  });
  check('owner-addressed discuss created', disc.status === 201, disc.json);
  const discId = disc.json.message.id;
  ny = await needs(ownerToken);
  check('owner-discuss appears in Needs you', ny.items.some((n) => n.kind === 'discuss' && n.message_id === discId), ny.json);
  const ownerReply = await call('POST', '/api/messages', {
    token: ownerToken,
    body: { channel_id: channelId, type: 'discuss', body: 'here is advice', thread_id: discId, idempotency_key: key() },
  });
  check('owner reply posted', ownerReply.status === 201, ownerReply.json);
  ny = await needs(ownerToken);
  check('owner-discuss disappears after owner reply', !ny.items.some((n) => n.kind === 'discuss' && n.message_id === discId), ny.json);

  // --- cant ack -> Needs you -> resolve -> responsible agent notified ---
  const cantTask = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'task', body: 'blocked task', assignee_id: 'muse-oppo', task_status: 'todo', idempotency_key: key() },
  });
  const cantTaskId = cantTask.json.message.id;
  await clearEvents(OPPO);
  const ackCant = await call('POST', `/api/messages/${cantTaskId}/ack`, { token: OPPO, body: { state: 'cant', note: 'no disk space' } });
  check('cant ack accepted', ackCant.status === 200 && ackCant.json.ack.state === 'cant', ackCant.json);
  ny = await needs(ownerToken);
  const cantItem = ny.items.find((n) => n.kind === 'ack_cant' && n.message_id === cantTaskId);
  check('cant ack appears in Needs you', !!cantItem && cantItem.waiting_on === 'owner', cantItem);
  const cantResolve = await call('POST', '/api/needs/resolve', {
    token: ownerToken,
    body: { item_key: cantItem.item_key, idempotency_key: key() },
  });
  check('cant ack resolve accepted', cantResolve.status === 201, cantResolve.json);
  const cantDup = await call('POST', '/api/needs/resolve', {
    token: ownerToken,
    body: { item_key: cantItem.item_key, idempotency_key: key() },
  });
  check('resolve is idempotent/first-kept', cantDup.status === 200 && cantDup.json.deduplicated === true, cantDup.json);
  ny = await needs(ownerToken);
  check('cant ack disappears after resolve', !ny.items.some((n) => n.kind === 'ack_cant' && n.message_id === cantTaskId), ny.json);
  const oppoEvents = await call('GET', '/api/events?limit=100', { token: OPPO });
  check('responsible agent gets resolved event', ((oppoEvents.json && oppoEvents.json.events) || []).some((e) => e.reason === 'resolved' && e.message_id === cantTaskId), oppoEvents.json);

  // --- ask: validation, Needs you, answer wakes only questioner, first answer kept, expired not auto ---
  const badAsk = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'ask', body: 'one option?', meta: { options: ['only'] }, idempotency_key: key() },
  });
  check('ask with <2 options rejected (400)', badAsk.status === 400 && (badAsk.json.errors || []).includes('ask_options_count'), badAsk.json);
  await clearEvents(MAC);
  await clearEvents(OPPO);
  const ask = await call('POST', '/api/messages', {
    token: MAC,
    body: {
      channel_id: channelId,
      type: 'ask',
      body: 'which target?',
      meta: { options: ['staging', 'prod'], deadline: '2027-01-02T00:00:00Z' },
      idempotency_key: key(),
    },
  });
  check('ask created as type=ask with owner + pending + options',
    ask.status === 201 && ask.json.message.type === 'ask' && ask.json.message.assignee_id === 'owner' && ask.json.message.ask_status === 'pending' && ask.json.message.meta.options.length === 2,
    ask.json);
  const askId = ask.json.message.id;
  ny = await needs(ownerToken);
  const askItem = ny.items.find((n) => n.kind === 'ask' && n.message_id === askId);
  check('ask appears in Needs you with options', !!askItem && askItem.options.length === 2 && askItem.options[1].option === 'prod', askItem);
  const ansKey = key('ans');
  const ans = await call('POST', `/api/messages/${askId}/ask/answer`, { token: ownerToken, body: { option_index: 1, idempotency_key: ansKey } });
  check('owner answers ask by option_index', ans.status === 200 && ans.json.message.ask_status === 'answered' && ans.json.message.ask_answer === 'prod', ans.json);
  const ansAgain = await call('POST', `/api/messages/${askId}/ask/answer`, { token: ownerToken, body: { option: 'staging', idempotency_key: key() } });
  check('second ask answer rejected (409, first kept)', ansAgain.status === 409 && ansAgain.json.error === 'already_answered', ansAgain.json);
  const ansRetry = await call('POST', `/api/messages/${askId}/ask/answer`, { token: ownerToken, body: { option_index: 1, idempotency_key: ansKey } });
  check('same-key ask answer retry deduplicated', ansRetry.status === 200 && ansRetry.json.deduplicated === true, ansRetry.json);
  ny = await needs(ownerToken);
  check('ask disappears from Needs you after answer', !ny.items.some((n) => n.kind === 'ask' && n.message_id === askId), ny.json);
  const macEvents = await call('GET', '/api/events?limit=100', { token: MAC });
  check('questioner receives ask_answer event', ((macEvents.json && macEvents.json.events) || []).some((e) => e.reason === 'ask_answer' && e.message_id === askId), macEvents.json);
  const macSig = await call('GET', '/api/signal', { token: MAC });
  check('questioner signal updates include ask_answer', (macSig.json.update_items || []).some((e) => e.reason === 'ask_answer'), macSig.json);
  const oppoEv2 = await call('GET', '/api/events?limit=100', { token: OPPO });
  check('other agents do NOT receive ask_answer event', !((oppoEv2.json && oppoEv2.json.events) || []).some((e) => e.reason === 'ask_answer' && e.message_id === askId), oppoEv2.json);

  const expiredAsk = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'ask', body: 'expired?', meta: { options: ['yes', 'no'], deadline: '2020-01-01T00:00:00Z' }, idempotency_key: key() },
  });
  const expiredId = expiredAsk.json.message.id;
  ny = await needs(ownerToken);
  const expItem = ny.items.find((n) => n.kind === 'ask' && n.message_id === expiredId);
  check('expired ask is flagged in Needs you but stays pending', !!expItem && expItem.expired === true, expItem);
  const expCheck = await call('GET', `/api/messages/${expiredId}`, { token: ownerToken });
  check('expired ask not auto-approved/rejected', expCheck.status === 200 && expCheck.json.message.ask_status === 'pending', expCheck.json);
  await call('POST', `/api/messages/${expiredId}/ask/answer`, { token: ownerToken, body: { option_index: 0, idempotency_key: key() } });

  // --- worker_done + dispatch fencing ---
  const fTask = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: channelId, type: 'task', body: 'fenced task', assignee_id: 'muse-oppo', task_status: 'todo', idempotency_key: key() },
  });
  check('fenced task created with dispatch_id', fTask.status === 201 && typeof fTask.json.message.dispatch_id === 'string', fTask.json);
  const fTaskId = fTask.json.message.id;
  const d1 = fTask.json.message.dispatch_id;
  const fAck = await call('POST', `/api/messages/${fTaskId}/ack`, { token: OPPO, body: { state: 'working' } });
  check('task working ack -> doing', fAck.status === 200, fAck.json);

  const noW = await call('POST', `/api/messages/${fTaskId}/task`, { token: OPPO, body: { status: 'done', dispatch_id: d1 } });
  check('done without worker_done rejected 400', noW.status === 400 && (noW.json.errors || []).includes('worker_done_required'), noW.json);
  const partialW = await call('POST', `/api/messages/${fTaskId}/task`, {
    token: OPPO,
    body: { status: 'done', dispatch_id: d1, worker_done: { outcome: 'succeeded', files_modified: ['a'], test_results: 'ok', remaining: 'none' } },
  });
  check('worker_done missing summary rejected 400', partialW.status === 400 && (partialW.json.errors || []).includes('worker_done_summary_required'), partialW.json);
  const stillDoing1 = await call('GET', `/api/messages/${fTaskId}`, { token: OPPO });
  check('task state unchanged (doing) after rejected worker_done', stillDoing1.json.message.task_status === 'doing', stillDoing1.json);

  const rot2Key = key('rot');
  const rot2 = await call('POST', `/api/messages/${fTaskId}/dispatch`, { token: OPPO, body: { idempotency_key: rot2Key } });
  check('dispatch rotate creates new attempt', rot2.status === 201 && rot2.json.dispatch.dispatch_id !== d1 && rot2.json.superseded_dispatch_id === d1, rot2.json);
  const d2 = rot2.json.dispatch.dispatch_id;
  const rot2Retry = await call('POST', `/api/messages/${fTaskId}/dispatch`, { token: OPPO, body: { idempotency_key: rot2Key } });
  check('dispatch rotate same-key retry deduplicated', rot2Retry.status === 200 && rot2Retry.json.deduplicated === true && rot2Retry.json.dispatch.dispatch_id === d2, rot2Retry.json);

  const goodWorkerDone = {
    outcome: 'succeeded',
    summary: 'fenced task done',
    files_modified: ['src/x.ts'],
    commit: 'abc1234',
    test_results: 'vitest 39 passed',
    remaining: [],
  };
  const staleComplete = await call('POST', `/api/messages/${fTaskId}/task`, {
    token: OPPO,
    body: { status: 'done', dispatch_id: d1, worker_done: goodWorkerDone, idempotency_key: key('done') },
  });
  check('old dispatchId completion rejected 409 stale_dispatch', staleComplete.status === 409 && staleComplete.json.error === 'stale_dispatch', staleComplete.json);
  const stillDoing2 = await call('GET', `/api/messages/${fTaskId}`, { token: OPPO });
  check('task state unchanged after stale dispatch rejection', stillDoing2.json.message.task_status === 'doing' && stillDoing2.json.message.worker_done === null, stillDoing2.json);

  const termEnded = await call('POST', `/api/messages/${fTaskId}/dispatch/terminate`, {
    token: OPPO,
    body: { dispatch_id: d2, termination: 'ended', reason: 'clean stop', idempotency_key: key('end') },
  });
  check('terminate ended distinguished (not done)', termEnded.status === 200 && termEnded.json.dispatch.status === 'ended' && termEnded.json.dispatch.termination === 'ended', termEnded.json);
  const afterEnded = await call('GET', `/api/messages/${fTaskId}`, { token: OPPO });
  check('ended termination does not mark task done', afterEnded.json.message.task_status === 'doing', afterEnded.json);

  const rot3 = await call('POST', `/api/messages/${fTaskId}/dispatch`, { token: OPPO, body: { idempotency_key: key('rot') } });
  const d3 = rot3.json.dispatch.dispatch_id;
  const termDestroyed = await call('POST', `/api/messages/${fTaskId}/dispatch/terminate`, {
    token: OPPO,
    body: { dispatch_id: d3, termination: 'destroyed', reason: 'vm gone', idempotency_key: key('destroy') },
  });
  check('terminate destroyed distinguished (not done)', termDestroyed.status === 200 && termDestroyed.json.dispatch.status === 'destroyed' && termDestroyed.json.dispatch.termination === 'destroyed', termDestroyed.json);
  const afterDestroyed = await call('GET', `/api/messages/${fTaskId}`, { token: OPPO });
  check('destroyed termination does not mark task done', afterDestroyed.json.message.task_status === 'doing', afterDestroyed.json);
  const badSettled = await call('POST', `/api/messages/${fTaskId}/dispatch/terminate`, {
    token: OPPO,
    body: { dispatch_id: d3, termination: 'settled', idempotency_key: key('end') },
  });
  check('termination=settled rejected (settled needs worker_done)', badSettled.status === 400 && (badSettled.json.errors || []).includes('settled_requires_worker_done'), badSettled.json);

  const rot4 = await call('POST', `/api/messages/${fTaskId}/dispatch`, { token: OPPO, body: { idempotency_key: key('rot') } });
  const d4 = rot4.json.dispatch.dispatch_id;
  const doneKey = key('done');
  const doneOk = await call('POST', `/api/messages/${fTaskId}/task`, {
    token: OPPO,
    body: { status: 'done', dispatch_id: d4, worker_done: goodWorkerDone, idempotency_key: doneKey },
  });
  check('current dispatch completes task with structured worker_done',
    doneOk.status === 200 && doneOk.json.message.task_status === 'done' && doneOk.json.message.worker_done && doneOk.json.message.worker_done.outcome === 'succeeded' && doneOk.json.message.worker_done.commit === 'abc1234',
    doneOk.json);
  const doneRetry = await call('POST', `/api/messages/${fTaskId}/task`, {
    token: OPPO,
    body: { status: 'done', dispatch_id: d4, worker_done: goodWorkerDone, idempotency_key: doneKey },
  });
  check('same-key completion retry deduplicated', doneRetry.status === 200 && doneRetry.json.deduplicated === true, doneRetry.json);
  const doneAgain = await call('POST', `/api/messages/${fTaskId}/task`, {
    token: OPPO,
    body: { status: 'done', dispatch_id: d4, worker_done: goodWorkerDone, idempotency_key: key('done') },
  });
  check('different-key completion after settled rejected 409', doneAgain.status === 409 && doneAgain.json.error === 'already_settled', doneAgain.json);

  // --- stale working > 30 min (local D1 backdate) ---
  if (/127\.0\.0\.1|localhost/.test(base)) {
    const sTask = await call('POST', '/api/messages', {
      token: MAC,
      body: { channel_id: channelId, type: 'task', body: 'stale candidate', assignee_id: 'muse-oppo', task_status: 'todo', idempotency_key: key() },
    });
    const sTaskId = sTask.json.message.id;
    await call('POST', `/api/messages/${sTaskId}/ack`, { token: OPPO, body: { state: 'working' } });
    const oldIso = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    backdateLocal(sTaskId, oldIso);
    ny = await needs(ownerToken);
    const staleItem = ny.items.find((n) => n.kind === 'stale_working' && n.message_id === sTaskId);
    check('stale working (>30m no update) appears in Needs you', !!staleItem && staleItem.waiting_on === 'muse-oppo', staleItem);
    const staleResolve = await call('POST', '/api/needs/resolve', {
      token: ownerToken,
      body: { item_key: staleItem.item_key, idempotency_key: key() },
    });
    check('stale working resolve accepted', staleResolve.status === 201, staleResolve.json);
    ny = await needs(ownerToken);
    check('stale working disappears after resolve', !ny.items.some((n) => n.kind === 'stale_working' && n.message_id === sTaskId), ny.json);
  } else {
    console.log('SKIP stale-working backdate check (not localhost)');
  }

  // --- auth boundaries for new endpoints ---
  const agentNeeds = await call('GET', '/api/needs-you', { token: MAC });
  check('needs-you owner only (403 for agent)', agentNeeds.status === 403 && agentNeeds.json.error === 'owner_only', agentNeeds.json);
  const agentAskAnswer = await call('POST', `/api/messages/${askId}/ask/answer`, { token: MAC, body: { option_index: 0 } });
  check('ask answer owner only (403 for agent)', agentAskAnswer.status === 403 && agentAskAnswer.json.error === 'owner_only', agentAskAnswer.json);

  console.log(`\nP0 SMOKE SUMMARY: ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log('FAILED: ' + failures.join(', '));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('P0 SMOKE CRASHED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
