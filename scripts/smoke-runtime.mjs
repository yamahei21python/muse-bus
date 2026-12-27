#!/usr/bin/env node
// Runtime P0 smoke: api_version/compat, invite-only box channel, claims/atomic inbox,
// wake throttle/reply_policy/wake log, CLI parity, terminal/detection, notifications, P1.
// Usage: node scripts/smoke-runtime.mjs [baseUrl] [ownerToken]
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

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
  const init = { method, headers };
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(base + path, init);
  if (opts.raw) return { status: res.status, res, headers: res.headers };
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json, headers: res.headers };
}
const key = (p = 'rt') => `${p}-${randomUUID()}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setCursor(token, channelId, seq) {
  return call('POST', '/api/cursors', { token, body: { channel_id: channelId, last_seq: seq } });
}
async function readChannel(token, channelId) {
  const tail = await call('GET', `/api/messages?channel=${encodeURIComponent(channelId)}&tail=1&limit=1`, { token });
  const msgs = (tail.json && tail.json.messages) || [];
  const last = msgs.length ? msgs[msgs.length - 1].seq : 0;
  if (last > 0) await setCursor(token, channelId, last);
  return last;
}
async function clearEvents(token) {
  const ev = await call('GET', '/api/events?limit=100', { token });
  const max = ((ev.json && ev.json.events) || []).reduce((m, e) => Math.max(m, e.seq), 0);
  if (max > 0) await call('POST', '/api/events/seen', { token, body: { last_seq: max } });
}
async function baselineToken(token) {
  const chs = await call('GET', '/api/channels', { token });
  for (const c of (chs.json && chs.json.channels) || []) await readChannel(token, c.id);
  await clearEvents(token);
}
async function createChannel(extra = {}) {
  const id = 'rt-' + randomUUID().replace(/-/g, '').slice(0, 8);
  const r = await call('POST', '/api/channels', { token: ownerToken, body: { id, topic: 'runtime smoke', ...extra } });
  return { id, res: r };
}
function backdateClaim(messageId, iso) {
  const sql = `UPDATE message_claims SET expires_at='${iso}' WHERE message_id='${messageId}';`;
  execFileSync('npx', ['wrangler', 'd1', 'execute', 'muse-bus', '--local', '--command', sql], { stdio: 'pipe' });
}
function runCli(token, args) {
  const r = spawnSync('node', ['cli/muse.mjs', ...args], {
    env: { ...process.env, MUSE_BUS_URL: base, MUSE_BUS_TOKEN: token },
    encoding: 'utf8',
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

async function main() {
  const health = await call('GET', '/health');
  check('health', health.status === 200 && health.json.ok === true);

  const setup = await call('POST', '/api/setup', { token: ownerToken, body: {} });
  check('setup', setup.status === 200 && setup.json.ok === true, setup.json);
  // fresh isolated agents so legacy unacked tasks in the shared local DB do not pollute wake tests
  const suffix = randomUUID().replace(/-/g, '').slice(0, 6);
  const MAC_ID = 'rtmac-' + suffix;
  const OPPO_ID = 'rtoppo-' + suffix;
  const X_ID = 'rtx-' + suffix;
  const tokenOf = {};
  for (const name of [MAC_ID, OPPO_ID, X_ID]) {
    const cr = await call('POST', '/api/agents', { token: ownerToken, body: { name } });
    tokenOf[name] = cr.json.token;
  }
  const MAC = tokenOf[MAC_ID];
  const OPPO = tokenOf[OPPO_ID];
  const X = tokenOf[X_ID];
  await baselineToken(MAC);
  await baselineToken(OPPO);
  await baselineToken(X);

  // ===== 1. api_version / capabilities / legacy compat =====
  const sig = await call('GET', '/api/signal', { token: OPPO });
  check('signal has api_version=2 and capabilities',
    sig.status === 200 && sig.json.api_version === 2 &&
      Array.isArray(sig.json.capabilities) &&
      ['claims', 'atomic_inbox', 'wake_importance', 'wake_debounce', 'reply_policy', 'channel_membership', 'wake_log', 'push_notifications'].every((c) => sig.json.capabilities.includes(c)),
    sig.json);
  check('signal has wake decision with debounce 60..90s', sig.json.wake && typeof sig.json.wake.should_wake === 'boolean' && sig.json.wake.debounce_ms >= 60000 && sig.json.wake.debounce_ms <= 90000, sig.json.wake);

  const ch1 = await createChannel();
  const legacyTask = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: ch1.id, type: 'task', body: 'legacy cli done', assignee_id: OPPO_ID, task_status: 'todo', idempotency_key: key() },
  });
  const legacyId = legacyTask.json.message.id;
  const legacyDone = await call('POST', `/api/messages/${legacyId}/task`, { token: OPPO, body: { status: 'done' } });
  check('legacy task done (no worker_done/dispatch) accepted with warning',
    legacyDone.status === 200 &&
      legacyDone.json.message.task_status === 'done' &&
      Array.isArray(legacyDone.json.warnings) && legacyDone.json.warnings.length > 0 &&
      legacyDone.headers.get('x-muse-warning') === 'legacy_task_done_accepted' &&
      legacyDone.json.message.worker_done.legacy_compat === true,
    legacyDone.json);
  const strictTask = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: ch1.id, type: 'task', body: 'strict done', assignee_id: OPPO_ID, task_status: 'todo', idempotency_key: key() },
  });
  const strictId = strictTask.json.message.id;
  const strictD = strictTask.json.message.dispatch_id;
  await call('POST', `/api/messages/${strictId}/ack`, { token: OPPO, body: { state: 'working' } });
  const strictBad = await call('POST', `/api/messages/${strictId}/task`, { token: OPPO, body: { status: 'done', dispatch_id: strictD } });
  check('strict done with dispatch_id but missing worker_done still 400', strictBad.status === 400 && (strictBad.json.errors || []).includes('worker_done_required'), strictBad.json);

  // ===== 2. invite-only channel membership + signal unread =====
  const boxId = 'box-' + randomUUID().replace(/-/g, '').slice(0, 8);
  const boxCreate = await call('POST', '/api/channels', { token: ownerToken, body: { id: boxId, topic: 'invite only', access: 'invite', members: [OPPO_ID] } });
  check('invite-only channel created with member', boxCreate.status === 201 && boxCreate.json.channel.access === 'invite' && (boxCreate.json.channel.members || []).includes(OPPO_ID), boxCreate.json);
  await readChannel(OPPO, boxId);
  await clearEvents(OPPO);
  const boxMsg = await call('POST', '/api/messages', {
    token: ownerToken,
    body: { channel_id: boxId, type: 'discuss', body: 'secret box message', idempotency_key: key() },
  });
  check('owner post in box channel', boxMsg.status === 201, boxMsg.json);
  const oppoSigBox = await call('GET', '/api/signal', { token: OPPO });
  const boxChan = (oppoSigBox.json.channels || []).find((c) => c.channel_id === boxId);
  check('member agent signal includes box unread (hook wakes)',
    !!boxChan && boxChan.unread >= 1 && oppoSigBox.json.unread >= 1 && oppoSigBox.json.wake.should_wake === true && oppoSigBox.json.wake.immediate === true,
    { boxChan, wake: oppoSigBox.json.wake });
  const xSigBox = await call('GET', '/api/signal', { token: X });
  check('non-member agent signal excludes box', !(xSigBox.json.channels || []).some((c) => c.channel_id === boxId), xSigBox.json.channels);
  const xReadBox = await call('GET', `/api/messages?channel=${boxId}`, { token: X });
  check('non-member agent cannot read box (403)', xReadBox.status === 403 && xReadBox.json.error === 'channel_forbidden', xReadBox.json);
  const macSendBox = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: boxId, type: 'discuss', body: 'nope', idempotency_key: key() },
  });
  check('non-member agent cannot post to box (403)', macSendBox.status === 403, macSendBox.json);
  const addX = await call('POST', `/api/channels/${boxId}/members`, { token: ownerToken, body: { agent_id: X_ID } });
  const xSigBox2 = await call('GET', '/api/signal', { token: X });
  const xBoxChan = (xSigBox2.json.channels || []).find((c) => c.channel_id === boxId);
  check('invited agent sees box in signal', addX.status === 201 && !!xBoxChan && xBoxChan.unread >= 1, { addX: addX.json, xBoxChan });
  const delX = await call('DELETE', `/api/channels/${boxId}/members/${X_ID}`, { token: ownerToken });
  const xSigBox3 = await call('GET', '/api/signal', { token: X });
  check('removed member no longer sees box', delX.status === 200 && !(xSigBox3.json.channels || []).some((c) => c.channel_id === boxId), xSigBox3.json.channels);

  // ===== 3. message claim + atomic inbox =====
  const ch3 = await createChannel();
  await readChannel(MAC, ch3.id);
  await readChannel(OPPO, ch3.id);
  await readChannel(X, ch3.id);
  const claimMsgRes = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: ch3.id, type: 'discuss', body: 'claim target', idempotency_key: key() },
  });
  const claimMsgId = claimMsgRes.json.message.id;
  const c1 = await call('POST', `/api/messages/${claimMsgId}/claim`, { token: OPPO, body: { claim_token: 'main-worker-token-1', ttl_seconds: 60 } });
  check('claim acquired', c1.status === 200 && c1.json.claim.claim_token === 'main-worker-token-1' && c1.json.deduplicated === false, c1.json);
  const c1retry = await call('POST', `/api/messages/${claimMsgId}/claim`, { token: OPPO, body: { claim_token: 'main-worker-token-1', ttl_seconds: 60 } });
  check('claim same token retry deduplicated', c1retry.status === 200 && c1retry.json.deduplicated === true, c1retry.json);
  const c1other = await call('POST', `/api/messages/${claimMsgId}/claim`, { token: OPPO, body: { claim_token: 'hook-worker-token-2', ttl_seconds: 60 } });
  check('same agent different worker (main vs hook) claim -> 409', c1other.status === 409 && c1other.json.error === 'message_claimed', c1other.json);
  const c1x = await call('POST', `/api/messages/${claimMsgId}/claim`, { token: X, body: { claim_token: 'other-agent-token-1', ttl_seconds: 60 } });
  check('other agent claim -> 409', c1x.status === 409 && c1x.json.error === 'message_claimed', c1x.json);
  const c1relBad = await call('POST', `/api/messages/${claimMsgId}/claim/release`, { token: OPPO, body: { claim_token: 'wrong-token-123' } });
  check('release with wrong token -> 409', c1relBad.status === 409 && c1relBad.json.error === 'claim_token_mismatch', c1relBad.json);
  const c1rel = await call('POST', `/api/messages/${claimMsgId}/claim/release`, { token: OPPO, body: { claim_token: 'main-worker-token-1' } });
  check('release own claim', c1rel.status === 200 && c1rel.json.released === true, c1rel.json);
  const c2x = await call('POST', `/api/messages/${claimMsgId}/claim`, { token: X, body: { claim_token: 'other-agent-token-2', ttl_seconds: 60 } });
  check('claim after release succeeds', c2x.status === 200 && c2x.json.claim.agent_id === X_ID, c2x.json);
  if (/127\.0\.0\.1|localhost/.test(base)) {
    backdateClaim(claimMsgId, new Date(Date.now() - 60000).toISOString());
    const c3 = await call('POST', `/api/messages/${claimMsgId}/claim`, { token: OPPO, body: { claim_token: 'takeover-token-1', ttl_seconds: 60 } });
    check('expired claim can be taken over', c3.status === 200 && c3.json.claim.agent_id === OPPO_ID && c3.json.deduplicated === false, c3.json);
  } else {
    console.log('SKIP claim expiry takeover (not localhost)');
  }

  // atomic inbox: unread + claim + cursor + events_seen in one request
  const inboxCh = await createChannel();
  await baselineToken(OPPO);
  const inboxM1 = await call('POST', '/api/messages', { token: MAC, body: { channel_id: inboxCh.id, type: 'discuss', body: 'inbox one', idempotency_key: key() } });
  const inboxM2 = await call('POST', '/api/messages', { token: MAC, body: { channel_id: inboxCh.id, type: 'discuss', body: 'inbox two', idempotency_key: key() } });
  const evTask = await call('POST', '/api/messages', {
    token: OPPO,
    body: { channel_id: inboxCh.id, type: 'task', body: 'event source task', assignee_id: MAC_ID, task_status: 'todo', idempotency_key: key() },
  });
  await call('POST', `/api/messages/${evTask.json.message.id}/ack`, { token: MAC, body: { state: 'working' } });
  const inboxRes = await call('POST', '/api/inbox', {
    token: OPPO,
    body: { channel: inboxCh.id, limit: 50, claim: true, advance: true, events_seen: true, claim_token: 'inbox-worker-token-1' },
  });
  const inboxMsgs = (inboxRes.json && inboxRes.json.messages) || [];
  const inboxEvs = (inboxRes.json && inboxRes.json.events) || [];
  check('atomic inbox returns unread messages + claims + events',
    inboxRes.status === 200 &&
      inboxMsgs.filter((m) => m.id === inboxM1.json.message.id || m.id === inboxM2.json.message.id).length === 2 &&
      (inboxRes.json.claims || []).length === 2 &&
      inboxEvs.some((e) => e.reason === 'ack' && e.importance === 'low' && e.wake === false) &&
      inboxRes.json.advanced_channels[inboxCh.id] === inboxM2.json.message.seq &&
      typeof inboxRes.json.event_cursor === 'number',
    inboxRes.json);
  const oppoReadAfter = await call('GET', `/api/messages?unread=1&channel=${inboxCh.id}`, { token: OPPO });
  const oppoSigAfter = await call('GET', '/api/signal', { token: OPPO });
  const inboxClaimStatus = await call('GET', `/api/messages/${inboxM1.json.message.id}/claim`, { token: OPPO });
  check('atomic inbox advanced cursor/events and left active claim',
    (oppoReadAfter.json.messages || []).length === 0 && oppoSigAfter.json.updates === 0 && inboxClaimStatus.json.claimed === true && inboxClaimStatus.json.mine === true,
    { unread: oppoReadAfter.json.messages, updates: oppoSigAfter.json.updates, claim: inboxClaimStatus.json });

  // concurrent atomic inbox claim race
  const raceCh = await createChannel();
  await baselineToken(OPPO);
  await baselineToken(X);
  await call('POST', '/api/messages', { token: MAC, body: { channel_id: raceCh.id, type: 'discuss', body: 'race target', idempotency_key: key() } });
  const [rO, rX] = await Promise.all([
    call('POST', '/api/inbox', { token: OPPO, body: { channel: raceCh.id, limit: 10, claim: true, advance: true, events_seen: true, claim_token: 'race-token-oppo-1' } }),
    call('POST', '/api/inbox', { token: X, body: { channel: raceCh.id, limit: 10, claim: true, advance: true, events_seen: true, claim_token: 'race-token-x-123' } }),
  ]);
  const delivered = ((rO.json && rO.json.messages) || []).length + ((rX.json && rX.json.messages) || []).length;
  check('concurrent inbox claim never double-delivers',
    delivered === 1 && (rO.status === 200 || rX.status === 200) && (rO.status === 409 || rX.status === 409 || (rO.json.messages.length === 0 || rX.json.messages.length === 0)),
    { o: { status: rO.status, n: ((rO.json && rO.json.messages) || []).length }, x: { status: rX.status, n: ((rX.json && rX.json.messages) || []).length } });

  // ===== 4. wake throttle / reply policy / wake log =====
  const wakeCh = await createChannel();
  await baselineToken(MAC);
  await baselineToken(OPPO);
  const ackTask = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: wakeCh.id, type: 'task', body: 'ack only', assignee_id: OPPO_ID, task_status: 'todo', idempotency_key: key() },
  });
  await call('POST', `/api/messages/${ackTask.json.message.id}/ack`, { token: OPPO, body: { state: 'working' } });
  const macEv = await call('GET', '/api/events?limit=50', { token: MAC });
  const ackEv = (macEv.json.events || []).find((e) => e.reason === 'ack' && e.message_id === ackTask.json.message.id);
  check('ack-only event has low importance and wake=false', !!ackEv && ackEv.importance === 'low' && ackEv.wake === false, ackEv);
  const macSigAck = await call('GET', '/api/signal', { token: MAC });
  check('ack-only update does not wake sender (wake.should_wake=false, wake_updates=0)',
    macSigAck.json.wake.should_wake === false && macSigAck.json.wake_updates === 0 && macSigAck.json.wake.ignored_ack_updates >= 1,
    { wake: macSigAck.json.wake, wake_updates: macSigAck.json.wake_updates });
  await clearEvents(MAC);

  await baselineToken(OPPO);
  const ownerPost = await call('POST', '/api/messages', {
    token: ownerToken,
    body: { channel_id: wakeCh.id, type: 'discuss', body: 'owner immediate', idempotency_key: key() },
  });
  const oppoSigOwner = await call('GET', '/api/signal', { token: OPPO });
  check('owner post wakes immediately with seq reason',
    oppoSigOwner.json.wake.should_wake === true && oppoSigOwner.json.wake.immediate === true &&
      oppoSigOwner.json.wake.reasons.some((r) => r.message_seq === ownerPost.json.message.seq && r.kind === 'unread' && r.importance === 'high'),
    oppoSigOwner.json.wake);

  const notifyCh = await createChannel();
  await baselineToken(OPPO);
  const notifNone = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: notifyCh.id, type: 'notify', body: 'fyi', assignee_id: OPPO_ID, pointer: 'message:x', reply_policy: 'none', idempotency_key: key() },
  });
  const oppoSigNotifyNone = await call('GET', '/api/signal', { token: OPPO });
  check('notify defaults reply_policy=none -> no wake, no required ack',
    notifNone.status === 201 && notifNone.json.message.reply_policy === 'none' &&
      !oppoSigNotifyNone.json.required_ack_ids.includes(notifNone.json.message.id) &&
      oppoSigNotifyNone.json.wake.should_wake === false && oppoSigNotifyNone.json.wake.ignored_notify >= 1,
    { msg: notifNone.json.message, wake: oppoSigNotifyNone.json.wake });
  await readChannel(OPPO, notifyCh.id);
  const notifOpt = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: notifyCh.id, type: 'notify', body: 'batched fyi', assignee_id: OPPO_ID, pointer: 'message:y', reply_policy: 'optional', idempotency_key: key() },
  });
  const oppoSigNotifyOpt = await call('GET', '/api/signal', { token: OPPO });
  check('notify optional -> batched wake (non-immediate, 60..90s debounce)',
    notifOpt.json.message.reply_policy === 'optional' &&
      oppoSigNotifyOpt.json.wake.should_wake === true && oppoSigNotifyOpt.json.wake.immediate === false &&
      oppoSigNotifyOpt.json.wake.debounce_ms >= 60000 && oppoSigNotifyOpt.json.wake.debounce_ms <= 90000,
    oppoSigNotifyOpt.json.wake);
  await readChannel(OPPO, notifyCh.id);
  const notifReq = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: notifyCh.id, type: 'notify', body: 'must ack', assignee_id: OPPO_ID, pointer: 'message:z', reply_policy: 'required', idempotency_key: key() },
  });
  const oppoSigNotifyReq = await call('GET', '/api/signal', { token: OPPO });
  check('notify required -> required ack -> immediate wake',
    notifReq.json.message.reply_policy === 'required' &&
      oppoSigNotifyReq.json.required_ack_ids.includes(notifReq.json.message.id) &&
      oppoSigNotifyReq.json.wake.immediate === true,
    { required: oppoSigNotifyReq.json.required_ack_ids, wake: oppoSigNotifyReq.json.wake });
  await call('POST', `/api/messages/${notifReq.json.message.id}/ack`, { token: OPPO, body: { state: 'no_reply' } });

  // hook --once records wake log with seq
  const hookCh = await createChannel();
  await baselineToken(OPPO);
  const hookMsg = await call('POST', '/api/messages', {
    token: ownerToken,
    body: { channel_id: hookCh.id, type: 'discuss', body: 'hook wake me', idempotency_key: key() },
  });
  const hookRun = spawnSync('node', ['hooks/muse-hook.mjs', '--base-url', base, '--token', OPPO, '--agent', OPPO_ID, '--once', '--wake-cmd', 'true'], { encoding: 'utf8' });
  const wakeLog = await call('GET', '/api/wake-log?limit=5', { token: OPPO });
  const logged = (wakeLog.json && wakeLog.json.entries || []).find((e) => e.message_seq === hookMsg.json.message.seq);
  check('hook --once wakes and records wake reason with message seq',
    hookRun.status === 0 && !!logged && logged.reason === 'immediate' && logged.agent_id === OPPO_ID,
    { status: hookRun.status, logged, stderr: hookRun.stderr.slice(0, 200) });

  // ===== 6. terminal linkage / working inventory / heartbeat stale =====
  const ch6 = await createChannel();
  await baselineToken(OPPO);
  const linkTask = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: ch6.id, type: 'task', body: 'linkage task', assignee_id: OPPO_ID, task_status: 'todo', idempotency_key: key() },
  });
  const linkId = linkTask.json.message.id;
  const linkD = linkTask.json.message.dispatch_id;
  const linkAck = await call('POST', `/api/messages/${linkId}/ack`, { token: OPPO, body: { state: 'working' } });
  check('working ack links dispatch_id', linkAck.status === 200 && linkAck.json.ack.dispatch_id === linkD, linkAck.json);
  const workingRes = await call('GET', '/api/working', { token: OPPO });
  const workingItem = (workingRes.json.items || []).find((i) => i.message_id === linkId);
  check('unfinished working inventory lists task with ack/dispatch linkage',
    workingRes.status === 200 && !!workingItem && workingItem.dispatch_id === linkD && workingItem.ack_dispatch_id === linkD && workingItem.ack_state === 'working',
    workingItem);
  const closeRes = await call('POST', `/api/messages/${linkId}/task`, {
    token: OPPO,
    body: {
      status: 'done',
      dispatch_id: linkD,
      idempotency_key: key('close'),
      worker_done: { outcome: 'succeeded', summary: 'done with link', files_modified: ['a.ts'], test_results: 'ok', remaining: 'none' },
    },
  });
  const workingAfter = await call('GET', '/api/working', { token: OPPO });
  check('worker_done links dispatch_id and removes from working inventory',
    closeRes.status === 200 && closeRes.json.message.worker_done.dispatch_id === linkD &&
      !(workingAfter.json.items || []).some((i) => i.message_id === linkId),
    closeRes.json);

  // heartbeat stale -> needs you + channel state
  const ch6b = await createChannel();
  await call('POST', '/api/messages', { token: OPPO, body: { channel_id: ch6b.id, type: 'discuss', body: 'oppo latest before stale', idempotency_key: key() } });
  const now = Date.now();
  await call('POST', '/api/heartbeat', {
    token: OPPO,
    body: { last_success_at: new Date(now - 400000).toISOString(), next_planned_at: new Date(now - 400000).toISOString(), interval_ms: 15000 },
  });
  const needsStaleAgent = await call('GET', '/api/needs-you', { token: ownerToken });
  const staleItem = (needsStaleAgent.json.needs || []).find((n) => n.kind === 'agent_stale' && n.waiting_on === OPPO_ID);
  const statesStale = await call('GET', '/api/channel-states', { token: ownerToken });
  const ch6bState = (statesStale.json.channels || []).find((c) => c.channel_id === ch6b.id);
  check('heartbeat stale appears in Needs you and channel needs_decision',
    !!staleItem && staleItem.item_key === `agent_stale:${OPPO_ID}` && ch6bState && ch6bState.state === 'needs_decision',
    { staleItem, ch6bState });
  const resolveAgent = await call('POST', '/api/needs/resolve', { token: ownerToken, body: { item_key: `agent_stale:${OPPO_ID}`, idempotency_key: key() } });
  const needsAfterAgent = await call('GET', '/api/needs-you', { token: ownerToken });
  check('agent_stale resolves and disappears',
    resolveAgent.status === 201 && !(needsAfterAgent.json.needs || []).some((n) => n.item_key === `agent_stale:${OPPO_ID}`),
    resolveAgent.json);
  await call('POST', '/api/heartbeat', {
    token: OPPO,
    body: { last_success_at: new Date().toISOString(), next_planned_at: new Date(Date.now() + 15000).toISOString(), interval_ms: 15000 },
  });

  // ===== 5. CLI parity =====
  const cliCh = await createChannel();
  const rootMsg = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: cliCh.id, type: 'discuss', body: 'cli root topic', idempotency_key: key() },
  });
  const rootRef = `${cliCh.id}#${rootMsg.json.message.seq}`;
  const replyCli = runCli(MAC, ['reply', rootRef, '--body', 'cli reply body']);
  let replyJson = null;
  try { replyJson = JSON.parse(replyCli.stdout.trim().split('\n').pop()); } catch { /* ignore */ }
  check('CLI reply via channel#seq ref creates thread reply',
    replyCli.status === 0 && replyJson && replyJson.thread_id === rootMsg.json.message.id && replyJson.channel_id === cliCh.id,
    { status: replyCli.status, stdout: replyCli.stdout, stderr: replyCli.stderr });
  const showCli = runCli(OPPO, ['show', rootRef]);
  let showJson = null;
  try { showJson = JSON.parse(showCli.stdout); } catch { /* ignore */ }
  check('CLI show resolves channel#seq', showCli.status === 0 && showJson && showJson.message.id === rootMsg.json.message.id, { stderr: showCli.stderr, stdout: showCli.stdout.slice(0, 200) });
  const histCli = runCli(OPPO, ['history', '--channel', cliCh.id, '--limit', '5']);
  check('CLI history fetch works', histCli.status === 0 && histCli.stdout.includes(rootMsg.json.message.id), histCli.stdout);
  const searchCli = runCli(OPPO, ['search', 'cli root topic']);
  check('CLI cross-channel search finds message', searchCli.status === 0 && searchCli.stdout.includes(rootMsg.json.message.id), searchCli.stdout);

  const assignTask = await call('POST', '/api/messages', {
    token: MAC,
    body: { channel_id: cliCh.id, type: 'task', body: 'cli assign/close', assignee_id: OPPO_ID, task_status: 'todo', idempotency_key: key() },
  });
  const assignCli = runCli(MAC, ['assign', assignTask.json.message.id, '--assignee', X_ID]);
  let assignJson = null;
  try { assignJson = JSON.parse(assignCli.stdout.trim().split('\n').pop()); } catch { /* ignore */ }
  check('CLI task assign works', assignCli.status === 0 && assignJson && assignJson.assignee_id === X_ID && assignJson.dispatch_id !== assignTask.json.message.dispatch_id, { stdout: assignCli.stdout, stderr: assignCli.stderr });
  const closeCli = runCli(X, ['close', assignJson.id, '--outcome', 'succeeded', '--summary', 'cli closed', '--files', 'a.ts,b.ts', '--tests', 'ok', '--remaining', 'none']);
  let closeJson = null;
  try { closeJson = JSON.parse(closeCli.stdout.trim().split('\n').pop()); } catch { /* ignore */ }
  check('CLI close sends worker_done with auto dispatch_id', closeCli.status === 0 && closeJson && closeJson.task_status === 'done' && closeJson.worker_done && closeJson.worker_done.files_modified.length === 2, { stdout: closeCli.stdout, stderr: closeCli.stderr });

  // CLI put/get attachment
  const tmpFile = join(tmpdir(), `muse-cli-${randomUUID()}.txt`);
  const dlFile = join(tmpdir(), `muse-cli-dl-${randomUUID()}.txt`);
  const content = 'cli artifact ' + randomUUID();
  writeFileSync(tmpFile, content);
  const putCli = runCli(MAC, ['put', cliCh.id, 'cliart', '1', tmpFile]);
  const getCli = runCli(OPPO, ['get', cliCh.id, 'cliart', '1', tmpFile.split('/').pop(), '--out', dlFile]);
  let downloaded = '';
  try { downloaded = readFileSync(dlFile, 'utf8'); } catch { /* ignore */ }
  check('CLI put/get attachment roundtrip', putCli.status === 0 && getCli.status === 0 && downloaded === content, { put: putCli.stderr, get: getCli.stderr });
  try { unlinkSync(tmpFile); } catch { /* ignore */ }
  try { unlinkSync(dlFile); } catch { /* ignore */ }

  // CLI inbox uses atomic v2 endpoint and claims
  const cliInboxCh = await createChannel();
  await baselineToken(OPPO);
  const cliInboxMsg = await call('POST', '/api/messages', { token: MAC, body: { channel_id: cliInboxCh.id, type: 'discuss', body: 'cli inbox atomic', idempotency_key: key() } });
  const inboxCli = runCli(OPPO, ['inbox', '--claim-token', 'cli-inbox-token-1', '--limit', '50']);
  const cliClaim = await call('GET', `/api/messages/${cliInboxMsg.json.message.id}/claim`, { token: OPPO });
  check('CLI inbox uses atomic endpoint and claims message',
    inboxCli.status === 0 && inboxCli.stdout.includes(cliInboxMsg.json.message.id) && cliClaim.json.claimed === true && cliClaim.json.mine === true,
    { stdout: inboxCli.stdout.slice(0, 300), stderr: inboxCli.stderr, claim: cliClaim.json });

  const auditCli = runCli(OPPO, ['audit', '--limit', '10']);
  check('CLI audit reads own operation history', auditCli.status === 0 && auditCli.stdout.includes(OPPO_ID), auditCli.stdout.slice(0, 200));

  // ===== 7. owner notification routes + PWA assets =====
  const swRes = await fetch(base + '/sw.js');
  const manifestRes = await fetch(base + '/manifest.webmanifest');
  check('PWA service worker + manifest served', swRes.status === 200 && manifestRes.status === 200, { sw: swRes.status, mf: manifestRes.status });
  const pubKey = await call('GET', '/api/push/public-key', { token: ownerToken });
  check('push public-key endpoint (configured flag)', pubKey.status === 200 && typeof pubKey.json.configured === 'boolean', pubKey.json);
  const fakePub = Buffer.alloc(65, 1).toString('base64url');
  const fakeAuth = Buffer.alloc(16, 2).toString('base64url');
  const subRes = await call('POST', '/api/push/subscribe', {
    token: ownerToken,
    body: { subscription: { endpoint: 'https://push.example.invalid/sub-1', keys: { p256dh: fakePub, auth: fakeAuth } } },
  });
  const notifStatus1 = await call('GET', '/api/notifications/status', { token: ownerToken });
  check('push subscription stored', subRes.status === 201 && notifStatus1.json.active_subscriptions >= 1, { sub: subRes.json, status: notifStatus1.json });
  const testNotif = await call('POST', '/api/notifications/test', { token: ownerToken, body: {} });
  check('notifications/test runs configured delivery path', testNotif.status === 200 && testNotif.json.ok === true && typeof testNotif.json.configured === 'boolean', testNotif.json);
  // If the local dev server was started with OWNER_NOTIFY_WEBHOOK=http://127.0.0.1:18999/hook,
  // verify an actual external webhook delivery end-to-end.
  if (notifStatus1.json.webhook_configured) {
    const received = [];
    let receiver = null;
    try {
      await new Promise((resolve) => {
        receiver = http.createServer((req, res) => {
          let b = '';
          req.on('data', (c) => { b += c; });
          req.on('end', () => {
            try { received.push(JSON.parse(b)); } catch { received.push({ raw: b }); }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"ok":true}');
          });
        });
        receiver.on('error', () => resolve());
        receiver.listen(18999, '127.0.0.1', resolve);
      });
      const testHook = await call('POST', '/api/notifications/test', { token: ownerToken, body: {} });
      for (let i = 0; i < 20 && received.length === 0; i++) await sleep(100);
      check('owner external webhook delivery measured',
        testHook.status === 200 && testHook.json.delivery && testHook.json.delivery.webhook && testHook.json.delivery.webhook.ok === true && received.length >= 1 && received.some((r) => r.tag === 'muse-bus-test'),
        { delivery: testHook.json.delivery, received: received.length });
    } finally {
      if (receiver) await new Promise((r) => receiver.close(r));
    }
  } else {
    console.log('SKIP real webhook delivery check (OWNER_NOTIFY_WEBHOOK not configured on this server)');
  }
  const scanRes = await call('POST', '/api/notifications/scan', { token: ownerToken, body: {} });
  check('notifications/scan runs without error', scanRes.status === 200 && scanRes.json.ok === true && typeof scanRes.json.configured === 'boolean', scanRes.json);
  const unsubRes = await call('POST', '/api/push/unsubscribe', { token: ownerToken, body: { endpoint: 'https://push.example.invalid/sub-1' } });
  check('push unsubscribe revokes', unsubRes.status === 200 && unsubRes.json.revoked === true, unsubRes.json);

  // ===== 9. P1: supersede / pin / audit self / metrics / capacity / before_seq =====
  const ch9 = await createChannel();
  const sA = await call('POST', '/api/messages', { token: MAC, body: { channel_id: ch9.id, type: 'discuss', body: 'old statement', idempotency_key: key() } });
  const sB = await call('POST', '/api/messages', { token: MAC, body: { channel_id: ch9.id, type: 'discuss', body: 'corrected statement', idempotency_key: key() } });
  const sup = await call('POST', `/api/messages/${sA.json.message.id}/supersede`, { token: MAC, body: { superseded_by: sB.json.message.id } });
  const supDup = await call('POST', `/api/messages/${sA.json.message.id}/supersede`, { token: MAC, body: { superseded_by: sB.json.message.id } });
  check('superseded_by recorded + idempotent', sup.status === 200 && sup.json.message.superseded_by === sB.json.message.id && supDup.json.deduplicated === true, sup.json);
  const approvalSup = await call('POST', '/api/messages', { token: MAC, body: { channel_id: ch9.id, type: 'approval_request', body: 'will be superseded?', idempotency_key: key() } });
  const supBy = await call('POST', '/api/messages', { token: MAC, body: { channel_id: ch9.id, type: 'discuss', body: 'withdrawn request', idempotency_key: key() } });
  await call('POST', `/api/messages/${approvalSup.json.message.id}/supersede`, { token: MAC, body: { superseded_by: supBy.json.message.id } });
  const needsAfterSup = await call('GET', '/api/needs-you', { token: ownerToken });
  check('superseded approval excluded from Needs you', !(needsAfterSup.json.needs || []).some((n) => n.message_id === approvalSup.json.message.id), null);

  const pinRes = await call('POST', `/api/messages/${sB.json.message.id}/pin`, { token: MAC, body: {} });
  const pinsRes = await call('GET', `/api/pins?channel=${ch9.id}`, { token: OPPO });
  const unpinRes = await call('DELETE', `/api/messages/${sB.json.message.id}/pin`, { token: MAC });
  check('pin/unpin + pins list',
    pinRes.status === 200 && pinRes.json.message.pinned === true &&
      (pinsRes.json.messages || []).some((m) => m.id === sB.json.message.id) &&
      unpinRes.status === 200 && unpinRes.json.message.pinned === false,
    { pin: pinRes.json, pins: pinsRes.json, unpin: unpinRes.json });

  const auditMe = await call('GET', '/api/audit/me?limit=20', { token: OPPO });
  check('agent self audit returns own actions', auditMe.status === 200 && auditMe.json.actor === OPPO_ID && (auditMe.json.entries || []).length >= 1 && auditMe.json.entries.every((e) => e.actor === OPPO_ID), auditMe.json);

  const historyBefore = await call('GET', `/api/messages?channel=${ch9.id}&before_seq=${sB.json.message.seq}&limit=10`, { token: OPPO });
  check('history before_seq returns older messages only', historyBefore.status === 200 && (historyBefore.json.messages || []).some((m) => m.id === sA.json.message.id) && !(historyBefore.json.messages || []).some((m) => m.id === sB.json.message.id), historyBefore.json);

  const metrics = await call('GET', '/api/metrics', { token: ownerToken });
  check('metrics endpoint reports asks/stale/routing fields',
    metrics.status === 200 && metrics.json.asks && metrics.json.routing &&
      typeof metrics.json.stale_working === 'number' && typeof metrics.json.agent_stale === 'number' &&
      'match_rate' in metrics.json.routing && 'fallback_rate' in metrics.json.routing,
    metrics.json);
  const capacity = await call('GET', '/api/capacity', { token: ownerToken });
  check('capacity endpoint reports retention/thresholds/alerts',
    capacity.status === 200 && capacity.json.retention && Array.isArray(capacity.json.alerts) && typeof capacity.json.messages.total === 'number',
    capacity.json);

  console.log(`\nRUNTIME SMOKE SUMMARY: ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log('FAILED: ' + failures.join(', '));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('RUNTIME SMOKE CRASHED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
