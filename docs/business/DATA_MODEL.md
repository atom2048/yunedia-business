# DATA_MODEL — Yunedia Business 共通データモデル

- 文書種別：Phase 1 設計文書（B1-4）
- 作成日：2026-11-18
- 状態：ドラフト（設計済み・未実装）。本書の内容は実装済みを意味しない（状態は `IMPLEMENTATION_STATUS.md` 参照）。
- 前提：`ARCHITECTURE.md`（共通基盤・テナント分離の初期採用案＝共有DB＋tenant_id 強制）、`TENANCY.md`（テナント境界の強制構造）。

## 1. 原則

1. **単一の汎用JSONテーブルですべての業務を表現しない。** 検索・整合性・集計・権限に重要なフィールドは明示的なカラムと制約を持つ。JSON カラムは「型付き属性」として、検索キーにならない補助情報に限定する。
2. **全エンティティを最初から実装しない。** Phase 1 MVP の実用シナリオ（組織作成→招待→チケット→割当→承認→完了→監査）に必要な最小集合から開始し、モジュールの追加に合わせて拡張する。
3. 全テーブルに共通カラムを持たせる（§2）。
4. 確定済み会計記録など履歴性が本質のレコードは物理削除せず、取消・訂正の履歴を維持する。
5. ID は推測困難な一意識別子（UUID 等）とし、連番を外部公開しない（IDOR 対策の前提。認可は ID の秘匿に依存しない。`SECURITY.md` 参照）。

## 2. 共通カラム規約

業務テーブルはすべて次を持つ。

| カラム | 意味 |
| --- | --- |
| `id` | 主キー。一意識別子 |
| `tenant_id` | 所属組織（Organization の id）。テナント境界の基準。`TENANCY.md` の強制対象 |
| `created_at` / `updated_at` | 作成・更新日時（UTC、ISO 8601） |
| `created_by` / `updated_by` | 作成者・更新者の User id（監査との対応付け） |
| `version` | 楽観的ロック用の版数。更新のたびに +1 し、不一致は競合エラーにする |
| `deleted_at` | 論理削除日時（NULL = 有効）。物理削除はポリシーで定めた場合のみ |

例外：User などテナントに属さない主体テーブルは `tenant_id` を持たない。代わりに Membership が User と Organization を結ぶ。監査テーブル（AuditEvent）は追記専用とし、`updated_at` / `version` / `deleted_at` を持たない（不変性は `BACKUP_RECOVERY.md`）。

## 3. 基礎エンティティ26種の再評価

GOAL 1.2 の26種について、導入時期を次の3群に分ける。

### 3.1 Phase 1 MVP 最小集合（最初に実装する）

| エンティティ | 役割 | 備考 |
| --- | --- | --- |
| Organization | テナントそのもの | `tenant_id` の参照先。組織設定・状態（active/suspended/closed）を持つ |
| User | 認証主体（グローバル） | テナントに属さない。認証情報は `AUTHENTICATION.md` |
| Membership | User × Organization の所属と状態 | ロール割当の基点。招待の受諾で生成される |
| Role | 組織内ロールの定義 | 標準6ロール（Owner/Admin/Manager/Agent/Member/Viewer）＋将来のカスタム |
| Permission | 明示的な権限（resource:action 形式） | Role と Permission は多対多。ロール名だけで判定しない（`RBAC_MATRIX.md`） |
| Team | 組織内のグループ | 割当先・スコープの単位。Department とは分ける（§4） |
| Invitation | 招待トークンの管理 | ワンタイム・期限・失効は `AUTHENTICATION.md` |
| WorkItem | 業務アイテムの共通核 | Ticket/Task/Case の共通属性をここに持つ（§5） |
| Comment | レコードへのコメント | 対象は多態参照（対象種別＋対象 id）＋ tenant_id で検証 |
| Approval | 承認要求と決定の記録 | 対象レコード、申請者、承認者、状態、決定日時 |
| AuditEvent | 監査イベント（追記専用） | §6 |
| Notification | アプリ内通知 | 宛先 User、関連レコード、既読状態 |

### 3.2 基盤の拡張で導入する（Phase 1 後半〜Phase 2）

Workflow、Event（ワークフローイベント）、Department、Document（添付メタデータ）、Service（サービスカタログ項目）。

### 3.3 モジュール導入時に導入する（Phase 3 以降）

Party、Customer、Contact、Employee、Supplier、Product、Asset、Contract、Transaction、Task（WorkItem の専門型として）、Ticket（同）、Case（同）。

導入時期が後のエンティティも、命名と参照規約は本書で先に固定し、モジュールごとに同名異義のテーブルを作らない。

