import { describe, it, expect } from 'vitest';
// @ts-ignore -- node builtins are not in this project's tsconfig types
import http from 'node:http';
// @ts-ignore
import { spawn } from 'node:child_process';
// @ts-ignore
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
// @ts-ignore
import { tmpdir } from 'node:os';
// @ts-ignore
import { join } from 'node:path';

async function runHook(usageOutput: string | null): Promise<{ status: number; heartbeats: any[] }> {
  const heartbeats: any[] = [];
  const server = http.createServer((req: any, res: any) => {
    let body = '';
    req.on('data', (c: any) => { body += c; });
    req.on('end', () => {
      if (req.url === '/api/signal') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, paused: false, unread: 0, required_acks: 0, updates: 0, key: 'k1' }));
      } else if (req.url === '/api/heartbeat') {
        heartbeats.push(JSON.parse(body || '{}'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      } else {
        res.writeHead(404);
        res.end('{}');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const dir = mkdtempSync(join(tmpdir(), 'muse-hook-usage-'));
  const env: Record<string, string | undefined> = { ...process.env };
  if (usageOutput !== null) {
    const bin = join(dir, 'subscription-status');
    writeFileSync(bin, `#!/bin/sh\ncat <<'EOF'\n${usageOutput}\nEOF\n`);
    chmodSync(bin, 0o755);
    env.PATH = `${dir}:${env.PATH || ''}`;
  } else {
    env.PATH = dir; // no subscription-status command available
  }
  const child = spawn(
    process.execPath,
    [
      'hooks/muse-hook.mjs',
      '--base-url',
      `http://127.0.0.1:${port}`,
      '--token',
      'test-token',
      '--agent',
      'test-agent',
      '--once',
      '--interval',
      '10',
      '--jitter',
      '0',
    ],
    { env, cwd: process.cwd(), stdio: 'ignore' },
  );
  const status = await new Promise<number>((resolve) => {
    child.on('exit', (code: number | null) => resolve(code ?? -1));
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
  return { status, heartbeats };
}

describe('muse-hook heartbeat usage', () => {
  it('attaches weekly usage + reset_at parsed from existing subscription-status output', async () => {
    const out = [
      'Usage: 12%',
      'Weekly limit resets Jan 2, 2027 at 11:02 AM',
      '追加のトークン: 通常（残り48億トークン）',
    ].join('\n');
    const { status, heartbeats } = await runHook(out);
    expect(status).toBe(0);
    expect(heartbeats.length).toBe(1);
    const usage = heartbeats[0].usage;
    expect(usage).toBeTruthy();
    expect(usage.weekly_used_pct).toBe(12);
    expect(usage.reset_at).toBe('2027-01-02T02:02:00.000Z'); // 11:02 JST -> 02:02 UTC
    expect(usage.extra_text).toBe('追加残り48億トークン');
    expect(typeof usage.reported_at).toBe('string');
  });

  it('omits usage when local usage command is unavailable (heartbeat still sent)', async () => {
    const { status, heartbeats } = await runHook(null);
    expect(status).toBe(0);
    expect(heartbeats.length).toBe(1);
    expect('usage' in heartbeats[0]).toBe(false);
    expect(heartbeats[0].interval_ms).toBeGreaterThan(0);
  });

  it('omits usage when command output cannot be parsed', async () => {
    const { status, heartbeats } = await runHook('Weekly limit resets soon, no usage line');
    expect(status).toBe(0);
    expect(heartbeats.length).toBe(1);
    expect('usage' in heartbeats[0]).toBe(false);
  });
});
