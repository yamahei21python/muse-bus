#!/usr/bin/env node
// muse-bus CLI (zero dependencies, Node >= 18).
//
// Env: MUSE_BUS_URL, MUSE_BUS_TOKEN (agent token or owner token), optionally MUSE_AGENT
// Usage: node cli/muse.mjs <command> [options]
//
// Commands:
//   signal                                   GET /api/signal (api_version/capabilities/wake)
//   inbox [--channel c] [--limit n] [--no-advance] [--no-claim] [--claim-ttl sec] [--claim-token t]
//                                            atomic inbox (messages+events+claims+cursors) on v2; legacy fallback
//   send --channel c --type t --body "..." [--priority 0|1|2] [--thread id] [--reply-to ref] [--assignee id]
//        [--task-status todo|doing|done] [--pointer p] [--artifact name:version:filename] [--reply-policy required|optional|none]
//        [--meta key=value ...] [--key idempotency-key]
//        (ask: --type ask --meta 'options=["A","B"]' [--meta 'deadline=2027-01-01T00:00:00Z'])
//   reply <ref> --body "..." [--type discuss|notify|task|artifact|approval_request] [--assignee id] [--key idem-key]
//   show <ref>                               resolve channel#seq or message-id and print JSON
//   history --channel c [--limit n] [--before-seq n] [--after-seq n] [--tail]
//   ack <ref> --state working|cant|no_reply [--note "..."]
//   task <ref> --status todo|doing|done [--dispatch dsp_...]
//        done: --outcome succeeded|failed|blocked --summary "..." (--files a,b | --commit sha | --pr url)
//              --tests "..." --remaining "..." [--key idem-key]
//   close <ref> --outcome succeeded|failed|blocked --summary "..." ...   (auto dispatch_id + worker_done)
//   assign <ref> --assignee <agent>
//   claim <ref> [--ttl sec] [--claim-token t] / release <ref> [--claim-token t]
//   answer <ask-ref> (--option "label" | --option-index 0) [--key idem-key]   (owner token)
//   needs [--waiting]                                                        (owner token)
//   working [--all]                          unfinished working inventory (owner: all, agent: own)
//   copied <ref> --ref "muse-brain@<commit>:<path>#L12"
//   promote <ref> [--body "one line"]
//   pin <ref> / unpin <ref>
//   supersede <ref> --by <ref>
//   search <query> [--channel c] [--limit n]   (cross-channel when --channel omitted)
//   put <channel> <name> <version> <file> [--filename x] [--content-type t]
//   get <channel> <name> <version> <filename> [--out file]
//   audit [--limit n]                        own audit history (agent token)
//   wake-log [--limit n] [--agent id]        (owner can filter agent)
//   metrics / capacity                       (owner token)
//   approve <ref> [--deny] [--note "..."]     (owner token)
//   pause on|off                                     (owner token)
//   status                                           (owner token, JSON)
//   channels

import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';

const BOOLEAN_FLAGS = new Set(['no-advance', 'no-claim', 'deny', 'help', 'waiting', 'off', 'tail', 'all']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 0) {
      const key = a.slice(2, eq);
      const val = a.slice(eq + 1);
      if (key === 'meta') {
        if (!flags.meta) flags.meta = [];
        flags.meta.push(val);
      } else flags[key] = val;
      continue;
    }
    const key = a.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      if (key === 'meta') {
        if (!flags.meta) flags.meta = [];
        flags.meta.push(next);
      } else flags[key] = next;
      i++;
    }
  }
  return { positional, flags };
}

function getConfig(flags) {
  const baseUrl = String(flags.url || process.env.MUSE_BUS_URL || '').replace(/\/+$/, '');
  const token = String(flags.token || process.env.MUSE_BUS_TOKEN || '');
  if (!baseUrl || !token) {
    console.error('muse: MUSE_BUS_URL and MUSE_BUS_TOKEN (or --url / --token) are required');
    process.exit(2);
  }
  return { baseUrl, token };
}

