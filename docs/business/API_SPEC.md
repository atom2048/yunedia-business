# API_SPEC — Yunedia Business API 仕様（MVP）

- 文書種別：Phase 1 設計文書（B2）
- 作成日：2026-11-18
- 状態：ドラフト（設計済み・未実装）。本書の内容は実装済みを意味しない（状態は `IMPLEMENTATION_STATUS.md` 参照）。
- 前提：`TENANCY.md`（Tenant Context）、`RBAC_MATRIX.md`（Permission）、`AUTHENTICATION.md`（認証）、`DATA_MODEL.md`（エンティティ）。

## 1. 基本方針

- API は Workers 上の REST API とする。ベースパスは `/api/v1/`。
- レスポンスは JSON。日時は UTC の ISO 8601。ID は不透明な一意識別子（推測困難な形式）。
- すべての業務エンドポイントは認証必須であり、認可とテナント分離をサーバー側で強制する。クライアント側の表示制御は認可の代替にならない。
- エンドポイントは必要な Permission を宣言し、宣言のないものは公開しない（デフォルト拒否）。

## 2. Tenant Context の伝播

- クライアントは、操作対象の組織をパス（`/api/v1/orgs/{organization_id}/...`）または明示の選択で提示できるが、これは「希望」であり、サーバーは認証済み User の Membership を確認して Tenant Context を生成する（`TENANCY.md` §2）。**パス中の organization_id をそのまま tenant_id として信頼しない。**
- Membership が存在しない、または active でない場合は 403（組織の存在自体を秘匿すべき文脈では 404）とする。
- Tenant Context はハンドラから DAL、非同期ジョブへ明示的に伝播する。ジョブ実行時の再認可は `TENANCY.md` §2.2 に従う。
- レスポンスには、対象が Tenant Context の組織に属すること以外の組織情報を含めない。

## 3. MVP エンドポイント一覧

### 3.1 認証・セッション（詳細は `AUTHENTICATION.md`）

| メソッド・パス | 内容 | 主な Permission |
| --- | --- | --- |
| `POST /api/v1/auth/passkey/register/options` / `verify` | Passkey 登録の開始・完了 | 認証済み（初回は登録フロー） |
| `POST /api/v1/auth/passkey/authenticate/options` / `verify` | Passkey 認証 | 公開（レート制限対象） |
| `POST /api/v1/auth/logout` | セッション失効 | 認証済み |
| `GET /api/v1/me` | 自分の User と所属組織（Membership）一覧 | 認証済み |

### 3.2 組織・メンバー

| メソッド・パス | 内容 | Permission |
| --- | --- | --- |
| `POST /api/v1/orgs` | 組織の作成（作成者が Owner になる） | 認証済み（作成頻度にレート制限） |
| `GET /api/v1/orgs/{org}` | 組織の基本情報 | `member:read` |
| `PATCH /api/v1/orgs/{org}` | 組織設定の変更 | `org:settings` |
| `DELETE /api/v1/orgs/{org}` | 組織の削除（closed 化。追加確認＋監査） | `org:delete`（Owner のみ） |
| `GET /api/v1/orgs/{org}/members` | メンバー一覧 | `member:read` |
| `PATCH /api/v1/orgs/{org}/members/{membership}` | ロール変更（追加確認＋監査） | `member:role` |
| `DELETE /api/v1/orgs/{org}/members/{membership}` | 除籍・権限剥奪（追加確認＋監査） | `member:revoke` |
| `POST /api/v1/orgs/{org}/invitations` | 招待の発行（トークンはレスポンスで一度だけ提示） | `member:invite` |
| `DELETE /api/v1/orgs/{org}/invitations/{id}` | 招待の失効 | `member:invite` |
| `POST /api/v1/invitations/{token}/accept` | 招待の受諾（Membership 生成） | 認証済み（トークン検証＋レート制限） |
| `GET/POST /api/v1/orgs/{org}/teams` | チームの一覧・作成 | `team:manage`（作成） |

### 3.3 WorkItem・コメント・承認

| メソッド・パス | 内容 | Permission |
| --- | --- | --- |
| `GET /api/v1/orgs/{org}/workitems` | 一覧（絞り込み・並び替え・ページング） | `workitem:read` |
| `POST /api/v1/orgs/{org}/workitems` | 作成 | `workitem:create` |
| `GET /api/v1/orgs/{org}/workitems/{id}` | 詳細 | `workitem:read` |
| `PATCH /api/v1/orgs/{org}/workitems/{id}` | 更新（`version` 必須。楽観的ロック） | `workitem:update` |
| `POST /api/v1/orgs/{org}/workitems/{id}/assign` | 担当の割当 | `workitem:assign` |
| `POST /api/v1/orgs/{org}/workitems/{id}/transitions` | 状態遷移（遷移の正当性はサーバーで検証） | `workitem:transition` |
| `DELETE /api/v1/orgs/{org}/workitems/{id}` | 論理削除 | `workitem:delete` |
| `GET/POST /api/v1/orgs/{org}/workitems/{id}/comments` | コメントの一覧・追加 | `comment:create`（追加） |
| `POST /api/v1/orgs/{org}/workitems/{id}/approvals` | 承認要求 | `approval:request` |
| `POST /api/v1/orgs/{org}/approvals/{id}/decide` | 承認・差戻し | `approval:decide` |

