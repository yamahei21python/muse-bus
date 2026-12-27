import { describe, expect, it } from 'vitest';
// @ts-ignore -- node builtins are not in this project's tsconfig types
import http from 'node:http';
// @ts-ignore
import { spawn } from 'node:child_process';

interface HookStats {
  pollCalls: number;
  signalCalls: number;
  signalTimes: number[];
  heartbeats: any[];
}

async function runLoopHook(opts: {
  version?: number;
  intervalSec?: number;
  escalationDelayMs?: number;
  stopWhen: (s: HookStats) => boolean;
  maxWaitMs?: number;
}): Promise<HookStats> {
  const stats: HookStats = { pollCalls: 0, signalCalls: 0, signalTimes: [], heartbeats: [] };
  let escalateAt: string | null = null;
  const server = http.createServer((req: any, res: any) => {
    let body = '';
    req.on('data', (c: any) => { body += c; });
    req.on('end', () => {
      const send = (obj: unknown) => {
        const text = JSON.stringify(obj);
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(text),
          connection: 'close',
        });
        res.end(text);
      };
      if (req.method === 'GET' && req.url === '/api/poll') {
        stats.pollCalls++;
        send({
          ok: true,
          agent: 'agent-a',
          version: opts.version ?? 7,
          paused: false,
          server_time: new Date().toISOString(),
        });
      } else if (req.method === 'GET' && req.url === '/api/signal') {
        stats.signalCalls++;
        stats.signalTimes.push(Date.now());
        let next = null;
        if (opts.escalationDelayMs && !escalateAt) {
          escalateAt = new Date(Date.now() + opts.escalationDelayMs).toISOString();
          next = escalateAt;
        }
        send({
          ok: true,
          api_version: 2,
          paused: false,
          unread: 0,
          required_acks: 0,
          updates: 0,
          pending_tasks: 0,
          highest_priority: null,
          items: [],
          channels: [],
          update_items: [],
          next_escalation_at: next,
          key: 'k-' + stats.signalCalls,
          wake: { should_wake: false, immediate: false, debounce_ms: 75000, reasons: [] },
        });
      } else if (req.method === 'POST' && req.url === '/api/heartbeat') {
        let parsed: any = {};
        try { parsed = JSON.parse(body || '{}'); } catch {}
        stats.heartbeats.push(parsed);
        send({ ok: true });
      } else if (req.method === 'POST' && req.url === '/api/wake') {
        send({ ok: true });
      } else {
        res.writeHead(404);
        res.end('{}');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const child = spawn(
    process.execPath,
    [
      'hooks/muse-hook.mjs',
      '--base-url', `http://127.0.0.1:${port}`,
      '--token', 'test-token',
      '--agent', 'agent-a',
      '--interval', String(opts.intervalSec ?? 1),
      '--jitter', '0',
      '--heartbeat-interval', '60',
      '--usage-cmd', '',
    ],
    { cwd: process.cwd(), stdio: 'ignore' },
  );
  const deadline = Date.now() + (opts.maxWaitMs ?? 4000);
  try {
    while (Date.now() < deadline) {
      if (opts.stopWhen(stats)) break;
      await new Promise((r) => setTimeout(r, 40));
    }
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, 1000);
      child.on('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return stats;
}

describe('muse-hook poll-first two-stage + heartbeat thinning', () => {
  it('polls cheap version repeatedly, fetches signal once while version is unchanged, and throttles heartbeat', async () => {
    const stats = await runLoopHook({
      version: 7,
      intervalSec: 1,
      stopWhen: (s) => s.pollCalls >= 3,
      maxWaitMs: 4000,
    });
    expect(stats.pollCalls).toBeGreaterThanOrEqual(3);
    expect(stats.signalCalls).toBe(1);
    expect(stats.heartbeats.length).toBe(1);
    expect(stats.heartbeats[0].interval_ms).toBe(60000);
    expect(stats.heartbeats[0].next_planned_at).toBeTruthy();
  });

  it('wakes early for next_escalation_at even when the poll version does not change', async () => {
    const started = Date.now();
    const stats = await runLoopHook({
      version: 5,
      intervalSec: 5,
      escalationDelayMs: 700,
      stopWhen: (s) => s.signalCalls >= 2,
      maxWaitMs: 3000,
    });
    expect(stats.signalCalls).toBeGreaterThanOrEqual(2);
    expect(stats.signalTimes[1] - stats.signalTimes[0]).toBeLessThan(1800);
    expect(Date.now() - started).toBeLessThan(3000);
    // Poll version stayed 5, yet the second signal fetch happened on schedule.
    expect(stats.pollCalls).toBeGreaterThanOrEqual(1);
  });
});