function usage() {
  console.log(`muse-bus CLI

Env: MUSE_BUS_URL, MUSE_BUS_TOKEN (agent or owner token)

  signal
  inbox [--channel c] [--limit n] [--no-advance] [--no-claim] [--claim-ttl sec] [--claim-token t]
  send --channel c --type discuss|notify|task|artifact|approval_request|decision|ask --body "..." [options]
       [--priority 0|1|2] [--thread id|--reply-to ref] [--assignee id] [--task-status todo|doing|done]
       [--reply-policy required|optional|none] [--pointer p] [--artifact name:version:filename]
       [--meta k=v ...] [--key idem-key]
  reply <ref> --body "..." [--type ...] [--assignee id]
  show <ref>                       (message-id or channel#seq)
  history --channel c [--limit n] [--before-seq n] [--after-seq n] [--tail]
  ack <ref> --state working|cant|no_reply [--note "reason"]
  task <ref> --status todo|doing|done [--dispatch dsp_...]
       done: --outcome succeeded|failed|blocked --summary "..." (--files a,b | --commit sha | --pr url)
             --tests "..." --remaining "..." [--key idem-key]
  close <ref> --outcome ... --summary ... [--dispatch dsp_...] [--key idem-key]
  assign <ref> --assignee agent-id
  claim <ref> [--ttl sec] [--claim-token t] / release <ref> [--claim-token t]
  answer <ask-ref> (--option "label" | --option-index 0) [--key idem-key]   (owner token)
  needs [--waiting]                                                         (owner token)
  working / pin <ref> / unpin <ref> / supersede <ref> --by <ref>
  copied <ref> --ref "muse-brain@<commit>:<path>#L12"
  promote <ref> [--body "one line"]
  search <query> [--channel c] [--limit n]
  put <channel> <name> <version> <file> [--filename x] [--content-type t]
  get <channel> <name> <version> <filename> [--out file]
  audit [--limit n] / wake-log [--agent id] / metrics / capacity
  approve <ref> [--deny] [--note "..."]   (owner token)
  pause on|off                             (owner token)
  status                                   (owner token)
  channels`);
}

async function request(cfg, method, path, opts = {}) {
  const { baseUrl, token } = cfg;
  const attempts = opts.retries ?? 1;
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const headers = { authorization: `Bearer ${token}` };
      const init = { method, headers };
      if (opts.body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = JSON.stringify(opts.body);
      }
      const res = await fetch(baseUrl + path, init);
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (!res.ok || (data && data.ok === false)) {
        const msg = (data && (data.message || (data.errors && data.errors.join(', ')))) || `HTTP ${res.status}`;
        const err = new Error(msg);
        err.status = res.status;
        err.data = data;
        if (opts.retryServer && res.status >= 500 && attempt < attempts - 1) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw err;
      }
      return data;
    } catch (err) {
      if (err && typeof err.status === 'number') throw err;
      lastErr = err;
      if (attempt < attempts - 1) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error('request failed');
}

function parseMeta(entries) {
  const meta = {};
  for (const entry of entries || []) {
    const idx = String(entry).indexOf('=');
    if (idx < 0) throw new Error(`--meta must be key=value: ${entry}`);
    const key = entry.slice(0, idx);
    const raw = entry.slice(idx + 1);
    let val = raw;
    try { val = JSON.parse(raw); } catch { /* keep string */ }
    meta[key] = val;
  }
  return meta;
}

function printMessageSummary(m) {
  console.log(JSON.stringify({
    ok: true,
    id: m.id,
    seq: m.seq,
    channel_seq: m.channel_seq ?? null,
    channel_id: m.channel_id,
    type: m.type,
    deduplicated: m.deduplicated,
  }));
}

async function resolveRef(cfg, ref) {
  if (!ref) throw new Error('ref required');
  if (!String(ref).includes('#')) return { id: String(ref) };
  const res = await request(cfg, 'GET', `/api/resolve-ref?ref=${encodeURIComponent(String(ref))}`);
  return res.message;
}

async function resolveId(cfg, ref) {
  const m = await resolveRef(cfg, ref);
  return m && m.id ? m.id : String(ref);
}

