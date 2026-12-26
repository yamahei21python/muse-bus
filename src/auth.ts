import type { AgentRow, Env } from './types';

export type Auth =
  | { kind: 'owner'; actor: 'owner' }
  | { kind: 'agent'; actor: string; agent: AgentRow };

const OWNER_COOKIE = 'muse_owner';
const OWNER_SESSION_MESSAGE = 'muse-bus-owner-session-v1';
const OWNER_COOKIE_MAX_AGE = 60 * 60 * 24 * 30;

const encoder = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export async function sha256Hex(input: string | ArrayBuffer): Promise<string> {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return toHex(digest);
}

// 長さ差・早期リターンを避けるため両者をハッシュ化して全バイト比較。
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

export function generateAgentToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return `mb_${hex}`;
}

export async function ownerSessionValue(ownerToken: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(ownerToken),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(OWNER_SESSION_MESSAGE));
  return toHex(sig);
}

export function buildOwnerCookie(sessionValue: string, secure: boolean): string {
  const parts = [
    `${OWNER_COOKIE}=${sessionValue}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${OWNER_COOKIE_MAX_AGE}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearOwnerCookie(secure: boolean): string {
  const parts = [`${OWNER_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function bearerToken(request: Request): string | null {
  const auth = request.headers.get('Authorization');
  if (!auth) return null;
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!m) return null;
  const token = m[1].trim();
  return token.length > 0 ? token : null;
}

async function authFromToken(token: string, env: Env): Promise<Auth | null> {
  if (env.OWNER_TOKEN && (await timingSafeEqual(token, env.OWNER_TOKEN))) {
    return { kind: 'owner', actor: 'owner' };
  }
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare('SELECT * FROM agents WHERE token_hash = ? AND revoked_at IS NULL')
    .bind(hash)
    .first<AgentRow>();
  if (row && row.role === 'muse') return { kind: 'agent', actor: row.id, agent: row };
  return null;
}

// WebSocket クライアントは Authorization ヘッダを付けられないことがあるため、
// Sec-WebSocket-Protocol の `bearer.<token>` でも認証する。URL クエリには載せない（ログ漏れ防止）。
function protocolToken(request: Request): string | null {
  const header = request.headers.get('Sec-WebSocket-Protocol');
  if (!header) return null;
  for (const part of header.split(',')) {
    const p = part.trim();
    if (p.startsWith('bearer.') && p.length > 'bearer.'.length) return p.slice('bearer.'.length);
  }
  return null;
}

export async function authenticate(request: Request, env: Env): Promise<Auth | null> {
  const token = bearerToken(request) ?? protocolToken(request);
  if (token) return authFromToken(token, env);

  if (env.OWNER_TOKEN) {
    const cookies = parseCookies(request.headers.get('Cookie'));
    const val = cookies[OWNER_COOKIE];
    if (val) {
      const expected = await ownerSessionValue(env.OWNER_TOKEN);
      if (await timingSafeEqual(val, expected)) return { kind: 'owner', actor: 'owner' };
    }
  }
  return null;
}
