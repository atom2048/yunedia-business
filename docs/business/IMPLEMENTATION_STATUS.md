# IMPLEMENTATION_STATUS — Yunedia Business

- 作成日：2026-11-18
- 状態分類：NOT_STARTED / IN_PROGRESS / IMPLEMENTED / VERIFIED / DEPLOYED / BLOCKED
- 現在の実態：Phase 0 の基盤文書と Phase 1 の設計文書に加え、Phase 1 マイルストーン1（共通基盤と Service Desk 縦断シナリオ）のローカル実装が存在する。**本番環境へデプロイされたものは一切ない（DEPLOYED の項目は存在しない）。VERIFIED の項目も存在しない**（下記のテストはローカル環境での実施であり、本番相当の検証ではない）。
- 2026-11-18 追記：設計文書8点（DATA_MODEL、TENANCY、SECURITY、RBAC_MATRIX、API_SPEC、AUTHENTICATION、BACKUP_RECOVERY、HOSTED_FREE_POLICY）を作成した。**文書の作成は「設計済み（IN_PROGRESS）」であり、IMPLEMENTED ではない。** COST_MODEL には §8（アカウント共有前提の再評価と3シナリオ推定）を追記した。
- 2026-11-18 追記（Phase 1 マイルストーン1 実装）：TypeScript + Hono の Worker アプリケーション、D1 マイグレーション SQL（`migrations/0001_init.sql`）、Tenant Context と DAL、Passkey 認証（@simplewebauthn/server による実検証）、サーバー側 RBAC、チケット最小ワークフロー、冪等性、監査イベント、アプリ内通知、組織単位 JSON エクスポートを実装した。テストは Vitest で **23 件全件合格**（認証 8 件、Service Desk 縦断 6 件、テナント分離・攻撃的ケース 9 件）。制約の明記：統合テストは同一 DAL インターフェースに対する Node 組み込み SQLite（node:sqlite）で実施しており、本番 D1 の検証ではない。補助的に wrangler dev（ローカル D1 / miniflare）で Worker を起動し、`/healthz`、未認証時の 401、登録 options 発行に伴う users / webauthn_challenges への書き込みをローカル D1 で確認した。実ブラウザ・実オーセンティケータでの Passkey セレモニーは未実施（テストでは実 ES256 鍵で署名するソフトウェアオーセンティケータを使用）。パッケージは全て版固定でインストール成功（hono 4.6.14、@simplewebauthn/server 11.0.0、typescript 5.7.2、vitest 2.1.8、wrangler 3.99.0 等）。なお pnpm add の lockfile 置換が chown EPERM で失敗する環境事象があり、package.json 手編集＋lockfile 再生成で回避した（再現性は pnpm install で確認済み）。
- 2026-11-18 追記（Track B3／B4）：B3 として Service Desk 縦断シナリオの書込行数・保存バイト数をローカル（node:sqlite、実アプリ＋実 DAL＋dbstat）で計測し、COST_MODEL.md に §9（実測モデル）を追加した。チケットライフサイクルは承認あり 28 論理行／D1換算 87、承認なし 23 論理行／71、限界増加量は 8,192 B/件（dbstat）。再計算では標準シナリオで計画予算 40,000 行/日に対し約 25 組織、共有 1 DB の 500 MB 到達は標準 10 組織で約 305 日となった（いずれも単位コストはローカル実測、前提は仮定。本番 D1 の実測ではない）。B4 として `migrations/0002_usage_counters.sql`（テナント×UTC日の使用量カウンタ）、DAL 層の書込メータリング（D1換算・論理行数・文数）、保存量スナップショット推定、公正利用ガード（制限時に新規作成系のみ 429 `fair_use_limit_exceeded`、閲覧・更新・エクスポートは継続）、アカウント全体予算ガード（組織作成の停止）を実装した。閾値はすべて暫定値（`src/domain/usage.ts` の `FAIR_USE_LIMITS`）。テストは合計 **29 件全件合格**（従来 23 件＋計測 1 件＋使用量・公正利用 5 件）、`tsc --noEmit` 通過。すべてローカル検証であり VERIFIED ではない。