function printInbox(msgs, events, extra) {
  const ackLine = (acks) => acks.map((a) => `${a.agent_id}=${a.state}${a.note ? `(${a.note})` : ''}`).join(', ');
  if (!msgs.length && !events.length) {
    console.log('no unread messages or updates');
  } else {
    for (const m of msgs) {
      const head = [`#${m.channel_seq ?? m.seq}`, `[${m.channel_id}]`, m.type, `p${m.priority}`, `from=${m.sender_id}`, `id=${m.id}`];
      if (m.assignee_id) head.push(`assignee=${m.assignee_id}`);
      if (m.thread_id) head.push(`thread=${m.thread_id}`);
      if (m.pointer) head.push(`pointer=${m.pointer}`);
      if (m.task_status) head.push(`task=${m.task_status}`);
      if (m.approval_status) head.push(`approval=${m.approval_status}`);
      if (m.reply_policy) head.push(`reply_policy=${m.reply_policy}`);
      if (m.type === 'artifact' && m.meta && m.meta.name) head.push(`artifact=${m.meta.name}:v${m.meta.version}:${m.meta.filename}`);
      if (m.meta && m.meta.copied) head.push(`copied=${m.meta.copied.ref}`);
      console.log(head.join(' '));
      if (m.body) console.log('  ' + String(m.body).replace(/\n/g, '\n  '));
      if (m.acks && m.acks.length) console.log('  acks: ' + ackLine(m.acks));
    }
    for (const e of events) {
      const m = e.message;
      let line = `UPDATE #${e.seq} reason=${e.reason} importance=${e.importance || 'normal'} message_id=${e.message_id}`;
      if (m) {
        line += ` [#${m.channel_seq ?? m.seq} ${m.channel_id}] ${m.type} from=${m.sender_id}`;
        if (m.task_status) line += ` task=${m.task_status}`;
        if (m.approval_status) line += ` approval=${m.approval_status}`;
      }
      console.log(line);
      if (m && m.body) console.log('  ' + String(m.body).replace(/\n/g, '\n  '));
      if (m && m.acks && m.acks.length) console.log('  acks: ' + ackLine(m.acks));
    }
  }
  if (extra) console.log(extra);
}

async function cmdInbox(cfg, flags) {
  const limit = Number(flags.limit || 50);
  const body = {
    limit,
    claim: !flags['no-claim'],
    advance: !flags['no-advance'],
    events_seen: !flags['no-advance'],
  };
  if (flags.channel) body.channel = String(flags.channel);
  if (flags['claim-ttl']) body.claim_ttl_seconds = Number(flags['claim-ttl']);
  if (flags['claim-token']) body.claim_token = String(flags['claim-token']);
  let res = null;
  try {
    res = await request(cfg, 'POST', '/api/inbox', { body });
  } catch (err) {
    if (err && err.status === 404) res = null;
    else throw err;
  }
  if (res) {
    const notes = [];
    if (res.claims && res.claims.length) notes.push(`claims: ${res.claims.map((c) => `${c.message_id}:${c.expires_at}`).join(', ')}`);
    if (res.advanced_channels && Object.keys(res.advanced_channels).length) notes.push('advanced cursors: ' + JSON.stringify(res.advanced_channels));
    if (res.event_cursor) notes.push('advanced event cursor: ' + res.event_cursor);
    printInbox(res.messages || [], res.events || [], notes.join('\n'));
    return;
  }
  // Legacy server fallback (pre-v2): separate unread/events + cursor/events-seen calls.
  let q = `/api/messages?unread=1&limit=${encodeURIComponent(limit)}`;
  if (flags.channel) q += `&channel=${encodeURIComponent(flags.channel)}`;
  const legacy = await request(cfg, 'GET', q);
  const msgs = legacy.messages || [];
  const evRes = await request(cfg, 'GET', '/api/events?limit=50');
  const events = (evRes.events || []).filter((e) => !flags.channel || (e.message && e.message.channel_id === flags.channel));
  const notes = [];
  if (!flags['no-advance']) {
    const maxByChannel = {};
    for (const m of msgs) maxByChannel[m.channel_id] = Math.max(maxByChannel[m.channel_id] || 0, m.seq);
    for (const ch of Object.keys(maxByChannel)) {
      await request(cfg, 'POST', '/api/cursors', { body: { channel_id: ch, last_seq: maxByChannel[ch] } });
    }
    if (Object.keys(maxByChannel).length) notes.push('advanced cursors: ' + JSON.stringify(maxByChannel));
    if (events.length) {
      const maxEventSeq = events.reduce((mx, e) => Math.max(mx, e.seq), 0);
      await request(cfg, 'POST', '/api/events/seen', { body: { last_seq: maxEventSeq } });
      notes.push('advanced event cursor: ' + maxEventSeq);
    }
  }
  printInbox(msgs, events, notes.join('\n'));
}