### 3.4 通知・監査・利用量・エクスポート

| メソッド・パス | 内容 | Permission |
| --- | --- | --- |
| `GET /api/v1/orgs/{org}/notifications` | 自分宛のアプリ内通知 | 認証済み（自組織・自分宛のみ） |
| `POST /api/v1/orgs/{org}/notifications/{id}/read` | 既読化 | 同上 |
| `GET /api/v1/orgs/{org}/audit-events` | 監査イベントの一覧 | `audit:read` |
| `GET /api/v1/orgs/{org}/usage` | 組織の利用量（計量値） | `usage:read` |
| `POST /api/v1/orgs/{org}/exports` | 組織データのエクスポート要求（追加確認＋監査） | `org:export` |
| `GET /api/v1/orgs/{org}/exports/{id}` | エクスポートの状態と取得 | `org:export` |

添付ファイルのアップロード・取得は WorkItem 配下のエンドポイントとし、配信は署名付きの一時経路ではなく Worker 経由の認可付き取得とする（`TENANCY.md` §4、`SECURITY.md` §4.8）。

## 4. Idempotency Key

- 作成系・状態変更系の POST は `Idempotency-Key` ヘッダーを受け付ける（クライアント生成の UUID）。
- サーバーは（Tenant Context、エンドポイント、キー）の組で結果を保持し、同一キーの再送には最初の結果を返す。二重のチケット作成・二重承認を防ぐ（GOAL Phase 2.2）。
- キーの保持期間と、ペイロードが異なる同一キーの扱い（409 で拒否）は実装時に定める。本書では「異なるペイロード＋同一キーは拒否」を方針とする。
- ワークフローのステップ実行にも冪等性を適用し、再試行で二重実行しない（WORKFLOW_ENGINE.md で詳細化する）。

## 5. エラーモデル

- エラーは統一形式で返す。

```json
{
  "error": {
    "code": "workitem_not_found",
    "message": "The requested resource was not found.",
    "request_id": "..."
  }
}
```

- `code` は機械可読な安定した識別子、`message` は標準言語（英語）を基本とする。内部情報（SQL、スタックトレース、他テナントの存在を示す情報）は含めない。
- ステータスの使い分け：
  - 400：入力検証エラー（詳細は `code` と追加フィールドで示す）
  - 401：未認証
  - 403：認証済みだが権限不足（テナント内のリソース）
  - 404：存在しない、または他テナントのリソース（存在を漏らさないため 403 と区別しない場面がある。`TENANCY.md` §3）
  - 409：競合（`version` 不一致、冪等キーのペイロード不一致、状態遷移の不整合）
  - 429：レート制限・公正利用の制御（再試行可能時刻の目安を返す）
  - 500：サーバー側エラー（`request_id` で追跡可能にする）
- バリデーションエラーはフィールド単位の情報を返してよいが、他テナントのデータに由来する情報は含めない。

## 6. ページング・並び替え・検索

- 一覧はカーソル方式のページングを基本とし、上限件数をサーバー側で定める。
- 並び替え・絞り込みの項目は許可リスト方式で検証する（`SECURITY.md` §4.4）。
- 検索も DAL 経由とし、テナントで事前に絞る（`TENANCY.md` §4）。

## 7. バージョニング

- パスにメジャーバージョン（`/api/v1/`）を含める。破壊的変更は新バージョンで行い、旧バージョンの提供期間を事前に告知する。
- エクスポート形式にはスキーマバージョンを含め、API バージョンと対応付ける（GOAL Phase 6.1）。
- 非推奨化したエンドポイントは、利用状況を確認してから廃止する。無断の破壊的変更をしない。

## 8. 未決定事項

- OpenAPI 定義の生成方式（コードからの生成か、手書き＋検証か）。
- Webhook の API 形式（送信ペイロードと署名の詳細は `SECURITY.md` §4.6 の方針を具体化する）。
- 公開 API（利用者向けのプログラム連携）を MVP に含めるか。初期は内部 API と同一基盤とし、公開範囲は別途定める。
