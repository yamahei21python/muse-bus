// Agent-facing limited peer status. Pure projection so it is unit-testable.
// Only liveness + weekly capacity fields are exposed: never approvals, cursors,
// message bodies, task details or token data.
import type { AgentRow, AgentStatusRow } from './types';
import { computeSilentDeath } from './validate';

export const USAGE_REPORT_STALE_MS = 6 * 60 * 60 * 1000;

export interface PeerStatusView {
  id: string;
  state: 'alive' | 'silent' | 'unknown';
  last_success_at: string | null;
  next_planned_at: string | null;
  weekly_remaining_pct: number | null;
  weekly_reset_at: string | null;
  usage_reported_at: string | null;
  usage_stale: boolean;
}

export function buildPeerStatusView(
  agent: Pick<AgentRow, 'id' | 'role' | 'revoked_at'>,
  status: AgentStatusRow | null,
  nowMs: number,
): PeerStatusView | null {
  if (agent.role !== 'muse' || agent.revoked_at) return null;
  const silent = computeSilentDeath(
    status
      ? {
          last_success_at: status.last_success_at,
          next_planned_at: status.next_planned_at,
          max_lag_ms: status.max_lag_ms,
          interval_ms: status.interval_ms,
        }
      : null,
    nowMs,
  );
  const state: PeerStatusView['state'] = !status
    ? 'unknown'
    : silent.silent
      ? 'silent'
      : 'alive';
  const reportedMs = status?.usage_reported_at ? Date.parse(status.usage_reported_at) : NaN;
  const usageStale = !Number.isFinite(reportedMs) || nowMs - reportedMs > USAGE_REPORT_STALE_MS;
  const used = status?.usage_weekly_used_pct;
  const remaining =
    !usageStale && typeof used === 'number' && Number.isFinite(used)
      ? Math.max(0, Math.min(100, 100 - used))
      : null;
  return {
    id: agent.id,
    state,
    last_success_at: status?.last_success_at ?? null,
    next_planned_at: status?.next_planned_at ?? null,
    weekly_remaining_pct: remaining,
    weekly_reset_at: status?.usage_reset_at ?? null,
    usage_reported_at: status?.usage_reported_at ?? null,
    usage_stale: usageStale,
  };
}
