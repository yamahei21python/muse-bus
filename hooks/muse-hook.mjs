#!/usr/bin/env node
// muse-bus hook: two-stage poll. Stage 1 GET /api/poll (~15s with jitter, one
// version row), stage 2 GET /api/signal only when the version changed or the
// signal's next_escalation_at deadline arrives. Heartbeats are throttled to
// once per --heartbeat-interval (default 60s). Falls back to legacy
// GET /api/signal polling when /api/poll is unavailable (old servers).
//
// Zero dependencies. Node >= 18 (global fetch).
//
// Usage:
//   node hooks/muse-hook.mjs --base-url https://muse-bus.example.workers.dev \
//     --token "$MUSE_BUS_TOKEN" --agent muse-mac --wake-cmd "$HOME/bin/wake-macmuse"
//
// Env fallbacks: MUSE_BUS_URL, MUSE_BUS_TOKEN, MUSE_AGENT, MUSE_WAKE_CMD, MUSE_INTERVAL, MUSE_JITTER,
//   MUSE_HEARTBEAT_INTERVAL (default 60), MUSE_USAGE_CMD (default: `subscription-status status`),
//   MUSE_USAGE_INTERVAL_MIN (default 30)
// Flags: --interval 15 --jitter 3 --heartbeat-interval 60 --once --dry-run --verbose
//   --usage-cmd "..." --usage-interval-min 30

import { spawn, spawnSync } from 'node:child_process';
import { evaluateAutoStartTriggers, decideAutoStart } from './autostart.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const baseUrl = String(args['base-url'] || process.env.MUSE_BUS_URL || '').replace(/\/+$/, '');
const token = String(args.token || process.env.MUSE_BUS_TOKEN || '');
const agent = String(args.agent || process.env.MUSE_AGENT || '');
const intervalSec = Math.max(1, Number(args.interval || process.env.MUSE_INTERVAL || 15));
const jitterSec = Math.max(0, Number(args.jitter ?? process.env.MUSE_JITTER ?? 3));
const wakeCmd = String(args['wake-cmd'] || process.env.MUSE_WAKE_CMD || '');
// Weekly usage source: reuse the same local `subscription-status status` path
// that scripts/report-usage.py already parses (no new external fetch).
const usageCmd = String(args['usage-cmd'] || process.env.MUSE_USAGE_CMD || 'subscription-status status');
const usageIntervalMin = Math.max(1, Number(args['usage-interval-min'] || process.env.MUSE_USAGE_INTERVAL_MIN || 30));
// Heartbeat writes are throttled (default 60s) while polling stays ~15s.
const heartbeatIntervalSec = Math.max(1, Number(args['heartbeat-interval'] || process.env.MUSE_HEARTBEAT_INTERVAL || 60));
// Phase C2 automatic start: disable with MUSE_AUTO_START=0/off or --no-auto-start.
const autoStartDisabled =
  args['no-auto-start'] === true ||
  /^(0|false|off|no|disabled)$/i.test(String(args['auto-start'] ?? process.env.MUSE_AUTO_START ?? '1'));
const autoStartIntervalMin = Math.max(1, Number(args['auto-start-interval-min'] || process.env.MUSE_AUTO_START_INTERVAL_MIN || 10));
const once = args.once === true || args.once === 'true';
const dryRun = args['dry-run'] === true || args['dry-run'] === 'true';
const verbose = args.verbose === true || args.verbose === 'true';

