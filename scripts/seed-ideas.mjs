#!/usr/bin/env node
// Seed the two initial idea cards (bus #85 PWA+Watch and this idea board itself).
// Owner token required (MUSE_BUS_TOKEN or OWNER_TOKEN env; never hard-code secrets).
// Usage: MUSE_BUS_URL=https://... MUSE_BUS_TOKEN=... node scripts/seed-ideas.mjs [--auto-ok]
const args = process.argv.slice(2);
const baseUrl = String(process.env.MUSE_BUS_URL || '').replace(/\/+$/, '');
const token = String(process.env.MUSE_BUS_TOKEN || process.env.OWNER_TOKEN || '');
if (!baseUrl || !token) {
  console.error('seed-ideas: MUSE_BUS_URL and MUSE_BUS_TOKEN/OWNER_TOKEN are required');
  process.exit(2);
}
const autoOk = args.includes('--auto-ok');

const ideas = [
  {
    title: 'PWA + Watch 通知強化 (bus #85)',
    background: 'bus #85。Needs you / ask期限切れを画面を閉じていても気づけるようにする。PWA push と Watch 通知の経路を整える。',
    minimal_deliverable: 'PWA push 購読の動作確認手順 + Watch 通知の疎通確認メモ',
    priority: 1,
    expected_usage_pct: 10,
    risk: 'low',
    state: 'ready',
    external_irreversible: false,
    auto_ok: autoOk,
    idempotency_key: 'seed-bus85-pwa-watch',
  },
  {
    title: 'アイデア置き場＋手動claim (Phase C1)',
    background: 'bus #87/#90 合意。アイデアカードを一覧化し、ownerの自動着手OKマークと原子的claimで着手を管理する。',
    minimal_deliverable: 'GET/POST /api/ideas + claim/complete + 一覧UI + migration 0009',
    priority: 1,
    expected_usage_pct: 5,
    risk: 'low',
    state: 'ready',
    external_irreversible: false,
    auto_ok: autoOk,
    idempotency_key: 'seed-phase-c1-idea-board',
  },
];

for (const body of ideas) {
  const res = await fetch(baseUrl + '/api/ideas', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok === false) {
    console.error(`seed-ideas: failed ${body.idempotency_key}:`, data?.message || res.status);
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, id: data.idea.id, title: data.idea.title, deduplicated: !!data.deduplicated }));
}
