# muse-bus migrations

D1 (SQLite) migrations are additive and applied in filename order. Never edit an applied file.

## Apply order

1. Fresh DB: apply `../schema.sql` first (`npm run db:init:local` / `npm run db:init`). It already contains all P0 + runtime schemas.
2. Existing DB: take a backup, run preflight (read-only), then apply migrations in order:

```sh
# 0. backup (remote)
npx wrangler d1 export muse-bus --remote --output="./muse-bus-backup-$(date +%Y%m%d%H%M%S).sql"

# 1. preflight (read-only; shows doing tasks / pending approvals / anomalies / pending migrations)
node scripts/preflight.mjs --remote

# 2. apply in order (local first, then remote)
npx wrangler d1 execute muse-bus --local  --file=./migrations/0008_runtime_p0.sql
# Existing DB that already applied 0001..0008 (production): apply 0009 only
npx wrangler d1 execute muse-bus --local --file=./migrations/0009_ideas.sql
# Existing DB already on 0009 (before Phase C2): apply 0010
npx wrangler d1 execute muse-bus --local --file=./migrations/0010_idea_autostart.sql
# Existing DB already on 0010: apply 0011
npx wrangler d1 execute muse-bus --local --file=./migrations/0011_routing_live.sql
# Existing DB already on 0011: apply 0012
npx wrangler d1 execute muse-bus --local --file=./migrations/0012_task_gate.sql
npm run db:migrate:gate   # remote 0012
# Existing DB already on 0012: apply 0013
npx wrangler d1 execute muse-bus --local --file=./migrations/0013_d1_read_reduction.sql
npx wrangler d1 execute muse-bus --remote --file=./migrations/0013_d1_read_reduction.sql
# Existing DB already on 0013: apply 0014
npx wrangler d1 execute muse-bus --local --file=./migrations/0014_idea_auto_ok_judge.sql
npx wrangler d1 execute muse-bus --remote --file=./migrations/0014_idea_auto_ok_judge.sql
# Existing DB already on 0014: apply 0015
npx wrangler d1 execute muse-bus --local --file=./migrations/0015_task_dag.sql
npx wrangler d1 execute muse-bus --remote --file=./migrations/0015_task_dag.sql

# 3. verify schema + counts
node scripts/preflight.mjs --remote
npm run typecheck && npm test
# after deploy (see docs/production-runbook.md)
node scripts/smoke.mjs "$BASE" "$OWNER_TOKEN"
node scripts/smoke-p0.mjs "$BASE" "$OWNER_TOKEN"
node scripts/smoke-runtime.mjs "$BASE" "$OWNER_TOKEN"
```

| order | file | changes |
|---|---|---|
| 0008 | `0008_runtime_p0.sql` | `ask_*` / `reply_policy` / `superseded_by` / `pinned_*` on messages, `acks.dispatch_id`, `agent_events.importance`, `task_dispatches`, `message_resolutions`, `message_claims`, `wake_log`, `push_subscriptions`, `owner_notification_state`, `agent_resolutions`, existing task dispatch backfill. Additive only (does not recreate membership) |
| 0009 | `0009_ideas.sql` | `ideas` table for Phase C1 idea board (additive only; no existing table changed) |
| 0010 | `0010_idea_autostart.sql` | `ideas.claimed_via` ('manual'|'auto') for Phase C2 auto-start (additive only) |
| 0011 | `0011_routing_live.sql` | `messages.routing_mode/target/escalate_at` + `routing_decisions` live columns (`source/mode/fallback_reason/adjusted_*/routed_to/escalation_due_at/latency_ms`) for Phase D live routing (additive only) |
| 0012 | `0012_task_gate.sql` | `messages.gate_status/gate_reason/gate_decision_id/gate_updated_at` + partial index for Phase E task gate (additive only) |
| 0013 | `0013_d1_read_reduction.sql` | D1 read-reduction partial indexes (`acks(state,updated_at)`, pending approval/ask, owner discuss, open tasks, doing tasks, waiting meta, sender seq) + `bus_version` row table (additive only; no existing columns changed) |
| 0014 | `0014_idea_auto_ok_judge.sql` | `ideas.auto_ok_judge_choice/confidence/reason/at/model/applied` for Gemini Decision auto_ok judgment logs (additive only) |
| 0015 | `0015_task_dag.sql` | `messages.blocked_by` (JSON dependency task IDs) + `messages.blocked` flag + partial index for task DAG waiting/dispatch gating (additive only) |

## Rollback

Primary rollback = restore the pre-migration backup (tested procedure; no down migration is run against production):

```sh
# 1. pause agents
curl -sS -X POST "$BASE/api/control/pause" -H "Authorization: Bearer $OWNER_TOKEN" -H 'content-type: application/json' -d '{"paused":true}'

# 2. restore backup over the remote D1
npx wrangler d1 execute muse-bus --remote --file="./muse-bus-backup-<timestamp>.sql"

# 3. redeploy the previous Worker version, then resume agents
```

Because both migrations are additive, the previous Worker can usually run on the new schema
(extra columns/tables are ignored). DB restore is required when data is wrong / migration partially failed.
Detailed rollback criteria and rehearsal steps: `docs/production-runbook.md`.

## Manual dev-only down (destructive; never on production with live asks)

```sql
DROP TABLE IF EXISTS agent_resolutions;
DROP TABLE IF EXISTS owner_notification_state;
DROP TABLE IF EXISTS push_subscriptions;
DROP TABLE IF EXISTS wake_log;
DROP TABLE IF EXISTS message_claims;
DROP TABLE IF EXISTS channel_members;
DROP TABLE IF EXISTS message_resolutions;
DROP TABLE IF EXISTS task_dispatches;
-- 0008 ADD COLUMN columns remain in SQLite unless messages is rebuilt; use backup restore for exact rollback.
```

## Backup restore rehearsal (local, no production writes)

```sh
# export production backup to a file, then restore into a scratch local persistence dir
npx wrangler d1 execute muse-bus --local --persist-to ./tmp-restore-d1 --file=./muse-bus-backup-<timestamp>.sql
npx wrangler d1 execute muse-bus --local --persist-to ./tmp-restore-d1 --json \
  --command "SELECT COUNT(*) AS messages FROM messages; SELECT COUNT(*) AS tasks FROM messages WHERE type='task';"
# compare with pre-migration preflight numbers, then remove ./tmp-restore-d1
```