async function cmdSend(cfg, flags) {
  let channel = flags.channel ? String(flags.channel) : '';
  let threadId = flags.thread ? String(flags.thread) : undefined;
  if (flags['reply-to']) {
    const src = await resolveRef(cfg, String(flags['reply-to']));
    if (!channel) channel = src.channel_id;
    threadId = src.id;
  }
  if (!channel) throw new Error('--channel is required');
  if (!flags.type) throw new Error('--type is required');
  const payload = {
    channel_id: channel,
    type: flags.type,
    body: flags.body !== undefined ? String(flags.body) : '',
    idempotency_key: flags.key ? String(flags.key) : `cli-${randomUUID()}`,
  };
  if (flags.priority !== undefined) payload.priority = Number(flags.priority);
  if (threadId) payload.thread_id = threadId;
  if (flags.assignee) payload.assignee_id = String(flags.assignee);
  if (flags['task-status']) payload.task_status = String(flags['task-status']);
  if (flags['reply-policy']) payload.reply_policy = String(flags['reply-policy']);
  if (flags.pointer) payload.pointer = String(flags.pointer);
  if (flags.artifact) {
    const parts = String(flags.artifact).split(':');
    if (parts.length !== 3) throw new Error('--artifact must be name:version:filename');
    payload.artifact = { name: parts[0], version: Number(parts[1]), filename: parts[2] };
  }
  if (flags.meta) payload.meta = parseMeta(flags.meta);

  const res = await request(cfg, 'POST', '/api/messages', { body: payload, retries: 3, retryServer: true });
  const m = res.message || {};
  console.log(JSON.stringify({
    ok: true,
    id: m.id,
    seq: m.seq,
    channel_seq: m.channel_seq ?? null,
    channel_id: m.channel_id,
    type: m.type,
    deduplicated: !!res.deduplicated,
  }));
}

async function cmdReply(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('reply: <message-id|channel#seq> required');
  const src = await resolveRef(cfg, ref);
  const payload = {
    channel_id: src.channel_id,
    type: flags.type ? String(flags.type) : 'discuss',
    body: flags.body !== undefined ? String(flags.body) : '',
    thread_id: src.id,
    idempotency_key: flags.key ? String(flags.key) : `cli-reply-${randomUUID()}`,
  };
  if (flags.priority !== undefined) payload.priority = Number(flags.priority);
  if (flags.assignee) payload.assignee_id = String(flags.assignee);
  if (flags['task-status']) payload.task_status = String(flags['task-status']);
  if (flags['reply-policy']) payload.reply_policy = String(flags['reply-policy']);
  if (flags.pointer) payload.pointer = String(flags.pointer);
  if (flags.meta) payload.meta = parseMeta(flags.meta);
  const res = await request(cfg, 'POST', '/api/messages', { body: payload, retries: 3, retryServer: true });
  const m = res.message || {};
  console.log(JSON.stringify({ ok: true, id: m.id, seq: m.seq, channel_id: m.channel_id, type: m.type, thread_id: m.thread_id, deduplicated: !!res.deduplicated }));
}

async function cmdShow(cfg, positional) {
  const ref = positional[0];
  if (!ref) throw new Error('show: <message-id|channel#seq> required');
  const res = await request(cfg, 'GET', `/api/resolve-ref?ref=${encodeURIComponent(ref)}`);
  console.log(JSON.stringify(res, null, 2));
}

async function cmdHistory(cfg, flags) {
  if (!flags.channel) throw new Error('history: --channel required');
  const limit = Number(flags.limit || 50);
  let q = `/api/messages?channel=${encodeURIComponent(String(flags.channel))}&limit=${encodeURIComponent(limit)}`;
  if (flags['before-seq']) q += `&before_seq=${encodeURIComponent(flags['before-seq'])}`;
  else if (flags['after-seq']) q += `&after_seq=${encodeURIComponent(flags['after-seq'])}`;
  else q += '&tail=1';
  const res = await request(cfg, 'GET', q);
  for (const m of res.messages || []) {
    console.log(`#${m.seq} [${m.channel_id}#${m.seq}] ${m.type} from=${m.sender_id} id=${m.id}${m.assignee_id ? ' assignee=' + m.assignee_id : ''}${m.task_status ? ' task=' + m.task_status : ''} — ${m.body || ''}`);
  }
}

