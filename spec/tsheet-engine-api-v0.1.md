# tsheet-core エンジン API 仕様 v0.1

ステータス：ドラフト（MVP 対象） / 作成日：2026-09-17 / 関連：tsheet形式 仕様 v0.1（本体仕様）、View定義仕様 v0.1（View仕様）

## 1. 概要と原則

tsheet-core は、tsheet 形式のワークブックを読み込み、検証・計算・変更・射影・マージを行うエンジンである。Witree のデスクトップ／Web アプリ、CLI、Git マージドライバー、将来の MCP サーバーは、すべてこのエンジンを同じ API で呼び出す。契約は `engine/engine-api.v0.1.ts` の型定義であり、本書はその意味論を定める。

| 原則 | 内容 |
|---|---|
| 純粋 | I/O・時計・乱数・ロケールを持たない。必要なものは `Host` として注入する。`lib: ES2022` のみでコンパイルできる |
| 決定的 | 同じ `Host` の応答と同じ入力に対して、常に同じ出力（`serialize()` は 1 バイトも違わない） |
| Op 単位 | すべての変更は自己完結した Op の列（トランザクション）として渡す。エンジンが状態を勝手に変えることはない |
| 責務の集中 | 検証・計算・射影（フィルタ・ソート・crosstab・書式判定）・逆操作の生成・マージはエンジンが行う。UI は表示と入力、Host はファイル・ロック・スナップショット・自動保存を担う |
| 非同期・Result 型 | `Engine` のメソッドはすべて `Promise` を返す（Worker 越しに呼ぶため、同期のメソッドは置かない）。エンジンの状態に依存しない純粋関数（`orderBetween`、§5.2）は `Engine` に含めず、tsheet-core の単独エクスポートとして呼び出し側のスレッドで同期に呼ぶ（ADR-0002）。拒否・衝突・診断は戻り値で返し、例外はエンジン内部の不整合にのみ使う |

## 2. 構成

```
UI（React）  ──メッセージ──▶  Worker: tsheet-core  ◀── Host（TS 側アダプタ）──▶ Rust / FS API
CLI（Node）  ──直接呼び出し──▶  tsheet-core          ◀── Host（Node fs）
```

`Host` は次を提供する（§3）。ストレージはエンジンの外にあり、エンジンは `PartMap`（論理パス → テキスト）を受け取り、返すだけである。Worker とのやり取りは §12 のメッセージ形式に従う。CLI はプロセス内で同じインターフェースを直接呼ぶ。

## 3. Host

| メンバー | 内容 |
|---|---|
| `clock.today()` / `clock.timezone` | `TODAY()` の基準。`settings.timezone` があればそちらを優先する |
| `clock.now()` | 現在時刻。RFC 3339、UTC、秒精度、末尾は `Z` 固定（例：`2026-01-31T12:34:56Z`）。`NOW()`（本体仕様 §10.3）と、システム項目 `created` / `updated`（本体仕様 §11.2）に使う |
| `actor?` | 利用者の識別子（任意）。`createdBy` / `updatedBy` に書く。未設定なら書かない。`settings.privacy.recordActors` が `false` のときも書かない（本体仕様 §2.5、§11.2）。認証・検証はしない |
| `ids.newId()` | UUIDv4。エンジンは自動生成する Op（削除に伴う参照解除など）で使う |
| `hash(bytes)` | 同期のハッシュ関数。`contentHash()` と外部変更検出に使う。MVP では SHA-256（FIPS 180-4）に固定し、ダイジェスト（32 バイト）を小文字 16 進 64 文字（接頭辞なし。例：空のバイト列なら `e3b0c442…7852b855`）で返す。CLI・Web・デスクトップ・テスト用のすべての Host で同じにする（実装間で `contentHash()` の値を一致させるため） |
| `log?` | 診断のログ出力先 |

エンジン内で `Date`・`Math.random`・`Intl`・`setTimeout` を使ってはならない。これは `tsconfig` の `lib` 設定と lint で強制する。