## Phase 0 — 事業・技術・無料提供モデルの確定

| 項目 | 状態 | 備考 |
| --- | --- | --- |
| GOAL.md（要求の正本） | IN_PROGRESS | ユーザー提示のGOAL全文を保存済み |
| PRD.md（ポジショニング・提供形態） | IN_PROGRESS | ドラフト作成済み |
| COST_MODEL.md（無料枠の一次確認・費用モデル・フェルミ推定） | IN_PROGRESS | 無料枠は公式ドキュメントで確認済み。§8 にアカウント共有前提の再評価を追記済み。§9 にローカル実測モデル（単位コスト・シナリオ再計算・累積容量・暫定閾値）を追記済み。本番 D1 での実測と Rows read の計測は未実施であり、§8 の読取側数値と §9 の換算規則は仮定・推定のまま |
| ARCHITECTURE.md（共通基盤・テナント分離比較） | IN_PROGRESS | ドラフト作成済み。テナント方式は初期採用案の段階 |
| IMPLEMENTATION_STATUS.md / BLOCKED.md | IN_PROGRESS | 本書・前提条件の記録を作成済み |
| 1組織あたりの限界リソース消費の測定 | IN_PROGRESS | COST_MODEL.md §9：Service Desk 縦断シナリオの書込行数・保存バイト数をローカル（node:sqlite）で計測済み（`tests/cost-measurement.test.ts`）。Rows read、R2、Queues、Workflows、本番 D1 での計測は未実施 |
| HOSTED_FREE_POLICY.md（公正利用の方針） | IN_PROGRESS | 方針のドラフトを作成済み。§8 に警戒閾値（容量 50%／70%／85%、日次書込 70%／85%／100%）と運営アクションの暫定値を追加し、コードの `FAIR_USE_LIMITS` と対応付けた。確定値は本番実測後に定める（現時点では確定値なし） |
| ライセンス（Self-Managed のコード利用・再配布範囲） | NOT_STARTED | 文面未確定。BLOCKED.md 参照 |
| 残りの Phase 0 関連文書（CAPABILITY_MATRIX、COMPETITOR_MAPPING 等） | NOT_STARTED | GOAL Phase 12 の文書一覧に従い順次作成 |

## Phase 1 — 共通業務基盤

