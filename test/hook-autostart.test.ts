import { describe, it, expect } from 'vitest';
// @ts-ignore -- node builtins are not in this project's tsconfig types
import http from 'node:http';
// @ts-ignore
import { spawn } from 'node:child_process';
// @ts-ignore
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
// @ts-ignore
import { tmpdir } from 'node:os';
// @ts-ignore
import { join } from 'node:path';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function jstResetText(ms: number): string {
  const j = new Date(ms + 9 * 3600 * 1000);
  const h24 = j.getUTCHours();
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const mm = String(j.getUTCMinutes()).padStart(2, '0');
  return `Weekly limit resets ${MONTHS[j.getUTCMonth()]} ${j.getUTCDate()}, ${j.getUTCFullYear()} at ${h12}:${mm} ${ampm}`;
}

async function runHook(envExtra: Record<string, string> = {}) {
  let autoClaimCalls = 0;
  const server = http.createServer((req: any, res: any) => {
    let body = '';
    req.on('data', (c: any) => { body += c; });
    req.on('end', () => {
      const send = (obj: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.method === 'GET' && req.url === '/api/signal') {
        send({
          ok: true, api_version: 2, paused: false, unread: 0, required_acks: 0,
          pending_tasks: 0, updates: 0, key: 'k1',
          wake: { should_wake: false, immediate: false, reasons: [] },
        });
      } else if (req.method === 'POST' && req.url === '/api/heartbeat') {
        send({ ok: true });
      } else if (req.method === 'GET' && req.url === '/api/ideas?limit=200') {
        send({
          ok: true,
          ideas: [{
            id: 'idea_hook001', title: 'hook auto idea', state: 'ready', assignee_id: null,
            auto_ok: true, external_irreversible: false, risk: 'low', cooldown_until: null,
            expected_usage_pct: 1, priority: 1, created_at: '2026-12-27T00:00:00.000Z',
          }],
        });
      } else if (req.method === 'POST' && req.url === '/api/ideas/idea_hook001/auto-claim') {
        autoClaimCalls++;
        send({ ok: true, deduplicated: false, idea: { id: 'idea_hook001', title: 'hook auto idea' } });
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
  const dir = mkdtempSync(join(tmpdir(), 'muse-hook-auto-'));
  const resetAt = Date.now() + 2 * 3600 * 1000;
  const usageFile = join(dir, 'usage.txt');
  writeFileSync(usageFile, `Usage: 94%\n${jstResetText(resetAt)}\n`);
  const outFile = join(dir, 'woke.txt');
  const wakeCmd = `printf '%s' "$MUSE_AUTO_IDEA_ID" > '${outFile}'`;
  const child = spawn(
    process.execPath,
    [
      'hooks/muse-hook.mjs',
      '--base-url', `http://127.0.0.1:${port}`,
      '--token', 'test-token',
      '--agent', 'agent-a',
      '--once',
      '--interval', '10',
      '--jitter', '0',
      '--usage-cmd', `cat '${usageFile}'`,
      '--wake-cmd', wakeCmd,
    ],
    { env: { ...process.env, ...envExtra }, cwd: process.cwd(), stdio: 'ignore' },
  );
  const status = await new Promise<number>((resolve) => child.on('exit', (c: number | null) => resolve(c ?? -1)));
  const woke = existsSync(outFile) ? readFileSync(outFile, 'utf8') : null;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
  return { status, autoClaimCalls, woke };
}

describe('muse-hook Phase C2 auto-start wiring', () => {
  it('claims one eligible idea on trigger and wakes with MUSE_AUTO_IDEA_ID', async () => {
    const r = await runHook();
    expect(r.status).toBe(0);
    expect(r.autoClaimCalls).toBe(1);
    expect(r.woke).toBe('idea_hook001');
  });

  it('MUSE_AUTO_START=0 disables auto-start (no ideas fetch/claim)', async () => {
    const r = await runHook({ MUSE_AUTO_START: '0' });
    expect(r.status).toBe(0);
    expect(r.autoClaimCalls).toBe(0);
    expect(r.woke).toBeNull();
  });
});
