#!/usr/bin/env node
// Pre-migration / pre-deploy preflight. Read-only.
// Usage: node scripts/preflight.mjs [--local|--remote] [--strict]
// Default: --local. Does NOT apply migrations or change data.
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const remote = args.includes('--remote');
const strict = args.includes('--strict');
const localFlag = remote ? '--remote' : '--local';

function runSql(sql) {
  const res = spawnSync('npx', ['wrangler', 'd1', 'execute', 'muse-bus', localFlag, '--json', '--command', sql], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error((res.stderr || res.stdout || 'wrangler d1 execute failed').trim().split('\n').slice(-3).join(' '));
  }
  const text = res.stdout || '';
  const start = text.indexOf('[');
  if (start < 0) throw new Error('unexpected wrangler output');
  const parsed = JSON.parse(text.slice(start));
  return (parsed[0] && parsed[0].results) || [];
}
const one = (sql) => runSql(sql)[0] || {};
const num = (v) => Number(v || 0);

const tables = new Set(runSql("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name));
const msgCols = new Set(runSql('PRAGMA table_info(messages)').map((r) => r.name));
const hasDispatch = tables.has('task_dispatches');
const hasClaims = tables.has('message_claims');

const pendingMigrations = [];
if (!msgCols.has('ask_status') || !hasDispatch || !msgCols.has('reply_policy') || !hasClaims) pendingMigrations.push('0008_runtime_p0.sql');
if (!tables.has('ideas')) pendingMigrations.push('0009_ideas.sql');
const ideaCols = tables.has('ideas') ? new Set(runSql('PRAGMA table_info(ideas)').map((r) => r.name)) : new Set();
if (tables.has('ideas') && !ideaCols.has('claimed_via')) pendingMigrations.push('0010_idea_autostart.sql');
if (tables.has('ideas') && !ideaCols.has('auto_ok_judge_at')) pendingMigrations.push('0014_idea_auto_ok_judge.sql');
const routingCols = tables.has('routing_decisions') ? new Set(runSql('PRAGMA table_info(routing_decisions)').map((r) => r.name)) : new Set();
const routingLiveMissing = tables.has('routing_decisions') && (!routingCols.has('mode') || !msgCols.has('routing_mode'));
if (routingLiveMissing) pendingMigrations.push('0011_routing_live.sql');
const gateMissing = !msgCols.has('gate_status');
if (gateMissing) pendingMigrations.push('0012_task_gate.sql');
const taskDagMissing = !msgCols.has('blocked_by') || !msgCols.has('blocked');
if (taskDagMissing) pendingMigrations.push('0015_task_dag.sql');
const busVersionMissing = !tables.has('bus_version');
if (busVersionMissing) pendingMigrations.push('0013_d1_read_reduction.sql');

const totals = one(`SELECT COUNT(*) AS messages,
  SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS deleted_messages,
  SUM(CASE WHEN type = 'task' THEN 1 ELSE 0 END) AS tasks,
  SUM(CASE WHEN type = 'task' AND COALESCE(task_status, 'todo') = 'doing' AND deleted_at IS NULL THEN 1 ELSE 0 END) AS doing_tasks,
  SUM(CASE WHEN type = 'approval_request' AND approval_status = 'pending' AND deleted_at IS NULL THEN 1 ELSE 0 END) AS pending_approvals
  FROM messages`);
const agents = one(`SELECT COUNT(*) AS total, SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END) AS revoked FROM agents`);
const channels = one(`SELECT COUNT(*) AS total FROM channels`);
const ideasCount = tables.has('ideas') ? num(one('SELECT COUNT(*) AS n FROM ideas').n) : null;
const pendingApprMismatch = one(`SELECT COUNT(*) AS n FROM messages
  WHERE type = 'approval_request' AND approval_status = 'pending'
    AND (approval_decided_at IS NOT NULL OR approval_decided_by IS NOT NULL)`);

const result = {
  mode: remote ? 'remote' : 'local',
  checked_at: new Date().toISOString(),
  schema: {
    tables_present: ['task_dispatches', 'message_claims', 'channel_members', 'wake_log', 'push_subscriptions', 'message_resolutions', 'agent_resolutions'].filter((t) => tables.has(t)),
    pending_migrations: pendingMigrations,
  },
  ideas_pending_migration: !tables.has('ideas'),
  routing_pending_migration: routingLiveMissing,
  gate_pending_migration: gateMissing,
  baseline: {
    messages: num(totals.messages),
    deleted_messages: num(totals.deleted_messages),
    tasks: num(totals.tasks),
    doing_tasks: num(totals.doing_tasks),
    pending_approvals: num(totals.pending_approvals),
    agents: num(agents.total),
    revoked_agents: num(agents.revoked),
    channels: num(channels.total),
    ideas: ideasCount,
  },
  anomalies: [],
};

if (num(pendingApprMismatch.n) > 0) {
  result.anomalies.push(`pending_approval_with_decision_fields: ${num(pendingApprMismatch.n)}`);
}

if (hasDispatch) {
  const disp = one(`SELECT
    SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_dispatches,
    SUM(CASE WHEN status = 'settled' THEN 1 ELSE 0 END) AS settled_dispatches,
    SUM(CASE WHEN status = 'stale' THEN 1 ELSE 0 END) AS stale_dispatches,
    SUM(CASE WHEN status = 'ended' THEN 1 ELSE 0 END) AS ended_dispatches,
    SUM(CASE WHEN status = 'destroyed' THEN 1 ELSE 0 END) AS destroyed_dispatches
    FROM task_dispatches`);
  const doingNoActive = one(`SELECT COUNT(*) AS n FROM messages m
    WHERE m.type = 'task' AND m.deleted_at IS NULL AND COALESCE(m.task_status, 'todo') != 'done'
      AND NOT EXISTS (SELECT 1 FROM task_dispatches d WHERE d.message_id = m.id AND d.status = 'active')`);
  const doneActive = one(`SELECT COUNT(*) AS n FROM messages m
    WHERE m.type = 'task' AND m.task_status = 'done'
      AND EXISTS (SELECT 1 FROM task_dispatches d WHERE d.message_id = m.id AND d.status = 'active')`);
  const doneNoDispatch = one(`SELECT COUNT(*) AS n FROM messages m
    WHERE m.type = 'task' AND m.task_status = 'done' AND m.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM task_dispatches d WHERE d.message_id = m.id)`);
  const staleCutoff = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const staleActive = one(`SELECT COUNT(*) AS n FROM task_dispatches d
    JOIN messages m ON m.id = d.message_id
    WHERE d.status = 'active' AND COALESCE(m.task_status, 'todo') = 'doing' AND d.updated_at < '${staleCutoff.replace(/'/g, '')}'`);
  result.dispatches = {
    active: num(disp.active_dispatches),
    settled: num(disp.settled_dispatches),
    stale: num(disp.stale_dispatches),
    ended: num(disp.ended_dispatches),
    destroyed: num(disp.destroyed_dispatches),
    doing_without_active_dispatch: num(doingNoActive.n),
    done_with_active_dispatch: num(doneActive.n),
    done_without_dispatch_row: num(doneNoDispatch.n),
    active_stale_over_30m: num(staleActive.n),
  };
  if (num(doingNoActive.n) > 0) result.anomalies.push(`doing_task_without_active_dispatch: ${num(doingNoActive.n)}`);
  if (num(doneActive.n) > 0) result.anomalies.push(`done_task_with_active_dispatch: ${num(doneActive.n)}`);
  if (num(doneNoDispatch.n) > 0) result.anomalies.push(`done_task_missing_dispatch_row: ${num(doneNoDispatch.n)}`);
} else {
  result.dispatches = { note: 'task_dispatches table missing (0008 not applied yet)' };
}

if (msgCols.has('ask_status')) {
  const asks = one(`SELECT
    SUM(CASE WHEN ask_status = 'pending' THEN 1 ELSE 0 END) AS pending,
    SUM(CASE WHEN ask_status = 'answered' THEN 1 ELSE 0 END) AS answered,
    SUM(CASE WHEN ask_status = 'answered' AND (ask_answer IS NULL OR ask_answer = '') THEN 1 ELSE 0 END) AS answered_missing_value
    FROM messages WHERE ask_status IS NOT NULL AND deleted_at IS NULL`);
  result.asks = {
    pending: num(asks.pending),
    answered: num(asks.answered),
    answered_missing_value: num(asks.answered_missing_value),
  };
  if (num(asks.answered_missing_value) > 0) {
    result.anomalies.push(`answered_ask_missing_value: ${num(asks.answered_missing_value)}`);
  }
}

if (hasClaims) {
  const nowIso = new Date().toISOString();
  const claim = one(`SELECT SUM(CASE WHEN expires_at > '${nowIso}' THEN 1 ELSE 0 END) AS active,
    SUM(CASE WHEN expires_at <= '${nowIso}' THEN 1 ELSE 0 END) AS expired FROM message_claims`);
  result.claims = { active: num(claim.active), expired: num(claim.expired) };
}

result.ok = result.anomalies.length === 0 && pendingMigrations.length === 0;
console.log(JSON.stringify(result, null, 2));
if (strict && !result.ok) process.exit(1);