| 項目 | 状態 |
| --- | --- |
| Identity（認証・組織・メンバーシップ・権限） | IMPLEMENTED | Passkey 登録/認証（@simplewebauthn/server の実検証、チャレンジ単回消費、カウンタ逆行検知）、セッション（トークンのハッシュ保存・失効）、組織作成、招待（ハッシュ保存・期限・単回・失効・組織/ロール紐付け）、メンバー管理（ロール変更・除籍と副作用）。ローカルテスト 23 件に含まれる。実ブラウザでのセレモニーとメール等の帯域外配布 UI は未実施 |
| Records（共通レコード） | IMPLEMENTED | WorkItem 共通核＋ticket_detail 拡張、一覧/詳細/検索（スコープ強制つき）、楽観ロック、論理削除。添付・関連リンクは未実装 |
| Workflow 基盤 | IMPLEMENTED | マイルストーン1 の最小実装：チケット状態遷移（承認フロー経由のみ pending_approval 出入り）、承認/差戻し、自己承認禁止、Idempotency-Key、AuditEvent 全重要操作記録。汎用ワークフローエンジン（Phase 2）は NOT_STARTED のまま |
| Communication | IMPLEMENTED | アプリ内通知のみ（割当・コメント・承認・状態変更・ロール変更・招待受理）。メール送信は未実装（Workers Free の制約どおり招待は帯域外配布） |
| Analytics | NOT_STARTED |
| Administration | IMPLEMENTED | 最小範囲：組織設定（名称変更・閉鎖は Owner のみ＋確認必須）、利用量カウント、監査閲覧。運営者向け管理（Phase 11）は未着手 |
| 共通データモデル（DATA_MODEL.md 含む） | IMPLEMENTED | MVP 最小集合の DDL を `migrations/0001_init.sql` として実装し、同一 SQL を SQLite / ローカル D1 の双方へ適用確認済み。ER 図・状態遷移図（Phase 12）は未作成 |
| テナント分離の実装と検証（TENANCY.md 含む） | IMPLEMENTED | Tenant Context（認証済み Membership からのみ生成）、DAL の tenant_id 強制、複合キー/外部キー、他組織 ID の 404 化を実装。攻撃的ケースを含む統合テスト 9 件がローカルで合格。本番 D1 での検証ではないため VERIFIED にはしない |
| Phase 1 設計文書（API_SPEC、AUTHENTICATION、RBAC_MATRIX） | IN_PROGRESS | 設計ドラフト作成済み。実装は本マイルストーンの範囲で API_SPEC / AUTHENTICATION / RBAC_MATRIX に追随済み（実装との差異：Viewer の workitem:read は RBAC_MATRIX §2.1 どおり org 読み取りのみ、チケットの直接 resolved 遷移を許可） |

## Phase 2 — 共通業務ワークフローエンジン

| 項目 | 状態 |
| --- | --- |
| ワークフローエンジン本体（WORKFLOW_ENGINE.md 含む） | NOT_STARTED |
| 冪等性・Outbox・再試行・DLQ | IN_PROGRESS | Idempotency-Key による POST の二重作成防止（同一キー＋同一ペイロードは再生、異なるペイロードは 409）はマイルストーン1 で実装済み。Outbox・再試行・DLQ は未着手 |
| 横断業務フロー5種（ITサービス対応、顧客営業、社内調達、人事オンボーディング、IT障害管理） | NOT_STARTED |

## Phase 3 — モジュール

| モジュール | 状態 |
| --- | --- |
| Yunedia Service | NOT_STARTED |
| Yunedia CRM | NOT_STARTED |
| Yunedia ERP Essentials | NOT_STARTED |
| Yunedia People | NOT_STARTED |
| Yunedia IT Operations | NOT_STARTED |
| Yunedia Workflow | NOT_STARTED |
| Yunedia Analytics | NOT_STARTED |

## Phase 4 — 統合UI/UX

| 項目 | 状態 |
| --- | --- |
| 共通画面群（My Work、Dashboard、Record List/Detail 等） | NOT_STARTED |
| 12言語・RTL・Light/Dark/System 対応 | NOT_STARTED |

## Phase 5 — 企業規模に応じた拡張

| 項目 | 状態 |
| --- | --- |
| Stage A〜D の利用設計の実装 | NOT_STARTED |
| Hosted Free → Self-Managed の継続利用 | NOT_STARTED |

## Phase 6 — データ移行とベンダーロックイン回避

| 項目 | 状態 |
| --- | --- |
| 標準エクスポート（JSON / CSV / 添付ZIP / Workflow定義 等） | IN_PROGRESS | テナント単位 JSON エクスポート（秘密情報を含まない、確認必須・監査記録つき）を実装済み。CSV / 添付 ZIP / Workflow 定義のエクスポートは未実装 |
| インポート（マッピング・検証・移行レポート） | NOT_STARTED |
| Hosted → Self-Managed 移行フロー | NOT_STARTED |

## Phase 7 — AIによる業務支援

| 項目 | 状態 |
| --- | --- |
| AI支援機能（分類・要約・検索等） | NOT_STARTED |

## Phase 8 — セキュリティ・法務・信頼性