function log(msg) {
  const ts = new Date().toISOString();
  console.log(`[muse-hook ${ts}] ${msg}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function httpJson(method, path, body, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { authorization: `Bearer ${token}` };
    const init = { method, headers, signal: controller.signal };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(baseUrl + path, init);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok || (data && data.ok === false)) {
      const msg = (data && (data.message || (data.errors && data.errors.join(', ')))) || `HTTP ${res.status}`;
      const err = new Error(`${method} ${path}: ${msg}`);
      err.status = res.status;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// Parse the local `subscription-status status` text (same rules as
// scripts/report-usage.py). Returns null when usage is unavailable/unparseable.
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
function parseUsageStatus(text, now = new Date()) {
  if (!text) return null;
  const m = /Usage:\s*([0-9]+(?:\.[0-9]+)?)%/.exec(text);
  if (!m) return null;
  const usage = { weekly_used_pct: Number(m[1]), reported_at: now.toISOString() };
  const jstYear = new Date(now.getTime() + 9 * 3600 * 1000).getUTCFullYear();
  const rm = /Weekly limit resets\s+([A-Z][a-z]{2})\s+(\d{1,2})(?:,\s*(\d{4}))?\s+at\s+(\d{1,2}):(\d{2})\s*([AP]M)/.exec(text);
  if (rm && MONTHS[rm[1]] !== undefined) {
    const year = rm[3] ? Number(rm[3]) : jstYear;
    const month = MONTHS[rm[1]];
    const day = Number(rm[2]);
    const hour = (Number(rm[4]) % 12) + (rm[6] === 'PM' ? 12 : 0);
    const minute = Number(rm[5]);
    let resetMs = Date.UTC(year, month, day, hour - 9, minute, 0, 0);
    if (!rm[3] && resetMs < now.getTime() - 24 * 3600 * 1000) {
      resetMs = Date.UTC(year + 1, month, day, hour - 9, minute, 0, 0);
    }
    if (Number.isFinite(resetMs)) usage.reset_at = new Date(resetMs).toISOString();
  }
  const em = /追加のトークン[:：]\s*(.+)/.exec(text);
  if (em) {
    const rest = em[1].trim();
    const inner = /[（(](残り[^）)]+)[）)]/.exec(rest);
    usage.extra_text = inner ? '追加' + inner[1] : '追加トークン: ' + rest.slice(0, 60);
  }
  return usage;
}

let cachedUsage = null;
let lastUsageAttempt = 0;
let usageAttempted = false;

function currentUsage(nowMs) {
  if (!usageCmd) return null;
  if (usageAttempted && nowMs - lastUsageAttempt < usageIntervalMin * 60 * 1000) {
    return cachedUsage;
  }
  usageAttempted = true;
  lastUsageAttempt = nowMs;
  try {
    const res = spawnSync('/bin/sh', ['-c', usageCmd], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (!res || res.status !== 0) {
      if (verbose) log('usage: command unavailable; heartbeat without usage');
      cachedUsage = null;
      return null;
    }
    cachedUsage = parseUsageStatus(res.stdout || '', new Date(nowMs));
    if (!cachedUsage && verbose) log('usage: could not parse subscription-status output');
    return cachedUsage;
  } catch (err) {
    if (verbose) log(`usage: failed (${err.message}); heartbeat without usage`);
    cachedUsage = null;
    return null;
  }
}

let lastWokeKey = null;
let lastVersion = null;
let nextEscalationMs = 0;
let legacyMode = false;
let lastHeartbeatAt = 0;
let wakeInFlight = false;
let pendingWakeSignal = null;
let pendingDebounceTimer = null;
let latestSignal = null;
let stopping = false;

function clampDebounceMs(raw) {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return 75000;
  return Math.min(90000, Math.max(60000, Math.round(n)));
}

async function recordWake(signal, reason) {
  if (dryRun || !signal || !signal.wake) return;
  const wake = signal.wake;
  const reasons = Array.isArray(wake.reasons) ? wake.reasons : [];
  const first = reasons[0] || {};
  try {
    await httpJson('POST', '/api/wake', {
      reason: reason || (reasons.map((r) => r.reason).join(',') || first.reason || 'wake'),
      message_id: first.message_id || null,
      message_seq: typeof wake.max_seq === 'number' ? wake.max_seq : (typeof first.message_seq === 'number' ? first.message_seq : null),
      signal_key: String(signal.key || ''),
      reasons,
      details: {
        unread: signal.unread ?? 0,
        required_acks: signal.required_acks ?? 0,
        updates: signal.updates ?? 0,
        immediate: !!wake.immediate,
      },
    });
  } catch (err) {
    if (verbose) log(`wake log failed: ${err.message}`);
  }
}

function clearDebounce() {
  if (pendingDebounceTimer) {
    clearTimeout(pendingDebounceTimer);
    pendingDebounceTimer = null;
  }
}

function runWake(signal, wakeReason, extraEnv) {
  if (!wakeCmd) {
    log('signal changed but --wake-cmd is not configured; skipping wake');
    lastWokeKey = signal.key;
    return Promise.resolve();
  }
  if (wakeInFlight) {
    pendingWakeSignal = signal;
    return Promise.resolve();
  }
  wakeInFlight = true;
  lastWokeKey = signal.key;
  log(`wake: unread=${signal.unread} required_acks=${signal.required_acks} updates=${signal.updates ?? 0} highest=${signal.highest_priority} key=${String(signal.key || '').slice(0, 12)}`);
  const env = {
    ...process.env,
    MUSE_AGENT: agent,
    MUSE_BUS_URL: baseUrl,
    MUSE_BUS_TOKEN: token,
    MUSE_SIGNAL: JSON.stringify(signal),
    MUSE_SIGNAL_KEY: String(signal.key || ''),
    MUSE_WAKE_REASONS: JSON.stringify((signal.wake && signal.wake.reasons) || []),
    MUSE_UNREAD: String(signal.unread ?? 0),
    MUSE_REQUIRED_ACKS: String(signal.required_acks ?? 0),
    MUSE_UPDATES: String(signal.updates ?? 0),
    MUSE_HIGHEST_PRIORITY: String(signal.highest_priority ?? ''),
    ...(extraEnv || {}),
  };
  const logPromise = recordWake(signal, wakeReason);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (msg) => {
      if (settled) return;
      settled = true;
      wakeInFlight = false;
      if (msg) log(msg);
      const next = pendingWakeSignal;
      pendingWakeSignal = null;
      Promise.resolve(logPromise).finally(() => {
        if (next && !stopping && next.key !== lastWokeKey) {
          resolve(runWake(next));
        } else {
          resolve();
        }
      });
    };
    const child = spawn('/bin/sh', ['-c', wakeCmd], { env, stdio: 'inherit' });
    child.on('error', (err) => finish(`wake spawn error: ${err.message}`));
    child.on('exit', (code, sig) => finish(`wake finished code=${code}${sig ? ` sig=${sig}` : ''}`));
  });
}

function maybeWake(signal, opts = {}) {
  if (signal.paused) {
    clearDebounce();
    if (verbose) log('paused: skip wake');
    return Promise.resolve();
  }
  const isV2 = Number(signal.api_version || 0) >= 2 && signal.wake && typeof signal.wake === 'object';
  if (isV2) {
    const wake = signal.wake;
    latestSignal = signal;
    if (!wake.should_wake) {
      clearDebounce();
      if (lastWokeKey !== signal.key) lastWokeKey = signal.key;
      return Promise.resolve();
    }
    if (wake.immediate || opts.immediate) {
      clearDebounce();
      const reason = wake.immediate ? 'immediate' : (opts.immediate ? 'once' : 'wake');
      if (signal.key === lastWokeKey && !wakeInFlight) return Promise.resolve();
      return runWake(signal, reason);
    }
    if (signal.key === lastWokeKey && !pendingDebounceTimer) return Promise.resolve();
    if (pendingDebounceTimer) return Promise.resolve(); // coalesce burst; keep first timer
    const ms = clampDebounceMs(wake.debounce_ms);
    if (verbose) log(`debounce wake ${ms}ms reasons=${(wake.reasons || []).length}`);
    pendingDebounceTimer = setTimeout(async () => {
      pendingDebounceTimer = null;
      const s = latestSignal;
      if (!s || stopping) return;
      try {
        const fresh = await httpJson('GET', '/api/signal');
        if (fresh.wake && fresh.wake.should_wake) {
          if (fresh.wake.immediate) runWake(fresh, 'debounced->immediate');
          else runWake(fresh, 'debounced');
        } else {
          lastWokeKey = fresh.key;
        }
      } catch (err) {
        runWake(s, 'debounced-fallback');
      }
    }, ms);
    return Promise.resolve();
  }
  // Legacy contract (no api_version): original wake on any key change.
  const interesting = Number(signal.unread || 0) > 0 || Number(signal.required_acks || 0) > 0 || Number(signal.updates || 0) > 0;
  if (!interesting) {
    if (lastWokeKey !== signal.key) lastWokeKey = signal.key;
    return Promise.resolve();
  }
  if (signal.key === lastWokeKey) return Promise.resolve();
  return runWake(signal, 'legacy');
}


let lastAutoAttempt = 0;

async function maybeAutoStart(signal, usage, nowMs) {
  if (dryRun || autoStartDisabled || stopping) return null;
  const base = {
    nowMs,
    paused: !!signal.paused,
    pendingTasks: Number(signal.pending_tasks || 0),
    requiredAcks: Number(signal.required_acks || 0),
    usage,
  };
  const pre = evaluateAutoStartTriggers(base);
  if (!pre.ok) {
    if (verbose && pre.reason !== 'usage_unavailable') log(`auto-start: trigger off (${pre.reason})`);
    return null;
  }
  if (lastAutoAttempt && nowMs - lastAutoAttempt < autoStartIntervalMin * 60 * 1000) return null;
  lastAutoAttempt = nowMs;
  try {
    // On-demand, bounded candidate fetch (not on every poll).
    const data = await httpJson('GET', '/api/ideas?limit=200');
    const decision = decideAutoStart({ ...base, agentId: agent, ideas: data.ideas || [] });
    if (!decision.ok) {
      if (verbose) log(`auto-start: skip (${decision.reason})`);
      return null;
    }
    const res = await httpJson('POST', `/api/ideas/${encodeURIComponent(decision.idea.id)}/auto-claim`, {});
    const idea = res.idea || {};
    log(`auto-start: claimed ${idea.id || decision.idea.id} remaining=${pre.remaining_pct}% cap=${pre.budget.cap_pct}% reset=${pre.reset_at}`);
    if (!res.deduplicated) {
      await runWake(signal, 'auto-start', {
        MUSE_AUTO_IDEA_ID: String(idea.id || decision.idea.id),
        MUSE_AUTO_IDEA_TITLE: String(idea.title || decision.idea.title || ''),
        MUSE_AUTO_IDEA_JSON: JSON.stringify(idea),
        MUSE_AUTO_IDEA_RESET_AT: String(pre.reset_at),
      });
    }
    return { ok: true, idea };
  } catch (err) {
    if (verbose) log(`auto-start failed: ${err.message}`);
    return null;
  }
}

function nextSleepMs() {
  const base = intervalSec * 1000;
  const jitter = Math.floor(Math.random() * (jitterSec * 1000 + 1));
  return base + jitter;
}

function parseFutureMs(raw) {
  if (typeof raw !== 'string' || !raw) return 0;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : 0;
}

function dueForHeartbeat(now) {
  if (once) return true;
  return !lastHeartbeatAt || now - lastHeartbeatAt >= heartbeatIntervalSec * 1000;
}

async function sendHeartbeat(now, sleepMs, usage) {
  const hbMs = heartbeatIntervalSec * 1000;
  // Allow the next heartbeat cadence plus one poll interval before silent-death
  // grace starts, so throttled heartbeats never look like a dead agent.
  const nextPlannedAt = new Date(now + hbMs + sleepMs).toISOString();
  try {
    const hbBody = {
      last_success_at: new Date(now).toISOString(),
      next_planned_at: nextPlannedAt,
      interval_ms: Math.round(hbMs),
    };
    if (usage) hbBody.usage = usage;
    await httpJson('POST', '/api/heartbeat', hbBody);
    lastHeartbeatAt = now;
  } catch (err) {
    log(`heartbeat failed: ${err.message}`);
  }
}

async function pollOnce() {
  const startedAt = Date.now();
  let poll = null;
  if (!legacyMode) {
    try {
      poll = await httpJson('GET', '/api/poll');
    } catch (err) {
      if (err.status === 404) {
        legacyMode = true;
        if (verbose) log('poll endpoint unavailable; falling back to legacy /api/signal polling');
      } else {
        log(`poll failed: ${err.message}`);
        return { ok: false };
      }
    }
  }

  let signal = null;
  if (!legacyMode) {
    const version = Number(poll && poll.version !== undefined ? poll.version : 0);
    const escalationDue = nextEscalationMs > 0 && startedAt >= nextEscalationMs;
    const versionChanged = lastVersion === null || version !== lastVersion;
    if (versionChanged || escalationDue) {
      try {
        signal = await httpJson('GET', '/api/signal');
        lastVersion = version;
        const nextEsc = parseFutureMs(signal && signal.next_escalation_at);
        nextEscalationMs = nextEsc > Date.now() ? nextEsc : 0;
      } catch (err) {
        log(`signal failed: ${err.message}`);
        return { ok: false };
      }
    }
  } else {
    try {
      signal = await httpJson('GET', '/api/signal');
    } catch (err) {
      log(`poll failed: ${err.message}`);
      return { ok: false };
    }
  }

  const now = Date.now();
  const sleepMs = nextSleepMs();
  const usage = dryRun ? null : currentUsage(now);
  if (!dryRun && dueForHeartbeat(now)) await sendHeartbeat(now, sleepMs, usage);

  if (signal) {
    latestSignal = signal;
    if (verbose || once || dryRun) {
      log(`signal unread=${signal.unread ?? 0} required_acks=${signal.required_acks ?? 0} updates=${signal.updates ?? 0} highest=${signal.highest_priority ?? 'null'} paused=${!!signal.paused} key=${String(signal.key || '').slice(0, 12)}`);
    }
  } else if (verbose) {
    log(`poll version=${lastVersion} next_escalation=${nextEscalationMs ? new Date(nextEscalationMs).toISOString() : '-'}`);
  }

  if (dryRun) {
    if (!signal) {
      try { signal = await httpJson('GET', '/api/signal'); } catch { signal = latestSignal; }
    }
    console.log(JSON.stringify(signal, null, 2));
    return { ok: true, sleepMs, signal };
  }

  if (signal) {
    const autoPromise = maybeAutoStart(signal, usage, now);
    const wakePromise = maybeWake(signal, { immediate: once });
    if (once) await Promise.all([wakePromise, autoPromise]);
    else autoPromise.catch(() => {});
    return { ok: true, sleepMs, signal };
  }

  // No signal fetch this loop: keep the 10-minute auto-start cadence alive
  // using the last signal snapshot (version changes refetch it anyway).
  if (!once && latestSignal) maybeAutoStart(latestSignal, usage, now).catch(() => {});
  return { ok: true, sleepMs, signal: null };
}

async function main() {
  if (!baseUrl || !token) {
    console.error('muse-hook: --base-url and --token are required (or MUSE_BUS_URL / MUSE_BUS_TOKEN)');
    process.exit(2);
  }
  if (!agent) {
    console.error('muse-hook: --agent is required (or MUSE_AGENT)');
    process.exit(2);
  }
  if (!dryRun && !wakeCmd) log('warning: --wake-cmd not set; signal will be polled but no agent is woken');

  process.on('SIGINT', () => { stopping = true; clearDebounce(); log('SIGINT: exit'); process.exit(0); });
  process.on('SIGTERM', () => { stopping = true; clearDebounce(); log('SIGTERM: exit'); process.exit(0); });

  log(`start base=${baseUrl} agent=${agent} interval=${intervalSec}s jitter=${jitterSec}s heartbeat=${heartbeatIntervalSec}s wake=${wakeCmd ? 'yes' : 'no'}${once ? ' once' : ''}${dryRun ? ' dry-run' : ''}`);

  if (once) {
    const r = await pollOnce();
    process.exit(r.ok ? 0 : 1);
  }

  while (!stopping) {
    const r = await pollOnce();
    let wait = r.ok ? r.sleepMs : Math.min(60000, Math.max(2000, intervalSec * 1000 * 2));
    if (r.ok && nextEscalationMs > 0) {
      const until = nextEscalationMs - Date.now();
      if (until <= 0) wait = 250;
      else if (until < wait) wait = Math.max(250, until + 50);
    }
    await sleep(wait);
  }
}

main();