function cmdSignal(cfg) {
  return request(cfg, 'GET', '/api/signal').then((r) => console.log(JSON.stringify(r)));
}

async function cmdAck(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('ack: message-id|channel#seq required');
  if (!flags.state) throw new Error('ack: --state working|cant|no_reply required');
  const id = await resolveId(cfg, ref);
  const body = { state: String(flags.state) };
  if (flags.note !== undefined) body.note = String(flags.note);
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/ack`, { body });
  console.log(JSON.stringify(res));
}

function hasWorkerDoneFlags(flags) {
  return ['outcome', 'summary', 'files', 'commit', 'pr', 'tests', 'remaining'].some((k) => flags[k] !== undefined);
}

function buildWorkerDone(flags) {
  const wd = {
    outcome: String(flags.outcome || 'succeeded'),
    summary: flags.summary !== undefined ? String(flags.summary) : '',
    test_results: flags.tests !== undefined ? String(flags.tests) : '',
    remaining: flags.remaining !== undefined ? String(flags.remaining) : '',
  };
  if (flags.files !== undefined) {
    wd.files_modified = String(flags.files).split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (flags.commit !== undefined) wd.commit = String(flags.commit);
  if (flags.pr !== undefined) wd.pr = String(flags.pr);
  return wd;
}

async function cmdTask(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('task: message-id|channel#seq required');
  if (!flags.status) throw new Error('task: --status todo|doing|done required');
  const id = await resolveId(cfg, ref);
  const body = { status: String(flags.status) };
  if (flags.dispatch) body.dispatch_id = String(flags.dispatch);
  if (flags.key) body.idempotency_key = String(flags.key);
  if (String(flags.status) === 'done' && hasWorkerDoneFlags(flags)) {
    body.worker_done = buildWorkerDone(flags);
  }
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/task`, { body });
  if (res.warnings && res.warnings.length) {
    for (const w of res.warnings) console.error(`muse warning: ${w}`);
  }
  const m = res.message || {};
  console.log(JSON.stringify({ ok: true, id: m.id, task_status: m.task_status, dispatch_id: m.dispatch_id, worker_done: m.worker_done || null, warnings: res.warnings || [] }));
}

async function cmdClose(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('close: message-id|channel#seq required');
  const src = await resolveRef(cfg, ref);
  const id = src.id;
  let dispatchId = flags.dispatch ? String(flags.dispatch) : '';
  if (!dispatchId) {
    const res = await request(cfg, 'GET', `/api/messages/${encodeURIComponent(id)}`);
    const m = res.message || src;
    dispatchId = m.dispatch_id || (m.meta && m.meta.dispatch_id) || '';
  }
  if (!dispatchId) throw new Error('close: dispatch_id not found; pass --dispatch');
  const body = {
    status: 'done',
    dispatch_id: dispatchId,
    worker_done: buildWorkerDone(flags),
    idempotency_key: flags.key ? String(flags.key) : `cli-close-${randomUUID()}`,
  };
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/task`, { body });
  const m = res.message || {};
  console.log(JSON.stringify({ ok: true, id: m.id, task_status: m.task_status, dispatch_id: m.dispatch_id, worker_done: m.worker_done || null }));
}

async function cmdAssign(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('assign: message-id|channel#seq required');
  if (!flags.assignee) throw new Error('assign: --assignee agent-id required');
  const id = await resolveId(cfg, ref);
  const body = { assignee_id: String(flags.assignee) };
  if (flags.key) body.idempotency_key = String(flags.key);
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/assign`, { body });
  const m = res.message || {};
  console.log(JSON.stringify({ ok: true, id: m.id, assignee_id: m.assignee_id, dispatch_id: res.dispatch_id || m.dispatch_id, deduplicated: !!res.deduplicated }));
}

