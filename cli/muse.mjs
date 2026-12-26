#!/usr/bin/env node
// muse-bus CLI (zero dependencies, Node >= 18).
//
// Env: MUSE_BUS_URL, MUSE_BUS_TOKEN (agent token or owner token), optionally MUSE_AGENT
// Usage: node cli/muse.mjs <command> [options]
//
// Commands:
//   signal                                   GET /api/signal (JSON)
//   inbox [--channel c] [--limit n] [--no-advance]
//                                            unread messages + ack/task/promote updates, advance cursors
//   send --channel c --type t --body "..." [--priority 0|1|2] [--thread id] [--assignee id]
//        [--task-status todo|doing|done] [--pointer p] [--artifact name:version:filename]
//        [--meta key=value ...] [--key idempotency-key]
//   ack <message-id> --state working|cant|no_reply [--note "..."]
//   task <message-id> --status todo|doing|done
//   copied <message-id> --ref "muse-brain@<commit>:<path>#L12"
//   promote <message-id> [--body "one line"]
//   search <query> [--channel c] [--limit n]
//   put <channel> <name> <version> <file> [--filename x] [--content-type t]
//   approve <message-id> [--deny] [--note "..."]     (owner token)
//   pause on|off                                     (owner token)
//   status                                           (owner token, JSON)
//   channels
//   channel-create <id> [--access invite|open] [--members a,b] [--topic "..."]
//   members <channel>                        list invite members
//   member-add <channel> <agent-id>          owner or channel creator
//   member-remove <channel> <agent-id>       owner or channel creator
//   assign <message-id> --assignee <agent-id>  owner or task sender

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';

const BOOLEAN_FLAGS = new Set(['no-advance', 'deny', 'help']);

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
  inbox [--channel c] [--limit n] [--no-advance]
  send --channel c --type discuss|notify|task|artifact|approval_request|decision --body "..." [options]
       [--priority 0|1|2] [--thread id] [--assignee id] [--task-status todo|doing|done]
       [--pointer p] [--artifact name:version:filename] [--meta k=v ...] [--key idem-key]
  ack <message-id> --state working|cant|no_reply [--note "reason"]
  task <message-id> --status todo|doing|done
  copied <message-id> --ref "muse-brain@<commit>:<path>#L12"
  promote <message-id> [--body "one line"]
  search <query> [--channel c] [--limit n]
  put <channel> <name> <version> <file> [--filename x] [--content-type t]
  approve <message-id> [--deny] [--note "..."]   (owner token)
  pause on|off                                   (owner token)
  status                                         (owner token)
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

function cmdSignal(cfg) {
  return request(cfg, 'GET', '/api/signal').then((r) => console.log(JSON.stringify(r)));
}

async function cmdInbox(cfg, flags) {
  const limit = Number(flags.limit || 50);
  let q = `/api/messages?unread=1&limit=${encodeURIComponent(limit)}`;
  if (flags.channel) q += `&channel=${encodeURIComponent(flags.channel)}`;
  const res = await request(cfg, 'GET', q);
  const msgs = res.messages || [];
  const evRes = await request(cfg, 'GET', '/api/events?limit=50');
  const events = (evRes.events || []).filter((e) => !flags.channel || (e.message && e.message.channel_id === flags.channel));
  if (!msgs.length && !events.length) {
    console.log('no unread messages or updates');
    return;
  }
  const ackLine = (acks) => acks.map((a) => `${a.agent_id}=${a.state}${a.note ? `(${a.note})` : ''}`).join(', ');
  for (const m of msgs) {
    const head = [`#${m.channel_seq ?? m.seq}`, `[${m.channel_id}]`, m.type, `p${m.priority}`, `from=${m.sender_id}`, `id=${m.id}`];
    if (m.assignee_id) head.push(`assignee=${m.assignee_id}`);
    if (m.thread_id) head.push(`thread=${m.thread_id}`);
    if (m.pointer) head.push(`pointer=${m.pointer}`);
    if (m.task_status) head.push(`task=${m.task_status}`);
    if (m.approval_status) head.push(`approval=${m.approval_status}`);
    if (m.type === 'artifact' && m.meta && m.meta.name) head.push(`artifact=${m.meta.name}:v${m.meta.version}:${m.meta.filename}`);
    if (m.meta && m.meta.copied) head.push(`copied=${m.meta.copied.ref}`);
    console.log(head.join(' '));
    if (m.body) console.log('  ' + String(m.body).replace(/\n/g, '\n  '));
    if (m.acks && m.acks.length) console.log('  acks: ' + ackLine(m.acks));
  }
  for (const e of events) {
    const m = e.message;
    let line = `UPDATE reason=${e.reason} message_id=${e.message_id}`;
    if (m) {
      line += ` [#${m.channel_seq ?? m.seq} ${m.channel_id}] ${m.type} from=${m.sender_id}`;
      if (m.task_status) line += ` task=${m.task_status}`;
      if (m.approval_status) line += ` approval=${m.approval_status}`;
    }
    console.log(line);
    if (m && m.body) console.log('  ' + String(m.body).replace(/\n/g, '\n  '));
    if (m && m.acks && m.acks.length) console.log('  acks: ' + ackLine(m.acks));
  }
  if (!flags['no-advance']) {
    const maxByChannel = {};
    for (const m of msgs) maxByChannel[m.channel_id] = Math.max(maxByChannel[m.channel_id] || 0, m.seq);
    for (const ch of Object.keys(maxByChannel)) {
      await request(cfg, 'POST', '/api/cursors', { body: { channel_id: ch, last_seq: maxByChannel[ch] } });
    }
    if (Object.keys(maxByChannel).length) console.log('advanced cursors: ' + JSON.stringify(maxByChannel));
    if (events.length) {
      const maxEventSeq = events.reduce((mx, e) => Math.max(mx, e.seq), 0);
      await request(cfg, 'POST', '/api/events/seen', { body: { last_seq: maxEventSeq } });
      console.log('advanced event cursor: ' + maxEventSeq);
    }
  }
}

