# Phase C2 自動着手 設計メモ（未実装・C1本番実測後）

## トリガー（毎回1件のみ。全条件AND）
- `GET /api/peers` で自agentの `usage_stale === false`、`weekly_reset_at - now <= 3h`、`weekly_remaining_pct >= 5`。
- `GET /api/signal` で通常タスク（assignee=self, todo/doing）0件、`required_acks === 0`、paused=false。
- アイデア条件: `state='ready'`, `auto_ok=1`, `external_irreversible=0`, `risk='low'`、作業種別が可逆作業（調査・試作・文書）のみ。
  - 対外送信・支払い・公開・本番deploy・削除を含むカードは `external_irreversible=1` か `risk!='low'` で除外。
  - 成果は提案/PR/下書きで停止し、merge/deployはしない。
- 全体pause中は発動しない。`auto_ok` をownerが外したカードは即対象外。

## 消費上限とclaim
- 緊急用に残り2%を温存: 使用可能 = `max(0, remaining - 2)`。
- 1回上限 = `min(3時間以内に見込める残り半分?, remaining/2, 2%)` の小さい方（実装時は `min(remaining/2, 2)` を上限%としてカードの `expected_usage_pct` と比較）。
- `expected_usage_pct` が上限を超えるカードは自動claimしない。
- claimは既存 `POST /api/ideas/:id/claim` を拡張し `claim_expires_at = weekly_reset_at`（リセット時刻まで）。`ttl_hours` ではなく絶対時刻を渡す内部オプション。
- C1の原子的claim条件（readyのみ/並列1勝者/期限切れtakeover）をそのまま使用。

## 失敗・進捗・cooldown
- 進捗/途中経過はbusへ1件報告（重複投稿しない）。
- 完了時は `POST /api/ideas/:id/complete` で1件だけ完了報告、`actual_usage_pct` と成果リンクをカードに保存。
- 失敗・進捗なし（期限内に完了しない/明示失敗）: `state='ready'`、`failure_reason` 1行、`cooldown_until = next_weekly_reset`（次回リセットまで自動着手対象外）。
- 自動claimしたカードは `auto_started` メタ（将来列 or audit）で識別し、手動claimと区別。

## 安全弁
- 全体 `agents_paused` で停止（claim/complete/自動ループ全て）。
- 個別カードの `auto_ok=0` で即停止（ownerのみ変更可）。
- 自動着手は1回の判定で最大1件、実行中の自動claimがあれば次を取らない。
- 監査: `idea.auto_claim` / `idea.auto_release` を audit_log に記録。
- C2実装はC1本番で claim競合409・期限切れready復帰・一覧表示を実測後に別patch。