## 4. ライフサイクル

| メソッド | 内容 |
|---|---|
| `load(parts, opts?)` | パートを解析し、スキーマの意味検証（S 系）、データの構造検証（D01〜D09、D19、D22、D24）、実効値の計算、値の検証（D10〜D18、D20、D23）、View の検証（V 系）を行う。`readOnly` の条件は本体仕様 §12 に従う（S 系 error、schemaVersion 不一致、コンフリクトマーカー、単一ファイルの途切れ）。単一ファイルから開くときは、Host が `unpack` の `parts` と `diagnostics` をそれぞれ `parts` と `opts.unpackDiagnostics` に渡す。`unpackDiagnostics` に D21 が 1 件でもあれば、単一ファイルの途切れ（構造不正）として読み取り専用で開き（`readOnlyReason: "truncated"`）、その診断を `LoadResult.diagnostics` に含める。`workbook.json` に D24（欠落を含む）がある場合は開けず、`ok: false` を返す（下記） |
| `serialize()` | 正規化済みの `PartMap` を返す（本体仕様 §11.1、View仕様 §10）。doc の本文、`params` を含む `workbook.json` も含む |
| `contentHash()` | `serialize()` 結果全体のハッシュ（正規形は下記）。Host は保存時にこれを記録し、外部変更の検出に使う |

`load` の結果は次の 3 つのいずれかである。

- **開けない**（`ok: false`）：`workbook.json` に D24 がある（欠落、JSON 構文エラー、メタスキーマ違反。コンフリクトマーカーを含むために構文エラーになる場合も含む）。`errors` には D21（`opts.unpackDiagnostics`）、`workbook.json` の D22、D24 をこの順に入れる。状態は置き換えない。MVP では error 系の診断のうち開けなくなるのは D24 だけであり、将来はワークブックの修復機能として扱う。
- **読み取り専用で開く**（`ok: true`、`readOnly: true`）：D21 がある（`truncated`）、D22 がある（`conflictMarkers`）、S 系の error がある（スキーマのパートの欠落による S14 を含む。`schemaError`）、D19 がある（`versionMismatch`）。複数に当たる場合、`readOnlyReason` はこの順で最初に当たるもの 1 つとし、診断はすべて `diagnostics` に含める。
- **開く**（`ok: true`、`readOnly: false`）：上のいずれにも当たらない。D01〜D09 などの error があっても読み取り専用にはしない（本体仕様 §12）。

スキーマとデータは、マニフェストの `schema` と `data` が指すパスのパートから読む（本体仕様 §2.3）。`data` が指すパートがなければ 0 件のデータとして開く。

`contentHash()` は `Host.hash(UTF-8(pack(serialize())))` である。すなわち、`serialize()` の `PartMap` を `pack`（§11、本体仕様 §2.2）で単一ファイル形式の文字列にし、UTF-8（BOM なし）でバイト列に符号化して `Host.hash` に渡した結果を返す。パートの順序・区切り行・`%%` で始まる行のエスケープ・末尾の改行はすべて本体仕様 §2.2 の規則に従い、これとは別の連結形式は定めない。エンジンが文字列をバイト列にしてハッシュするときは、常に UTF-8（BOM なし）で符号化する。UTF-8 で表せない孤立サロゲート（対になっていないサロゲート）は U+FFFD（`EF BF BD`）に置き換える（`TextEncoder` と同じ）。`data.jsonl` では孤立サロゲートをエスケープで書き出す（本体仕様 §11.1）ため、この置き換えは起きない。起きうるのは、JSON でないパート（doc の本文など）に API から孤立サロゲートが渡された場合である。Host がパートをファイルに書き出すときも同じ規則で UTF-8 にし、ファイルのバイト列と `contentHash()` の入力を一致させる。

この定義により、外部変更の検出では次のように比較できる。