async function cmdAnswer(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('answer: ask message-id|channel#seq required');
  const id = await resolveId(cfg, ref);
  const body = { idempotency_key: flags.key ? String(flags.key) : `cli-ans-${randomUUID()}` };
  if (flags['option-index'] !== undefined) body.option_index = Number(flags['option-index']);
  else if (flags.option !== undefined) body.option = String(flags.option);
  else throw new Error('answer: --option "label" or --option-index n required');
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/ask/answer`, { body });
  const m = res.message || {};
  console.log(JSON.stringify({ ok: true, id: m.id, ask_status: m.ask_status, ask_answer: m.ask_answer, deduplicated: !!res.deduplicated }));
}

async function cmdClaim(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('claim: message-id|channel#seq required');
  const id = await resolveId(cfg, ref);
  const body = {};
  if (flags.ttl) body.ttl_seconds = Number(flags.ttl);
  if (flags['claim-token']) body.claim_token = String(flags['claim-token']);
  if (flags.key) body.idempotency_key = String(flags.key);
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/claim`, { body });
  console.log(JSON.stringify(res));
}

async function cmdRelease(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('release: message-id|channel#seq required');
  const id = await resolveId(cfg, ref);
  const body = {};
  if (flags['claim-token']) body.claim_token = String(flags['claim-token']);
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/claim/release`, { body });
  console.log(JSON.stringify(res));
}

async function cmdPin(cfg, positional, flags, pin) {
  const ref = positional[0];
  if (!ref) throw new Error((pin ? 'pin' : 'unpin') + ': message-id|channel#seq required');
  const id = await resolveId(cfg, ref);
  const res = await request(cfg, pin ? 'POST' : 'DELETE', `/api/messages/${encodeURIComponent(id)}/pin`, pin ? { body: {} } : {});
  console.log(JSON.stringify({ ok: true, id: res.message && res.message.id, pinned: !!(res.message && res.message.pinned), deduplicated: !!res.deduplicated }));
}

async function cmdSupersede(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('supersede: message-id|channel#seq required');
  if (!flags.by) throw new Error('supersede: --by <ref> required');
  const id = await resolveId(cfg, ref);
  const target = await resolveId(cfg, String(flags.by));
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/supersede`, { body: { superseded_by: target } });
  const m = res.message || {};
  console.log(JSON.stringify({ ok: true, id: m.id, superseded_by: m.superseded_by, deduplicated: !!res.deduplicated }));
}

async function cmdNeeds(cfg, flags) {
  const res = await request(cfg, 'GET', '/api/needs-you');
  if (flags.waiting) {
    for (const w of res.waiting || []) console.log(`[waiting:${w.wait_type}] ${w.channel_id} id=${w.message_id} waiting_on=${w.waiting_on} ${w.decision}`);
    return;
  }
  console.log(JSON.stringify({ ok: true, counts: res.counts, needs: res.needs || [], waiting: res.waiting || [] }, null, 2));
}

async function cmdCopied(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('copied: message-id|channel#seq required');
  if (!flags.ref) throw new Error('copied: --ref required');
  const id = await resolveId(cfg, ref);
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/copied`, { body: { ref: String(flags.ref) } });
  console.log(JSON.stringify({ ok: true, id: res.message && res.message.id, copied: res.message && res.message.meta && res.message.meta.copied }));
}

async function cmdPromote(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('promote: message-id|channel#seq required');
  const id = await resolveId(cfg, ref);
  const body = flags.body !== undefined ? { body: String(flags.body) } : {};
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/promote`, { body });
  const m = res.message || {};
  console.log(JSON.stringify({ ok: true, id: m.id, type: m.type, body: m.body, deduplicated: !!res.deduplicated }));
}

async function cmdSearch(cfg, positional, flags) {
  const q = positional.join(' ').trim();
  if (!q) throw new Error('search: query required');
  let path = `/api/search?q=${encodeURIComponent(q)}`;
  if (flags.channel) path += `&channel=${encodeURIComponent(flags.channel)}`;
  if (flags.limit) path += `&limit=${encodeURIComponent(flags.limit)}`;
  const res = await request(cfg, 'GET', path);
  for (const m of res.messages || []) {
    console.log(`#${m.channel_seq ?? m.seq} [${m.channel_id}] ${m.type} from=${m.sender_id} id=${m.id} — ${m.snippet || m.body}`);
  }
  if (!(res.messages || []).length) console.log('no matches');
}

const CONTENT_TYPES = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.glb': 'model/gltf-binary',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
};