## 4. Party / Customer / Contact / Employee の関係整理

混同しやすい4概念を次のように分離する。

- **Party**：取引・関係の相手になり得る「当事者」の抽象概念（個人または法人）。Customer、Supplier、Employee はいずれも Party の役割（role）として表現する。Party 自体は業務モジュールからは直接編集せず、役割側から参照する。
- **Customer**：Party に対する「顧客」という役割。CRM と Service が共有する。顧客固有の属性（営業ステージ等）は Customer 側とモジュールの拡張テーブルに持つ。
- **Contact**：Party に属する連絡先担当者（人）。Customer 企業の担当者は Contact であり、システムの利用者（User）とは別概念である。Contact がポータルを使う場合にのみ User と任意で紐付ける。
- **Employee**：Party に対する「従業員」という役割。People モジュールが使う。人事の機微情報は初期段階では収集しない（GOAL 3.4）。Employee と User（ログイン主体）も別概念であり、Membership は User と Organization の関係、Employee は組織の人事台帳上の記録である。
- **Department**：組織図上の部門。Team（業務上の割当グループ）とは目的が異なるため統合しない。People 導入時に有効化する。

この分離により、「同じ会社が顧客でもあり仕入先でもある」「担当者が退職した」等の現実の関係を、レコードの複製なしに表現できる。

## 5. WorkItem / Task / Ticket / Case の整理

### 5.1 共通核（WorkItem テーブル）

次は全業務アイテム共通として WorkItem に持つ。

`id`、`tenant_id`、種別（`kind`：ticket / task / case / 将来追加）、件名、説明、状態（状態遷移は種別ごとの定義に従う）、優先度、申請者（reporter）、担当者（assignee：User または Team）、期限、作成・更新・版数、関連レコードへの参照（親子・リンク）。

### 5.2 専門属性（種別ごとの拡張テーブル）

- **Ticket**（Service）：影響度、緊急度、カテゴリ、SLA 目標、発生源（ポータル/メール代替/内部起票）。WorkItem と 1:1 の拡張テーブル `ticket_detail`。
- **Task**（横断）：チェックリスト、進捗率、依存関係。拡張テーブル `task_detail`。
- **Case**（CRM/CSM）：対象 Customer / Contact、ケース種別、契約参照。拡張テーブル `case_detail`。

### 5.3 分離の理由

- 状態遷移・SLA・集計条件は種別ごとに異なるため、共通核に全部を nullable カラムとして持つと制約が効かなくなる。拡張テーブルに分けることで、種別固有の必須制約（NOT NULL、CHECK、外部キー）を維持できる。
- 一方で一覧・検索・My Work・通知は共通核だけで横断できるため、モジュールごとに一覧画面や割当ロジックを再実装しない。
- 巨大な単一 JSON カラムに専門属性を逃がす方式は採らない（検索・集計・権限判定に使えないため）。

## 6. AuditEvent

| カラム | 内容 |
| --- | --- |
| `id`、`tenant_id` | 監査対象の組織 |
| `actor_user_id` | 操作者（システム処理の場合はその旨を示す主体） |
| `action` | 操作種別（例：workitem.create、approval.decide、membership.revoke） |
| `resource_type` / `resource_id` | 対象レコード |
| `occurred_at` | 発生日時（UTC） |
| `detail` | 変更の要約（変更前後の重要フィールド。機微情報そのものは入れない） |
| `request_id` / `idempotency_key` | API リクエストとの対応付け（`API_SPEC.md`） |

- 追記専用。アプリケーションの通常経路に UPDATE / DELETE の手段を持たせない。
- 監査も業務データであり、容量を消費する。保持とアーカイブの方針は `BACKUP_RECOVERY.md`、容量への影響は `COST_MODEL.md` §8.5.5。

## 7. 参照整合性と削除の方針

- テーブル間の参照は外部キーで宣言する。複合参照（対象 id ＋ tenant_id）の扱いは `TENANCY.md` §5 に従い、他テナントのレコードへの参照を作れないようにする。
- 組織の削除は即時物理削除を行わない。状態を closed にし、保持期間とエクスポート確認を経てから削除する手順を `BACKUP_RECOVERY.md` で定める。
- スキーマ変更はマイグレーションで管理し、スキーマバージョンをエクスポート形式に含める（GOAL Phase 6.1）。

## 8. 未決定事項

- 型付き属性（拡張属性）の具体的な実装方式（拡張テーブル方式を基本とし、JSON は補助に限定する方針のみ確定）。
- 全文検索の実装方式（D1 内で完結させる範囲と、将来の検索基盤の切り分け）。
- ER図・状態遷移図の作成（GOAL Phase 12。実装着手前に本書へ追加する）。