- 単一ファイル形式：保存した `.tsheet` ファイルの内容は `pack(serialize())` そのものなので、ディスク上のファイルのバイト列を `Host.hash` に渡した値が、記録した `contentHash()` とそのまま一致する。
- フォルダ形式：Host はディスクから読んだパートを `PartMap` にして `pack` し、UTF-8 で符号化してから `Host.hash` に渡し、記録した値と比べる。

値が一致すれば変更はない。一致しなければ外部変更とみなして `reconcile`（§10）に進む。正規化だけが異なる書き換え（CRLF や BOM の付加、スキーマ JSON の整形など）でも値は変わるが、その場合は `reconcile` が内容の差分なしと判定するため、利用者への影響はない。

`load` は何度でも呼べる。呼ぶたびに状態を置き換える（reconcile の結果を採用する場合など）。

## 5. Op とトランザクション

### 5.1 5 系統

| 系統 | 対象 | 備考 |
|---|---|---|
| `DataOp` | ノードの作成・削除・移動・値・doc 本文 | `set` の `null` は「明示的な空」、`unset` は「未設定に戻す」（本体仕様 §7） |
| `SchemaOp` | 型・フィールド・子ルール・制約・列挙・settings | `renameField` / `renameType` は存在しない（§6.4） |
| `ViewOp` | View 定義の作成・削除・部分更新・置換 | `patch` は JSON Pointer 相当のパスで 1 箇所を更新する |
| `MarksOp` | 手動書式のレコード単位・セル単位の設定 | `null` で削除 |
| `ParamOp` | ルートノードのフィールド値 | `DataOp` の `set` / `unset` と同じ意味論 |

### 5.2 自己完結性

Op は「選択中の行の下」「最後の兄弟の後ろ」のような相対指定を持たない。`create` と `move` の `order` は呼び出し側が `orderBetween(a, b)` で求めて渡し、`create` の `id` は呼び出し側の `Host.ids.newId()` で採番して渡す。これにより、同じ Op の列をどの環境で再生しても同じ結果になり、Undo・スナップショット比較・将来の CRDT 化に共通の基盤ができる。

`orderBetween(a: Order | null, b: Order | null): Order` は、同じ親の下で隣接する 2 つの `order` の間に入る値を返す純粋関数である（本体仕様 §11「order の扱い」。`a` が `null` なら先頭、`b` が `null` なら末尾への挿入。`a < b` なら `a < 結果 < b` がコードポイント順で成り立つ）。エンジンの状態に依存しないため `Engine` のメソッドではなく、tsheet-core の単独エクスポート（契約の `OrderBetween` 型）として提供し、UI は Worker を経由せずメインスレッドで同期に呼ぶ。`id` の採番も同様に `Engine` の責務ではなく、`Host` の責務である（§3）。`a` または `b` が `^[0-9A-Za-z]+$` に合わない（空文字を含む）、`a >= b`（コードポイント順）、または間に入る値が存在しない組（例：`"a0"` と `"a00"`）を渡すのは呼び出し側の誤りであり、実装は例外（`TypeError`）を投げる。E 系の診断にはしない。

### 5.3 トランザクション

`Transaction` は Op の列と呼び出し側が採番した `id`、任意の `label` を持つ。**全体で成功か失敗か（all-or-nothing）** であり、いずれかの Op が拒否（§6.1）されれば何も適用せず、`ok: false` で拒否理由を返す。Undo の単位もトランザクションである。

`preview(tx)` は `apply(tx)` と同じ結果を返すが状態を変えない。破壊的なスキーマ変更や大量の貼り付けの前に、UI が件数や診断を提示するために使う。

## 6. 適用の規則

エンジンは `apply` の開始時に `Host.clock.now()` を 1 回だけ読み、そのトランザクションで書き込むすべての `created` / `updated`（本体仕様 §11.2）にその値を使う。したがって `create` が書く `created` と `updated` は同じ値になり、1 つのトランザクションで変更された複数のレコードの `updated` も同じ値になる。Undo / Redo（`inverse` トランザクションの適用、§6.5）も通常の `apply` であり、その時点で改めて `now()` を読む。