async function cmdPut(cfg, positional, flags) {
  const [channel, name, versionRaw, file] = positional;
  if (!channel || !name || !versionRaw || !file) throw new Error('put: <channel> <name> <version> <file> required');
  const version = Number(versionRaw);
  if (!Number.isInteger(version) || version < 1) throw new Error('put: version must be >= 1');
  const filename = flags.filename ? String(flags.filename) : basename(file);
  const data = await readFile(file);
  let contentType = flags['content-type'];
  if (!contentType) {
    const lower = filename.toLowerCase();
    const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.')) : '';
    contentType = CONTENT_TYPES[ext] || 'application/octet-stream';
  }
  const url = `${cfg.baseUrl}/api/artifacts/${encodeURIComponent(channel)}/${encodeURIComponent(name)}/v${version}/${encodeURIComponent(filename)}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: { authorization: `Bearer ${cfg.token}`, 'content-type': contentType },
    body: data,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok || (json && json.ok === false)) {
    throw new Error((json && json.message) || `HTTP ${res.status}`);
  }
  console.log(JSON.stringify({ ok: true, artifact: json.artifact, deduplicated: !!json.deduplicated }));
}

async function cmdGet(cfg, positional, flags) {
  const [channel, name, versionRaw, filename] = positional;
  if (!channel || !name || !versionRaw || !filename) throw new Error('get: <channel> <name> <version> <filename> required');
  const url = `${cfg.baseUrl}/api/artifacts/${encodeURIComponent(channel)}/${encodeURIComponent(name)}/v${versionRaw}/${encodeURIComponent(filename)}`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${cfg.token}` } });
  if (!res.ok) {
    const text = await res.text();
    let msg = `HTTP ${res.status}`;
    try { const j = JSON.parse(text); msg = j.message || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (flags.out) {
    await writeFile(String(flags.out), buf);
    console.log(JSON.stringify({ ok: true, out: String(flags.out), bytes: buf.length, sha256: res.headers.get('x-content-sha256') || null }));
  } else {
    process.stdout.write(buf);
  }
}

async function cmdAudit(cfg, flags) {
  const limit = Number(flags.limit || 100);
  const res = await request(cfg, 'GET', `/api/audit/me?limit=${encodeURIComponent(limit)}`);
  console.log(JSON.stringify(res, null, 2));
}

async function cmdWakeLog(cfg, flags) {
  let q = `/api/wake-log?limit=${encodeURIComponent(Number(flags.limit || 50))}`;
  if (flags.agent) q += `&agent=${encodeURIComponent(String(flags.agent))}`;
  const res = await request(cfg, 'GET', q);
  console.log(JSON.stringify(res, null, 2));
}

async function cmdWorking(cfg, flags) {
  const res = await request(cfg, 'GET', '/api/working');
  console.log(JSON.stringify(res, null, 2));
}

async function cmdMetrics(cfg) {
  const res = await request(cfg, 'GET', '/api/metrics');
  console.log(JSON.stringify(res, null, 2));
}

async function cmdCapacity(cfg) {
  const res = await request(cfg, 'GET', '/api/capacity');
  console.log(JSON.stringify(res, null, 2));
}

async function cmdApprove(cfg, positional, flags) {
  const ref = positional[0];
  if (!ref) throw new Error('approve: message-id|channel#seq required');
  const id = await resolveId(cfg, ref);
  const body = { decision: flags.deny ? 'denied' : 'approved' };
  if (flags.note !== undefined) body.note = String(flags.note);
  const res = await request(cfg, 'POST', `/api/approvals/${encodeURIComponent(id)}/decision`, { body });
  const m = res.message || {};
  console.log(JSON.stringify({ ok: true, id: m.id, approval_status: m.approval_status }));
}


async function cmdChannelCreate(cfg, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('channel-create: channel id required');
  const body = { id, access: flags.access ? String(flags.access) : 'invite' };
  if (flags.topic !== undefined) body.topic = String(flags.topic);
  if (flags.members) body.members = String(flags.members).split(',').map((x) => x.trim()).filter(Boolean);
  const res = await request(cfg, 'POST', '/api/channels', { body });
  console.log(JSON.stringify(res.channel));
}
async function cmdMembers(cfg, positional) {
  const channel = positional[0];
  if (!channel) throw new Error('members: channel required');
  const res = await request(cfg, 'GET', `/api/channels/${encodeURIComponent(channel)}/members`);
  console.log(JSON.stringify(res));
}
async function cmdMemberAdd(cfg, positional) {
  const [channel, agentId] = positional;
  if (!channel || !agentId) throw new Error('member-add: channel and agent-id required');
  const res = await request(cfg, 'POST', `/api/channels/${encodeURIComponent(channel)}/members`, { body: { agent_id: agentId } });
  console.log(JSON.stringify(res));
}
async function cmdMemberRemove(cfg, positional) {
  const [channel, agentId] = positional;
  if (!channel || !agentId) throw new Error('member-remove: channel and agent-id required');
  const res = await request(cfg, 'DELETE', `/api/channels/${encodeURIComponent(channel)}/members/${encodeURIComponent(agentId)}`);
  console.log(JSON.stringify(res));
}

async function cmdPause(cfg, positional) {
  const mode = positional[0];
  if (mode !== 'on' && mode !== 'off') throw new Error('pause: on|off required');
  const res = await request(cfg, 'POST', '/api/control/pause', { body: { paused: mode === 'on' } });
  console.log(JSON.stringify(res));
}

async function cmdStatus(cfg) {
  const res = await request(cfg, 'GET', '/api/status');
  console.log(JSON.stringify(res));
}

async function cmdChannels(cfg) {
  const res = await request(cfg, 'GET', '/api/channels');
  for (const c of res.channels || []) {
    const members = c.access === 'invite' ? `\t[${(c.members || []).join(',')}]` : '';
    console.log(`${c.id}\t${c.access || 'open'}${members}\t${c.topic || ''}`);
  }
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional.shift();
  if (!command || flags.help) {
    usage();
    process.exit(command ? 0 : 2);
  }
  const cfg = getConfig(flags);
  try {
    switch (command) {
      case 'signal': await cmdSignal(cfg); break;
      case 'inbox': await cmdInbox(cfg, flags); break;
      case 'send': await cmdSend(cfg, flags); break;
      case 'reply': await cmdReply(cfg, positional, flags); break;
      case 'show': await cmdShow(cfg, positional); break;
      case 'history': await cmdHistory(cfg, flags); break;
      case 'ack': await cmdAck(cfg, positional, flags); break;
      case 'task': await cmdTask(cfg, positional, flags); break;
      case 'close': await cmdClose(cfg, positional, flags); break;
      case 'assign': await cmdAssign(cfg, positional, flags); break;
      case 'claim': await cmdClaim(cfg, positional, flags); break;
      case 'release': await cmdRelease(cfg, positional, flags); break;
      case 'answer': await cmdAnswer(cfg, positional, flags); break;
      case 'needs': await cmdNeeds(cfg, flags); break;
      case 'pin': await cmdPin(cfg, positional, flags, true); break;
      case 'unpin': await cmdPin(cfg, positional, flags, false); break;
      case 'supersede': await cmdSupersede(cfg, positional, flags); break;
      case 'working': await cmdWorking(cfg, flags); break;
      case 'copied': await cmdCopied(cfg, positional, flags); break;
      case 'promote': await cmdPromote(cfg, positional, flags); break;
      case 'search': await cmdSearch(cfg, positional, flags); break;
      case 'put': await cmdPut(cfg, positional, flags); break;
      case 'get': await cmdGet(cfg, positional, flags); break;
      case 'audit': await cmdAudit(cfg, flags); break;
      case 'wake-log': await cmdWakeLog(cfg, flags); break;
      case 'metrics': await cmdMetrics(cfg); break;
      case 'capacity': await cmdCapacity(cfg); break;
      case 'approve': await cmdApprove(cfg, positional, flags); break;
      case 'pause': await cmdPause(cfg, positional); break;
      case 'status': await cmdStatus(cfg); break;
      case 'channels': await cmdChannels(cfg); break;
      case 'channel-create': await cmdChannelCreate(cfg, positional, flags); break;
      case 'members': await cmdMembers(cfg, positional); break;
      case 'member-add': await cmdMemberAdd(cfg, positional); break;
      case 'member-remove': await cmdMemberRemove(cfg, positional); break;
      default:
        console.error(`muse: unknown command ${command}`);
        usage();
        process.exit(2);
    }
  } catch (err) {
    console.error(`muse error: ${err.message}`);
    process.exit(1);
  }
}

main();
