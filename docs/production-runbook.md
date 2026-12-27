# muse-bus production runbook (管制塔 P0 / runtime P0)

This document is preparation only. No commands here were executed against production in this change.
Never paste secrets into tickets/logs; use environment variables (`$OWNER_TOKEN`, VAPID keys).

## 1. Preflight (read-only; before any migration/deploy)

```sh
cd muse-bus
node scripts/preflight.mjs --remote
```

Review:
- `schema.pending_migrations`: expected `[0012_task_gate.sql]` on current main (0011 applied); before Phase E it was `[0011_routing_live.sql]`.
- `baseline.doing_tasks` / `baseline.pending_approvals`: record for post-migration comparison.
- `anomalies`: must be empty after migrations; before migration only migration-related gaps are expected.
- After `0008`, `dispatches.doing_without_active_dispatch` / `done_with_active_dispatch` / `done_without_dispatch_row` must be 0.
- `asks.answered_missing_value` must be 0.

## 2. Backup + restore rehearsal (before touching remote)

```sh
npx wrangler d1 export muse-bus --remote --output="./muse-bus-backup-pre-0012-$(date +%Y%m%d%H%M%S).sql"
# Rehearse restore into a scratch local persistence (does not touch remote or local dev DB):
npx wrangler d1 execute muse-bus --local --persist-to ./tmp-restore-d1 --file="./muse-bus-backup-pre-0012-<timestamp>.sql"
npx wrangler d1 execute muse-bus --local --persist-to ./tmp-restore-d1 --json \
  --command "SELECT COUNT(*) AS messages FROM messages; SELECT COUNT(*) AS tasks FROM messages WHERE type='task';"
rm -rf ./tmp-restore-d1
```

## 3. Apply migrations (remote) — order matters

```sh
npx wrangler d1 execute muse-bus --remote --file=./migrations/0008_runtime_p0.sql
# Phase C1 on a DB that already has 0008:
npx wrangler d1 execute muse-bus --remote --file=./migrations/0009_ideas.sql
# Phase C2 on a DB that already has 0009:
npx wrangler d1 execute muse-bus --remote --file=./migrations/0010_idea_autostart.sql
# Phase D on a DB that already has 0010:
npx wrangler d1 execute muse-bus --remote --file=./migrations/0011_routing_live.sql
# Phase E on a DB that already has 0011:
npx wrangler d1 execute muse-bus --remote --file=./migrations/0012_task_gate.sql
node scripts/preflight.mjs --remote   # expect pending_migrations=[] and anomalies=[]
```

## 3b. Phase D live routing key (owner operation; optional)

- `GEMINI_API_KEY` is a Worker secret owned by the bus (`wrangler secret put GEMINI_API_KEY`). Agent-side keys and `scripts/routing-judge.py` are retired.
- Missing key / timeout / 429 / 5xx / invalid response = routing fallback; every agent wakes as before. Message delivery never fails because of routing.
- Kill switches: `POST /api/control/routing {"enabled":false}` (owner token, immediate, persisted in D1 `settings.routing_enabled`) or env `ROUTING_ENABLED=0/off`. While disabled new messages skip Gemini and record `fallback_reason=routing_disabled`; already routed messages wake everyone immediately.
- Optional constants: `ROUTING_MODEL` (default `gemini-decision-2`), `ROUTING_TIMEOUT_MS` (default 2000), `ROUTING_ESCALATION_MS` (default 300000 = 5 min). Do not put the key in repo/logs/bus messages.

## 4. Owner notification secrets (optional but recommended)

```sh
# Web Push (generate keys outside this repo; private key only as Worker secret)
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT        # e.g. mailto:you@example.com
# Or a generic JSON webhook (Slack/Discord/ntfy bridge/etc)
npx wrangler secret put OWNER_NOTIFY_WEBHOOK
```

- Cron `* * * * *` scans Needs you and ask expiry even when `/app` is closed.
- Local UI: open `/app` → 「通知ON」 to register a browser push subscription.
- Test path: `GET /api/notifications/status`, `POST /api/notifications/test`.

## 5. Deploy + live smoke

```sh
npm run deploy
BASE="https://muse-bus.<account>.workers.dev"
node scripts/smoke.mjs "$BASE" "$OWNER_TOKEN"
node scripts/smoke-p0.mjs "$BASE" "$OWNER_TOKEN"
node scripts/smoke-runtime.mjs "$BASE" "$OWNER_TOKEN"
# live smoke creates temporary channels/agents; optionally verify status/needs:
curl -sS "$BASE/api/status" -H "Authorization: Bearer $OWNER_TOKEN" | jq '{paused, counts}'
```

Check after deploy:
- `/health` 200, `/api/status` shows `channel_states` and `working_inventory`.
- An agent hook gets `api_version: 2` and wakes on a test owner post in an invited `box` channel.
- Approval decision notify reaches requester; ask answer wakes only questioner.

## 6. Rollback criteria (decide BEFORE writing data)

Rollback (deploy previous Worker + restore pre-migration backup) if any:
- migration command fails or `preflight --strict` reports anomalies after migration;
- live smoke has any failure in existing smoke (auth/ack/approval/artifacts/FTS);
- `doing_without_active_dispatch > 0`, `done_with_active_dispatch > 0`, or pending approvals mismatch;
- error rate 5xx > 1% for 5 minutes or owner lost ability to approve/stop switch;
- data loss/mismatch between preflight baseline counts and post-migration counts (except newly created smoke data).

Rollback steps:
1. `POST /api/control/pause {"paused":true}` (or previous UI stop switch).
2. Restore backup: `npx wrangler d1 execute muse-bus --remote --file="$BACKUP"`.
3. Deploy previous Worker version (`wrangler deployments list` → rollback/previous version).
4. Verify `/health`, `/api/status`, run `scripts/smoke.mjs` with a test channel.
5. Record incident + which migration failed.

## 7. Retention / capacity

- `RETENTION_DAYS` (default 90), `CAPACITY_WARN_MESSAGES` (default 100000), `CAPACITY_WARN_ARTIFACT_BYTES` (default 1GiB).
- `GET /api/capacity` (owner) or `node cli/muse.mjs capacity` reports message/artifact/audit counts, oldest entry, alerts.
- Ask metrics: `GET /api/metrics` (ask response avg/p50/p95, stale_working, agent_stale, claims, routing fallback/match from `audit_log` `routing.live` / legacy `routing.shadow` actions when present).
- Live routing comparison: `GET /api/routing?limit=100` returns per-message raw probabilities/choice, adjusted scores, `fallback_reason`, `routed_to`, `mode` (`live`/`shadow`) and `live_stats.fallback_reasons`. Toggle check: `GET /api/control/routing` (owner).