### 6.1 拒否と受理

構造が壊れる Op は拒否し、値の違反は受理して診断で返す（本体仕様「データを壊さない」の原則）。利用者が一時的に違反状態（複製直後の unique 重複など）を経由して編集できるようにするためである。

| 拒否（`ok: false`、エラーコード E 系） | 受理して診断（D 系・V 系） |
|---|---|
| E01 存在しない親・型・フィールド・View | D10 型・format・制約違反 |
| E02 親子の循環（`move` が自分の子孫を親にする） | D11 required の実効値が空 |
| E03 その親の下に置けない型 | D12 unique 違反 |
| E04 `cardinality: "one"` の 2 件目の作成、`required` の子の単独削除 | D13 checks 違反 |
| E05 `onDelete: "restrict"` の ref に参照されているノードの削除 | D14 ref の参照先が存在しない（参照先の削除後に残るのは E05 で防ぐが、外部変更で起こりうる） |
| E06 計算フィールド（rollup / formula）への `set`（`whenNoSource: "input"` の入力可能な状態を除く） | D17 子があるため入力値が無視される |
| E07 予約語・不正な識別子・型名 `Root` の定義 | V 系（View の参照切れは受理し、View を開けない状態として報告） |
| E08 `id` の重複作成、存在しないノードへの操作 | |
| E09 `schemaVersion` 不一致・読み取り専用状態での変更 | |
| E10 doc 以外への `setDoc`、doc への `set` | |

### 6.2 値の正規化

`set` の値は本体仕様 §6 の保存形式に正規化してから格納する（空文字 → `null`、format ごとの表記、decimal の桁数、配列の順序）。正規化できない値（型が違う、パースできない）は **拒否せず** 、文字列のまま保持して D10 を返す。UI は D10 のあるセルを強調表示する。

### 6.3 delete の意味論

- 対象ノードとその **子孫をすべて削除** する。
- 削除範囲のノードを参照する `onDelete: "clear"` の ref について、参照を消す `set` Op を自動生成し、`expanded` に含める。`restrict` の参照が削除範囲の外に 1 つでもあれば E05。
- 削除範囲のノードに紐づく **すべての View の marks（レコード単位・セル単位）** を削除する `MarksOp` を自動生成する。
- doc の本文パートも削除対象とする（`parts` に含めて Host に通知する）。
- `required` かつ `cardinality: "one"` の子は単独では削除できない（親ごと削除する）。

### 6.4 SchemaOp

- **フィールド ID と型名は不変** とする。`renameField` / `renameType` は提供しない。利用者に見せる名称は `label` であり、業務上の ID が必要なら通常のフィールド（`code` など）として定義する。これにより、データ・View・marks・式の書き換えが最も広範囲に及ぶ変更を仕様から排除する。
- `removeType`：その型のノード（子孫を含む）の削除 Op、他の型の `children` からの除去、ref の `target` からの除去、View の列・rules からの除去を自動生成する。
- `removeField`：全ノードの該当値の除去、View の列・sort・filter・rules・marks からの除去、式の参照切れの検出（S07 として拒否）を行う。
- `updateField` で `type` を変える場合：各ノードの値を新しい型へ変換する `set` Op を自動生成する。変換できない値は `null` にせず **元の文字列のまま保持** し（D10）、`report.unconvertibleValues` に列挙する。
- `updateField` で制約を強めた場合：既存データは書き換えず、診断（D10〜D13）が増える。`preview` で件数を確認できる。
- 互換性のない変更（型の削除、フィールドの削除・型変更、子ルールの削除、列挙値の削除）を含むトランザクションは `schemaVersion` を 1 増やし、`dataSchemaVersion` も同時に更新する。それ以外（label、追加、制約の緩和・強化、settings）は変えない。

### 6.5 逆操作（Undo）

`apply` の結果には、同じ状態に戻す `inverse` トランザクションが含まれる。エンジンは自動生成した Op（参照解除、marks 削除、スキーマ変更に伴う書き換え）も含めて逆操作を作る。`delete` の逆は削除したサブツリー・doc・marks の再作成である。逆操作の `id`・`order`・値はすべて元の値を保持する。

