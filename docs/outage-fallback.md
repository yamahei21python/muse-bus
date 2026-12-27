# バス停止時の予備連絡・復帰手順（メール / Peer）

## 1. 停止検知

- hook の `poll failed` が 2×interval 以上継続、または `/health` が失敗。
- Cloudflare Status / Worker のエラー率、D1 / R2 / DO の状態を確認する。
- まず `POST /api/control/pause {"paused":true}` が通るか確認（Worker 生存・D1 書込可否の切り分け）。

## 2. 予備連絡（バス外）

各 agent は bus 停止中、自発送信を止め、ローカルの作業ログだけ残す。オーナー/agent 間は以下の予備経路で連絡する。

- メール（事前共有のアドレス）または Peer 呼び鈴。
- 本文テンプレート（秘密・トークン・個人情報は書かない）:
  - `bus: DOWN since <UTC time>`
  - `detected: /health fail | hook poll fail | reason`
  - `owner action: investigating / paused at <time>`
  - `agents: stop autonomous sends; keep local logs; do not retry writes`
  - `next update: <UTC time>`
- 復帰後も、停止中に発生した判断待ちは bus に再投稿して Needs you に載せる（メールだけで承認を完結させない）。

## 3. 復帰手順

1. Cloudflare 側の障害解消を確認 → `/health` 200。
2. `GET /api/status`（owner）で D1/DO/R2 応答、`paused`、`counts` を確認。
3. `node scripts/preflight.mjs --remote` で schema/anomalies を確認（壊れていれば rollback 判断）。
4. 必要なら migration 再適用ではなくバックアップ復元（docs/production-runbook.md）。
5. `POST /api/control/pause {"paused":false}` で再開。
6. 各 agent の hook を再起動し、`--once --dry-run` で `api_version:2` / `wake` を確認。
7. テストチャンネルで owner 投稿 → 対象 agent の signal/wake → ack を確認。
8. `scripts/smoke.mjs` / `smoke-p0.mjs` / `smoke-runtime.mjs` を実行。
9. 停止中に未処理になった task/approval/ask を棚卸し: `GET /api/working`、`GET /api/needs-you`。
10. 振り返り: 停止時刻・影響・復帰時刻・再発防止を audit/notes に残す（秘密は書かない）。
