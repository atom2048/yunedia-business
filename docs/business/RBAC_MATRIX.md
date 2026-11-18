# RBAC_MATRIX — Yunedia Business 権限設計

- 文書種別：Phase 1 設計文書（B2-2）
- 作成日：2026-11-18
- 状態：ドラフト（設計済み・未実装）。本書の内容は実装済みを意味しない（状態は `IMPLEMENTATION_STATUS.md` 参照）。
- 前提：判定はロール名だけに依存せず、明示的な **Permission** と **Resource Scope** で行う（GOAL Track B2-2）。全 API でサーバー側認可を実施する。

## 1. モデル

- **Role**：組織ごとに Membership へ割り当てる役割。標準ロールは Owner、Admin、Manager、Agent、Member、Viewer の6種。将来のカスタムロールは、Permission の組み合わせとして定義する。
- **Permission**：`resource:action` 形式の明示的な権限（例：`workitem:create`、`workitem:assign`、`member:revoke`、`org:export`）。API は必要な Permission を宣言し、認可ミドルウェアが Membership のロールから導かれる Permission 集合と照合する。
- **Resource Scope**：Permission が及ぶ範囲。代表値は次の4種。
  - `org`：組織全体
  - `team`：所属チーム（および配下）
  - `assigned`：自分に割り当てられたレコード
  - `own`：自分が作成・申請したレコード
- 認可の入力は Tenant Context（`TENANCY.md` §2）であり、テナント境界の内側でのみ Permission を評価する。テナント外のリソースは Permission 以前に到達できない。

## 2. 権限行列（MVP 範囲）

凡例：● = 許可（スコープ欄の範囲）、― = 不可。スコープが空欄の ● は `org`。

### 2.1 WorkItem（チケット等）

| 操作（Permission） | Owner | Admin | Manager | Agent | Member | Viewer |
| --- | --- | --- | --- | --- | --- | --- |
| 閲覧 `workitem:read` | ● | ● | ● | ●（team/assigned） | ●（own/assigned） | ●（org・読み取りのみ） |
| 作成 `workitem:create` | ● | ● | ● | ● | ● | ― |
| 更新 `workitem:update` | ● | ● | ● | ●（assigned） | ●（own） | ― |
| 割当 `workitem:assign` | ● | ● | ● | ― | ― | ― |
| 状態変更 `workitem:transition` | ● | ● | ● | ●（assigned・許可された遷移のみ） | ●（own・申請者側の遷移のみ） | ― |
| 削除（論理） `workitem:delete` | ● | ● | ― | ― | ― | ― |
| コメント `comment:create` | ● | ● | ● | ●（read 可能な対象） | ●（read 可能な対象） | ― |

### 2.2 承認

| 操作（Permission） | Owner | Admin | Manager | Agent | Member | Viewer |
| --- | --- | --- | --- | --- | --- | --- |
| 承認要求 `approval:request` | ● | ● | ● | ● | ● | ― |
| 承認・差戻し `approval:decide` | ● | ● | ● | ―（承認者として指名された場合はその件のみ） | ― | ― |
| 承認履歴の閲覧 `approval:read` | ● | ● | ● | ●（関係する件） | ●（自分の申請） | ― |

申請者と承認者が同一人物になる自己承認は、原則として許可しない（組織の明示設定がある場合のみ例外とし、監査に残す）。

### 2.3 メンバー・組織管理

| 操作（Permission） | Owner | Admin | Manager | Agent | Member | Viewer |
| --- | --- | --- | --- | --- | --- | --- |
| メンバー一覧 `member:read` | ● | ● | ● | ● | ● | ● |
| 招待 `member:invite` | ● | ● | ― | ― | ― | ― |
| ロールの変更 `member:role` | ● | ●（Owner の任免を除く） | ― | ― | ― | ― |
| メンバーの除籍・権限剥奪 `member:revoke` | ● | ●（Owner を除く） | ― | ― | ― | ― |
| チーム管理 `team:manage` | ● | ● | ●（所属チーム） | ― | ― | ― |
| 組織設定 `org:settings` | ● | ● | ― | ― | ― | ― |
| 組織の削除 `org:delete` | ●（Owner のみ） | ― | ― | ― | ― | ― |

### 2.4 監査・エクスポート・その他

| 操作（Permission） | Owner | Admin | Manager | Agent | Member | Viewer |
| --- | --- | --- | --- | --- | --- | --- |
| 監査の閲覧 `audit:read` | ● | ● | ― | ― | ― | ― |
| エクスポート `org:export` | ● | ● | ― | ― | ― | ― |
| 添付の閲覧 `attachment:read` | ● | ● | ●（workitem:read の範囲） | ●（同） | ●（同） | ●（同） |
| 添付の追加 `attachment:create` | ● | ● | ● | ●（update 可能な対象） | ●（同） | ― |
| 利用量の閲覧 `usage:read` | ● | ● | ― | ― | ― | ― |

モジュール固有のリソース（Customer、Asset、Transaction 等）の行列は、各モジュールの設計時に本書へ追加する。人事データは独立した権限境界とし、本行列のロールに暗黙に含めない（`SECURITY.md` §5）。

## 3. 追加確認と監査を要する操作

次は Permission に加えて、実行前の追加確認（内容の再提示と明示的な同意）と AuditEvent への記録を必須とする。

- 管理者権限の付与・昇格（Admin / Owner の任命）
- メンバーの除籍・権限剥奪
- 組織の削除（状態を closed にする操作を含む）
- 組織データのエクスポート
- 承認の代理決定や自己承認の例外適用

## 4. 権限剥奪・退職・組織削除時の反映

認可は「現在の状態」で評価する。過去に正しかった権限で発行された経路を残さない。

| 事象 | セッションへの反映 | 実行待ち・投入済み処理への反映 |
| --- | --- | --- |
| ロールの降格・Permission の変更 | 次回リクエストから新しい権限で評価する。重要操作では再認証を求めることができる | 実行時に再認可し、新しい権限で許可されない処理は拒否して監査に残す |
| Membership の除籍・権限剥奪 | 当該組織へのセッションを即時失効させる。他組織のセッションには影響させない | 実行待ちワークフロー・ジョブは実行時再認可で拒否する。対象レコードの担当は未割当として扱い、管理者へ通知する |
| ユーザーの退職処理（全組織からの離脱） | 全セッションを失効させる | 同上（全組織分） |
| 組織の削除（closed） | 当該組織の全セッションを失効させる | 当該組織のジョブ・ワークフローはすべて停止する。データは保持期間とエクスポート確認を経て削除する（`BACKUP_RECOVERY.md`） |
| 招待トークン | 除籍・組織 closed 時に関連する未使用トークンを失効させる | ― |

## 5. 実装上の規律

- API の各エンドポイントは必要な Permission を宣言的に持ち、宣言のないエンドポイントは公開しない（デフォルト拒否）。
- 認可の失敗は、テナント外リソースについては 404、テナント内で権限不足の場合は 403 とし、応答差で情報を漏らさない範囲を `API_SPEC.md` で統一する。
- ロールの定義変更（カスタムロール導入時を含む）は監査対象とする。
- 本行列の検証は、ロール × 主要操作の自動テストと、`TENANCY.md` §6 の攻撃的E2E（権限剥奪シナリオ）で行う。

## 6. 未決定事項

- カスタムロールの導入時期（MVP では標準6ロールのみを仮置きする）。
- 承認者指名の具体的なルール（上長自動判定を行うか、指名制のみか）。
- 再認証を求める操作の範囲（組織削除とエクスポートは必須とする方針のみ確定）。