履歴（Undo / Redo スタック）は Host が保持する（セッション内。自動保存の後も遡れるようにするため、履歴はファイルに保存せず、エンジンは逆操作の生成だけを担う）。外部変更を取り込んだ後（§10）も履歴は保持し、対象ノードが存在しなくなった Op は `apply` 時に E08 で拒否されるため、Host はそのトランザクションを飛ばして次の履歴に進み、利用者に通知する。

### 6.6 システム項目の書き込み

`apply` は、本体仕様 §11.2 のシステム項目（`created` / `updated` / `createdBy` / `updatedBy`）を次の表に従って書き込む。システム項目は `values` の外にあり、Op で直接は書けない（スキーマにないフィールドへの `set` は E01）。書き込みは Op の副作用であり、`inverse` にも Op としては現れない。

| Op | `created` / `createdBy` | `updated` / `updatedBy` |
|---|---|---|
| `create` | 書く | 書く（`created` と同じ値） |
| `set` / `unset` / `setDoc` | 変えない | 対象ノードに書く |
| `move` | 変えない | 対象ノードに書く。旧親・新親は変えない |
| `delete` | — | 親・祖先は変えない |
| エンジンが自動生成する Op（§6.3 の参照解除、§6.4 のスキーマ変更に伴う値の除去・変換） | 変えない | 書き換えたノードに書く |
| Undo / Redo（`inverse` の適用） | 変えない（`delete` の逆操作で再作成するノードは `create` として書く） | 対象ノードに書く（元の値には戻さない） |
| データの書き換えを伴わない `SchemaOp`・`ViewOp`・`MarksOp`・`ParamOp` | 変えない | 変えない |

- `created` / `updated` の値は `Host.clock.now()`、`createdBy` / `updatedBy` の値は `Host.actor` である（§3）。
- 子の追加・削除・移動は親の `updated` を変えない（ロールアップの再計算は変更ではない。本体仕様 §11.2）。`preview` は状態を変えないので何も書かず、`load` は欠けている項目を補わない。
- `createdBy` / `updatedBy` は、`settings.privacy.recordActors` が `true`（既定）で、かつ `Host.actor` が設定されているときだけ、`created` / `updated` と同時に同じ Op で書く。どちらかを満たさないときは書かず、`updated` を書く Op では既存の `updatedBy` を除去する（`updated` と `updatedBy` が別の変更を指す状態を作らない）。`createdBy` は `create` 以外では変えない。`recordActors: false` のワークブックに残っている識別子は `apply` では触れず、保存時の正規化で除去する（本体仕様 §2.5、D23）。`created` / `updated` は `recordActors` の影響を受けない。

## 7. 計算

### 7.1 実効値

各ノードの各フィールドについて、`stored` → `inherited` → `rollup` / `formula` → `default-input`（`whenNoSource: "input"` の入力値）→ `empty` の順で `source` を決め、`NodeView.effective` に値と由来（継承元 `from`）を返す。UI は `source` を使って継承値・計算値の見た目を変える。

`source: "inherited"` の `from` は **値の出どころ** のノードとする。候補（本体仕様 §8.2）の実効値がそれ自身も継承したものであれば、その `from` を引き継ぐ（例：Task ← Task ← Task では値を保存している Task、System が Device から、Device が Site から継承する場合は Site）。候補の実効値が `null`（明示的な空）の場合も `inherited` とし、`null` を保存しているノードを `from` にする。ルートのフィールド（`params`）から継承した場合は、ルートがノード ID を持たないので `from` を付けない。候補が見つからない場合と、候補の実効値が空の場合は `empty` とし、`from` を付けない。

### 7.2 再計算