| 項目 | 状態 |
| --- | --- |
| セキュリティ実装一式（SECURITY.md 含む） | IN_PROGRESS | 設計ドラフト作成済み。マイルストーン1 で実装済みの範囲：Passkey 実検証、セッション失効、CSRF カスタムヘッダ（Cookie 認証時）、認証系レート制限（ベストエフォート）、監査イベント（追記のみ）、招待トークンのハッシュ保存。公開ゲート全体の充足は未了 |
| バックアップ・復元テスト（BACKUP_RECOVERY.md 含む） | IN_PROGRESS | BACKUP_RECOVERY.md の設計ドラフト（監査の不変性、組織単位エクスポート/復元、復元テスト手順）を作成済み。復元テストは未実施 |
| 独立したセキュリティ監査 | NOT_STARTED |

## Phase 9 — テストと品質ゲート

| 項目 | 状態 |
| --- | --- |
| 実業務E2E（シナリオA〜J） | IN_PROGRESS | Service Desk 縦断シナリオ（作成→割当→コメント→承認/差戻し→状態遷移→完了）を統合テスト 6 件でローカル実施済み。シナリオ A〜J の網羅は未了 |
| テナント分離の攻撃的E2E | IMPLEMENTED | 統合テスト 9 件（他組織の一覧・詳細・検索・更新・削除・コメント・割当・承認・エクスポート経路、改ざんした組織 ID、失効後の旧セッション、ロール降格の即時反映）をローカルで実施し全件合格。本番環境での実施ではない |
| 品質ゲートの運用（TEST_PLAN.md 含む） | NOT_STARTED |

## Phase 10 — 公開

| リリース | 状態 |
| --- | --- |
| Release 0 — Foundation Preview | NOT_STARTED |
| Release 1 — Free Service Desk | NOT_STARTED |
| Release 2 — Free CRM & Workflow | NOT_STARTED |
| Release 3 — Free Business Operations | NOT_STARTED |
| Release 4 — Scalable Business Platform | NOT_STARTED |
| Release 5 — Advanced Enterprise Capabilities | NOT_STARTED |

## Phase 11 — 運用・コストの継続最適化

| 項目 | 状態 |
| --- | --- |
| Product Health Dashboard（運営者向け） | NOT_STARTED |
| テナント別リソース制御と全体予算 | IMPLEMENTED | Track B4 でローカル実装：usage_counters（テナント×UTC日）への DAL 書込メータリング、保存量スナップショット、公正利用ガード（制限時は新規作成系のみ 429、閲覧・更新・エクスポートは継続）、アカウント全体予算ガード（計画予算到達で組織作成を停止）。閾値は暫定値で本番未検証のため VERIFIED にはしない。テスト 5 件を `tests/usage-fairuse.test.ts` に追加しローカルで全件合格 |
| OPERATIONS.md | NOT_STARTED |

## Phase 12 — 開発成果物と継続改善

| 項目 | 状態 |
| --- | --- |
| docs/business/ 文書一式の整備 | IN_PROGRESS（GOAL、PRD、COST_MODEL、ARCHITECTURE、DATA_MODEL、TENANCY、SECURITY、RBAC_MATRIX、API_SPEC、AUTHENTICATION、BACKUP_RECOVERY、HOSTED_FREE_POLICY、IMPLEMENTATION_STATUS、BLOCKED を作成済み。CAPABILITY_MATRIX、COMPETITOR_MAPPING、WORKFLOW_ENGINE、MODULE_SPECIFICATIONS、UI_DESIGN、SELF_MANAGED_DEPLOYMENT、MIGRATION_GUIDE、TEST_PLAN、OPERATIONS、FINAL_AUDIT は未作成） |
| GitHub Issue との対応付け | NOT_STARTED（本リポジトリは現時点でローカルのみ。GitHub への push は行っていない。同期は保留。BLOCKED.md §7 参照） |
| FINAL_AUDIT.md | NOT_STARTED |