async function cmdSend(cfg, flags) {
  if (!flags.channel) throw new Error('--channel is required');
  if (!flags.type) throw new Error('--type is required');
  const payload = {
    channel_id: flags.channel,
    type: flags.type,
    body: flags.body !== undefined ? String(flags.body) : '',
    idempotency_key: flags.key ? String(flags.key) : `cli-${randomUUID()}`,
  };
  if (flags.priority !== undefined) payload.priority = Number(flags.priority);
  if (flags.thread) payload.thread_id = String(flags.thread);
  if (flags.assignee) payload.assignee_id = String(flags.assignee);
  if (flags['task-status']) payload.task_status = String(flags['task-status']);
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

async function cmdAck(cfg, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('ack: message-id required');
  if (!flags.state) throw new Error('ack: --state working|cant|no_reply required');
  const body = { state: String(flags.state) };
  if (flags.note !== undefined) body.note = String(flags.note);
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/ack`, { body });
  console.log(JSON.stringify(res));
}

async function cmdTask(cfg, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('task: message-id required');
  if (!flags.status) throw new Error('task: --status todo|doing|done required');
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/task`, { body: { status: String(flags.status) } });
  const m = res.message || {};
  console.log(JSON.stringify({ ok: true, id: m.id, task_status: m.task_status }));
}

async function cmdCopied(cfg, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('copied: message-id required');
  if (!flags.ref) throw new Error('copied: --ref required');
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/copied`, { body: { ref: String(flags.ref) } });
  console.log(JSON.stringify({ ok: true, id: res.message && res.message.id, copied: res.message && res.message.meta && res.message.meta.copied }));
}

async function cmdPromote(cfg, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('promote: message-id required');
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

async function cmdApprove(cfg, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('approve: message-id required');
  const body = { decision: flags.deny ? 'denied' : 'approved' };
  if (flags.note !== undefined) body.note = String(flags.note);
  const res = await request(cfg, 'POST', `/api/approvals/${encodeURIComponent(id)}/decision`, { body });
  const m = res.message || {};
  console.log(JSON.stringify({ ok: true, id: m.id, approval_status: m.approval_status }));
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
  const res = await request(cfg, 'POST', `/api/channels/${encodeURIComponent(channel)}/members`, {
    body: { agent_id: agentId },
  });
  console.log(JSON.stringify(res));
}

async function cmdMemberRemove(cfg, positional) {
  const [channel, agentId] = positional;
  if (!channel || !agentId) throw new Error('member-remove: channel and agent-id required');
  const res = await request(
    cfg,
    'DELETE',
    `/api/channels/${encodeURIComponent(channel)}/members/${encodeURIComponent(agentId)}`,
  );
  console.log(JSON.stringify(res));
}

async function cmdAssign(cfg, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('assign: message-id required');
  if (!flags.assignee) throw new Error('assign: --assignee <agent-id> required');
  const res = await request(cfg, 'POST', `/api/messages/${encodeURIComponent(id)}/assign`, {
    body: { assignee_id: String(flags.assignee) },
  });
  const m = res.message || {};
  console.log(JSON.stringify({ ok: true, id: m.id, assignee_id: m.assignee_id }));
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
      case 'ack': await cmdAck(cfg, positional, flags); break;
      case 'task': await cmdTask(cfg, positional, flags); break;
      case 'copied': await cmdCopied(cfg, positional, flags); break;
      case 'promote': await cmdPromote(cfg, positional, flags); break;
      case 'search': await cmdSearch(cfg, positional, flags); break;
      case 'put': await cmdPut(cfg, positional, flags); break;
      case 'approve': await cmdApprove(cfg, positional, flags); break;
      case 'pause': await cmdPause(cfg, positional); break;
      case 'status': await cmdStatus(cfg); break;
      case 'channels': await cmdChannels(cfg); break;
      case 'channel-create': await cmdChannelCreate(cfg, positional, flags); break;
      case 'members': await cmdMembers(cfg, positional); break;
      case 'member-add': await cmdMemberAdd(cfg, positional); break;
      case 'member-remove': await cmdMemberRemove(cfg, positional); break;
      case 'assign': await cmdAssign(cfg, positional, flags); break;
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