MVP は **全体再計算＋メモ化** とする。`apply` のたびに、依存グラフ（本体仕様 §8.4）上でトポロジカル順に評価し直し、前回の結果と比較して `ChangeSet.effective` を作る。静的な依存グラフは S08 の循環検出に必要なので常に保持する。差分再計算への切り替えは内部実装の変更にとどめ、API は変えない。

### 7.3 変更通知

`ChangeSet` は 2 段で返す。`records`（保存形式が変わったもの）は Undo・reconcile・保存の要否判定に、`effective`（実効値が変わったセル）は再描画に使う。Worker からは `apply` の戻り値に加えて `changes` イベントでも通知する。表示中の射影の更新は、UI が `project()` を再度呼ぶ（`ProjectionOptions.range` で表示範囲だけを取る）。

## 8. 問い合わせと射影

`project(view, opts)` は View 仕様の処理順序（`tree.types` → `filter` → `sort` → 書式）を適用し、`Projection` を返す。

- `rows` は表示順で、折りたたみは反映しない。折りたたみは個人状態なので、UI が `opts.collapsed` に渡すと、その子孫を除いた行だけを返す。
- `cells` のキーは列の `field`（`$title` などの特殊列、計算列の `$expr:<id>` を含む）、crosstab では列のキー値、行合計は `$rowTotal`。計算列（View 仕様 §6.4）は `Projection.columns` の `kind` が `"computed"` で、セルの `source` は `"formula"`（評価されない行・空の結果は `"empty"`）、`editable` は常に `false`。
- `CellView.editable` は、計算フィールド・継承のみ・読み取り専用列・crosstab の 2 件以上のセル・View の `readOnly` をすべて考慮した最終判定である。UI は独自に判定しない。
- `CellView.style` は marks と rules を View 仕様 §8.3 の順で合成した結果である。
- crosstab の空セルへの入力は、UI が `create`（`parent` = 行、`key` = 列の値、`value` = 入力値）を組み立てて `apply` する。エンジンはそのために `Projection.columns` にキー値を返す。

`search` は簡易検索（タイトル・文字列フィールドの部分一致、任意の式）で、フィルタ入力の補助やジャンプに使う。

## 9. 式 API と入力ガード

`parseExpr` は構文・参照・型（本体仕様 §10.4）を検証して `ExprInfo`（結果型、参照するフィールド、使用関数）を返す。`resultType` は `number`・`decimal`・`string`・`boolean`・`date`・`datetime`・`blank`（`BLANK` だけの式）のいずれかで、参照と関数は重複を除きコードポイント順に並べる。rules・checks・filter・formula・View の計算列（`purpose: "column"`）を UI で編集するときの即時検証に使う。`evaluate` は任意のノードを文脈に式を評価し、数式バーのプレビューや検証ルールの試験に使う。

式は副作用も I/O も持たない宣言的な言語であり、外部へのアクセス経路はない。したがってリスクは **サービス拒否（過大な計算）** に限られる。エンジンは、UI から渡された式にも、ファイルから読み込んだ式（他者が作ったワークブック）にも、同じ制限を課す。

| 制限（`ExprLimits`） | 既定 |
|---|---|
| 式の長さ | 4,096 文字 |
| 構文木の深さ | 64 |
| 1 回の評価の演算ステップ数 | 100,000 |
| 正規表現のパターン長 | 512 文字（`pattern`・`REGEXMATCH`） |
| 文字列演算の結果長 | 65,536 文字 |

「式の長さ」は UTF-16 コード単位で数える。「構文木の深さ」は根を 1、リテラル・参照・引数なしの関数呼び出しを 1 とし、括弧・引数付きの関数呼び出し・単項マイナス・二項演算は中身より 1 深い（左結合の連鎖 `1+1+…` は長さに比例して深くなる）。いずれも超過は構文エラーとして扱い、E20（評価時の制限）とは区別する。

制限を超えた場合は評価を打ち切り、結果を空として D10 相当の診断（`E20`）を返す。正規表現は ECMAScript（ES2022）の構文に限定し、バックトラックの爆発を避けるため、ネストした量指定子（`(a+)+` など）を拒否する（本体仕様 §10.2「正規表現の制約」）。`REGEXMATCH` のパターンと `flags` が文字列リテラルなら `parseExpr` が検査して S07 とする。リテラルでない場合（フィールドの値など）は評価時に同じ制約で検査し、違反すれば結果を空として `E20` を返す。`evaluate` は `adhoc` 目的として扱い、結果を保存せず、状態を変えない。

## 10. reconcile（3 方向マージ）

### 10.1 入力と出力

`reconcile(base, disk, { unsaved })` は、「最後に読み込んだ／保存した内容（base）」「現在のエンジン状態（local）」「ディスク上の新しい内容（disk）」を比較し、マージ結果 `merged`・衝突一覧・変更差分を返す。状態は変えない。Host は、衝突がなければ `load(merged)` で採用し、衝突があれば UI に解決を求めて `resolve()` を呼ぶ。同じ関数を Git マージドライバー（CLI `merge`）で使う。CLI では未解決の衝突があれば終了コード 1 でファイルを書き換えない。

### 10.2 データの規則（レコード単位 → フィールド単位）

| base / local / disk の状態 | 結果 |
|---|---|
| 片方だけが変更（作成・削除・移動・値） | その変更を採用 |
| 両方が同じ値に変更、両方が削除 | 採用 |
| 同じフィールドを異なる値に変更 | 衝突 `field` |
| 片方が削除、片方が同じノード（または子孫）を編集 | 衝突 `deleteEdit` |
| 両方が `move` し、合成すると循環する | 衝突 `moveCycle` |
| 両方が `move`（循環しない） | disk を採用し、`notes` で通知 |
| 両方が同じ親の下で `order` を変更 | disk を採用し、`notes` で通知（並び順は破壊的でない） |
| doc 本文を両方が変更 | 衝突 `doc`（行単位の自動マージは v0.1 では行わない） |
| 一方が `set`、他方が `unset` | 衝突 `field`（`undefined` を値として扱う） |

「未設定」と `null` は区別して比較する。比較は保存形式の値で行い、実効値は使わない。

システム項目（`created` / `updated` / `createdBy` / `updatedBy`。本体仕様 §11.2）は上の表の対象外で、衝突にしない。両側に残るレコードについて、`created` は local と disk の小さい方、`updated` は大きい方を採る（RFC 3339 の UTC 固定表記なので、コードポイント順の比較が時刻順と一致する）。`createdBy` / `updatedBy` は、それぞれ `created` / `updated` の値を採った側の値に従う（その側に無ければ書かない）。片方にだけある項目はその値を採る。この規則は他のフィールドが衝突しているレコードにも適用し、`resolve()` で local / disk を選んでも変えない（解決のトランザクション自体による `updated` の書き込みは §6.6 に従う）。

### 10.3 View・marks・params

View 定義は JSON のキー単位（`columns` は `field` をキー、`rules` は `id` をキー、その他はパス）、marks はレコード ID・フィールド ID をキーとして同じ規則でマージする。params はデータのフィールドと同じ規則に従う。

### 10.4 スキーマの外部変更

スキーマはフィールド単位のマージが意味を持たないため、**disk のスキーマを正とし、local の未保存トランザクション（`unsaved`）を disk の状態に対して順に再適用する**。各トランザクションは通常の規則（§6.1）で受理または拒否され、結果は `schemaReplay` に返る。拒否されたのは、削除された型・フィールドへの操作など、新しいスキーマでは成立しない変更である。これにより、外部でスキーマが変わっても、成立する未保存の編集は失われない。

再適用のために、Host は「最後の保存以降に適用したトランザクション」を保持しておく必要がある（Undo 履歴と同じものを使える）。

### 10.5 解決

`resolve(resolutions)` は各衝突について `local` / `disk` のいずれか、または `field` 衝突には任意の値を指定する。すべての衝突が解決されるまで、Host は保存を止める（本体仕様 D22 と同じ扱い）。解決は通常のトランザクションとして適用され、Undo できる。

## 11. 差分と形式変換

- `diff(a, b)` は 2 つの `PartMap` をレコード単位で比較し、作成・削除・移動・更新の一覧と変わったパートを返す。スナップショットの比較・復元、CLI の `diff` コマンドに使う。
- `pack` / `unpack` は本体仕様 §2.2 の変換で、`load` 不要の純粋関数である。
- `unpack` は `UnpackResult`（`parts` と `diagnostics`）を返す。構造不正（D21）があっても失敗や例外にはせず、解析できた範囲のパートを `parts` に、D21 を `diagnostics` に入れて返す（途切れたファイルでは最後の途切れたパートまで含める。不正なパートパスのパートの内容、解釈できない区切り行、最初の `%%part` より前と `%%end` より後ろの内容は読み飛ばす。重複したパートは最初のものを残す）。各 D21 は `detail.reason` で原因を、`at.line`（単一ファイル内の 1 始まりの行番号）と `at.part` で位置を示す。Host はこの結果を `load` に渡し、ワークブックを読み取り専用で開く（§4）。

## 12. Worker メッセージ

| 種別 | 形式 |
|---|---|
| 要求 | `{ id, method, params }`。`method` は `Engine` のメソッド名、`params` は引数の配列。`Engine` のメソッドはすべて `Promise` を返すので、すべての要求を同じ形式で扱える |
| 応答 | `{ id, result }` または `{ id, error: { code, message, data } }`。`error` はエンジン内部エラー（例外相当）にのみ使い、拒否や衝突は `result` の `Result` 型で返す |
| イベント | `changes`（`apply` / `resolve` 後）、`diagnostics`（診断の増減）、`progress`（`load` や大規模な `apply` の進捗） |

要求は到着順に直列で処理する。`project` のような読み取りも `apply` と同じキューに入るため、UI は「apply の応答を待ってから project を呼ぶ」だけで整合が取れる。大きな `PartMap` の受け渡しは、Worker の構造化クローンのコストを避けるため、文字列は `Transferable`（`ArrayBuffer`）で渡してよい。

`orderBetween` と `id` の採番はメッセージにならない。`orderBetween` は tsheet-core の単独エクスポート（§5.2）を UI がメインスレッドで直接呼び、`id` は UI 側の `Host.ids.newId()` から取る。Op を組み立てる時点で Worker との往復が不要になるため、入力のたびに応答を待つ必要がない。

## 13. エラーコード（E 系）

| コード | 内容 |
|---|---|
| E01〜E10 | §6.1 の拒否理由 |
| E11 | トランザクションの `id` が重複している（二重送信） |
| E12 | `resolve` に未知の衝突、または衝突が残っている状態での保存要求 |
| E13 | `load` されていない状態でのメソッド呼び出し |
| E20 | 式の評価が制限（§9）を超えた |
| E21 | 内部不整合（バグ）。`error` として返す唯一の種類 |

## 14. バージョニングと決定性の保証

- エンジンのパッケージは semver で管理し、`version()` で `{ engine, spec }` を返す（他のメソッドと同じく `Promise`）。API の破壊的変更はメジャーバージョンで示す。仕様の `specVersion` とは独立に進める。
- 型定義から JSON Schema（Op・Transaction・Message 用）を生成し、CLI の入力検証と MCP サーバーのスキーマに使う。
- CI では、Node.js とブラウザ（Vitest ブラウザモード）の両方で同じ `PartMap` を `load` → `serialize` し、`contentHash()`（§4 の正規形による SHA-256 の小文字 16 進）が両環境で一致し、かつ期待値と一致することを確認する（ゴールデンテスト）。トランザクションの適用と `inverse` の適用で元に戻ることも同様に検証する。

## 15. MVP の対象外

差分再計算、doc 本文の行単位マージ、CRDT による操作ログの同期（Op の形式は互換を保つ）、権限、複数ワークブックをまたぐ参照、非同期のストリーミング応答（大規模な `project` の分割配信）。
