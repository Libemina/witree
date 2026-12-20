# tsheet形式 仕様 v0.1（スキーマ・データ・ファイル形式）

ステータス：ドラフト（MVP 対象） / 作成日：2026-09-16 / 改訂：2026-09-17

tsheet は、階層構造を持つデータをスキーマ・View 定義・データに分けてテキストで保持する、ベンダー中立のワークブック形式である。参照実装は Witree（デスクトップ／Web アプリと CLI）だが、本仕様は特定の実装に依存しない。名称は常に小文字の `tsheet` と表記する。

## 1. 概要

本書は、ワークブックを構成するファイルのうち **スキーマ JSON（`schema.json`）** の仕様と、スキーマに従う **データ JSONL（`data.jsonl`）** のレコード形式を定める。View 定義 JSON（列順・列幅・表示モードなど）は別紙で定義し、本書では参照関係のみを扱う。

構造検証用の JSON Schema（Draft 2020-12）として `meta/schema.v0.1.json`（スキーマ用、`$id: urn:tsheet:meta:schema:0.1`）と `meta/record.v0.1.json`（データ 1 行用、`$id: urn:tsheet:meta:record:0.1`）を併せて提供する。参照解決・型整合・循環といった JSON Schema で表現できない検証は、§12 の意味検証（S 系・D 系診断）で行う。

| 設計原則 | 内容 |
|---|---|
| 階層はデータ | 親子関係は `parent` 参照で持ち、インデントなどの見た目に依存しない |
| 意味と表示の分離 | スキーマは意味（型・制約・計算）のみを持つ。表示は View 定義に置く |
| 計算は宣言 | 集計・継承・式はフィールド定義に宣言し、計算結果はデータに保存しない |
| テキストで安定 | 同じ内容は常に同じバイト列に正規化し、Git の差分が意味のある変更だけを示すようにする |
| データを壊さない | スキーマに合わない値も削除せずに保持し、診断で知らせる |

## 2. ワークブックのファイル構成

ワークブックは **フォルダ形式** と **単一ファイル形式** の 2 つの物理形式を持つ。どちらも同じ論理構成（パートの集合）を表し、相互に無損失で変換できる（§2.2）。実装は両方を開けなければならない。

### 2.1 フォルダ形式

```
my-params/                    ワークブック（1 ディレクトリ）
├─ workbook.json              マニフェスト
├─ schema.json                スキーマ（本書 §3〜§10）
├─ data.jsonl                 データ（本書 §11）
├─ views/
│  ├─ default.view.json       View 定義（別紙：列・幅・ソート・フィルタ・条件付き書式）
│  └─ default.marks.json      手動書式（別紙：レコード単位・セル単位の書式と行高）
└─ docs/                      doc 型フィールドの本文
   └─ <recordId>/<fieldId>.md
```

フォルダ形式は `workbook.json` の存在で識別する。展開・折りたたみ状態、選択範囲、ウィンドウ配置などの **個人状態はワークブックに含めない**。アプリのローカル領域に保存するか、ワークブック内に置く場合は `.tsheet-local/` とし、`.gitignore` の対象とする。

### 2.2 単一ファイル形式（`.tsheet`）

フォルダ形式の全パートを 1 つのテキストファイルに連結した形式で、拡張子は `.tsheet` とする。Excel のように 1 ファイルとして受け渡しでき、かつ圧縮しないため Git で行単位の差分が取れる。

```
%%tsheet 0.1
%%part workbook.json
{
  "specVersion": "0.1",
  ...
}
%%part schema.json
{ ... }
%%part views/default.view.json
{ ... }
%%part views/default.marks.json
{ ... }
%%part data.jsonl
{"id":"413a…","type":"Device","parent":"dd2e…","order":"a0","values":{…}}
%%part docs/413a…/notes.md
# 備考
本文…
%%end
```

規則：

1. 文字コードは UTF-8（BOM なし）、改行は LF。読み込み時は CRLF と BOM を受理し、書き出し時は常に LF・BOM なしに正規化する。
2. 1 行目は `%%tsheet <specVersion>`。`<specVersion>` が対応するバージョンと一致しないファイルは D21 とする。最終行は `%%end` とし、これがないファイルは途中で途切れたものとして扱う（D21）。
3. 各パートは `%%part <path>` 行で始まり、次の `%%part` または `%%end` の直前までを内容とする。`<path>` はフォルダ形式での相対パス（`/` 区切り）で、`..` を含んではならない。規則 4 の順序に位置づけられないパスは不正なパートパス（D21）とする。内容の末尾の改行はパート区切り行の直前の改行 1 つとし、パート本体の末尾改行として扱う。
4. パートの順序は固定する：`workbook.json` → `schema.json` → `views/` 配下（パスのコードポイント順）→ `data.jsonl` → `docs/` 配下（パスのコードポイント順）。同じ内容は常に同じバイト列になる。
5. パート内容の行が `%%` で始まる場合（Markdown 本文でのみ起こりうる）、書き出し時に行頭へ `%` を 1 つ追加し、読み込み時に `%%%` 以上で始まる行から `%` を 1 つ除去する。
6. 保存は一時ファイルに書いてから置き換える（アトミック保存）。

`pack`（フォルダ → 単一ファイル）と `unpack`（単一ファイル → フォルダ）は、正規化済みの入力に対して往復で同一のバイト列を返さなければならない。

構造が不正な場合（D21）も、`unpack` は解析できる範囲までパートに展開し、不正な行や範囲外の内容は読み飛ばす。エンジンはそのパートでワークブックを読み取り専用で開く（エンジン API 仕様 §4、§11）。

Git では次の設定を推奨する。差分の見出しに変更されたパートが表示される。

```
# .gitattributes
*.tsheet text eol=lf diff=tsheet
*.jsonl  text eol=lf
```
```
# 各自の git config
git config diff.tsheet.xfuncname '^%%part .*$'
```

単一ファイル形式の実用上の目安は 20 MB 程度までとし、これを超える場合はフォルダ形式（将来はデータの分割、§15）を用いる。

### 2.3 マニフェスト

`workbook.json` の例（単一ファイル形式でも同じ内容をパートとして持つ）：

```json
{
  "specVersion": "0.1",
  "settings": { "fiscalYearStart": 4 },
  "params": { "fiscalYear": 2026, "currentMonth": "2026-09" },
  "schema": "schema.json",
  "data": "data.jsonl",
  "views": ["views/default.view.json"],
  "marks": ["views/default.marks.json"],
  "docsDir": "docs",
  "dataSchemaVersion": 1
}
```

| キー | 必須 | 内容 |
|---|---|---|
| `specVersion` | ○ | 本仕様のバージョン。v0.1 では `"0.1"` |
| `schema` | ○ | スキーマファイルの相対パス |
| `data` | ○ | データファイルの相対パス |
| `views` | ○ | View 定義ファイルの相対パス配列（空配列可）。詳細は View 定義仕様 |
| `marks` | | 手動書式ファイルの相対パス配列。詳細は View 定義仕様 |
| `docsDir` | ○ | doc 型の本文を置くディレクトリ |
| `dataSchemaVersion` | ○ | データが準拠している `schema.json` の `schemaVersion`（§13） |
| `settings` | | エンジンが解釈するワークブック設定（§2.4） |
| `params` | | ルートノードのフィールド値（§3.1）。キーは `root.fields` のフィールド ID |

マニフェストの構造検証用に `meta/workbook.v0.1.json`（`urn:tsheet:meta:workbook:0.1`）を提供する。

エンジンは、`schema` と `data` が指すパスのパートをスキーマとデータとして読む。必須のパートがない場合は次のように扱う（§12）。

- `workbook.json` がない：D24。ワークブックを開けない。
- `schema` が指すパートがない：S14。データは読み取り専用で開く。
- `data` が指すパートがない：0 件のデータとして開く（新規のワークブックと同じ）。

### 2.4 settings（ワークブック設定）

利用者が定義する値（§3.1 の `params`）と異なり、エンジンの動作を決める固定の項目である。

| キー | 既定 | 内容 |
|---|---|---|
| `fiscalYearStart` | `1` | 会計年度の開始月（1〜12）。`FORMAT` の `FY`・`Q` トークン、View の四半期・年度単位の列生成が参照する |
| `fiscalYearLabel` | `"start"` | `FY` の年号を開始年（`start`）と終了年（`end`）のどちらで表すか（4 月始まりの 2026 年度は、`start` なら FY2026、`end` なら FY2027） |
| `weekStart` | `"mon"` | 週の開始曜日 |
| `timezone` | ホストの値 | `TODAY()` の基準となる IANA タイムゾーン名。指定した場合はホストの値より優先する |
| `privacy.recordActors` | `true` | 作成者・最終更新者（`createdBy` / `updatedBy`）を記録するか（§2.5） |

### 2.5 個人情報を記録しない設定（`privacy`）

Office の「保存時にファイルのプロパティから個人情報を削除する」に相当する設定を、ワークブック単位で持つ。利用者の識別子はワークブックとともに移動する情報なので、アプリの環境設定ではなくマニフェストの `settings` に置く。ワークブックを受け取った側の環境が異なっても、設定は保たれる。

```json
"settings": { "privacy": { "recordActors": false } }
```

| 値 | 動作 |
|---|---|
| `true`（既定） | `create` と変更のたびに、Host から与えられた識別子（`Host.actor`）を `createdBy` / `updatedBy` に書く。識別子が未設定なら書かない |
| `false` | 識別子を一切書かない。読み込んだレコードに `createdBy` / `updatedBy` が残っていれば、正規化（§11.1）の一部として **保存時に除去** する（読み込み時に D23 で通知） |

- `created` / `updated`（日時）はこの設定の対象外である。日時は個人を特定しないため、履歴や順序の用途で残す。
- `false` から `true` に戻しても、除去済みの値は復元されない。
- ロックファイル（ワークブックの外、Git 対象外）に書く利用者名はこの設定の対象外だが、`false` のワークブックではロックファイルにも識別子を書かず、ホスト名とプロセス ID だけを記録することを推奨する。
- 既定を `true` にするのは、共同編集で「誰が変えたか」を後から辿れることの価値が大きいためである。外部に配布するワークブックでは `false` にするか、CLI の `fmt --strip-actors` で識別子を除いた複製を作る。

## 3. スキーマのトップレベル

| キー | 必須 | 型 | 内容 |
|---|---|---|---|
| `$schema` | | string | エディタ補完用のメタスキーマへの参照 |
| `specVersion` | ○ | `"0.1"` | 本仕様のバージョン |
| `schemaVersion` | ○ | 整数 ≥ 1 | このスキーマの改訂番号。ID の変更など互換性のない変更で増やす |
| `id` | | 識別子 | スキーマの識別子 |
| `title` / `description` | | string | 表示用 |
| `enums` | | object | 共有の列挙定義。キーが列挙 ID、値が列挙値の配列（§6.4） |
| `root` | ○ | object | ルートノードの定義。`children`（ルート直下に置ける型、§5）と `fields`（ワークブック全体の設定値、§3.1） |
| `types` | ○ | object | 型定義。キーが型名、値が型定義（§4） |

### 3.1 ルートノードのフィールド（`root.fields` と `params`）

ワークブック全体で 1 つだけ持つ値（会計年度、当月、共通設定など）は、ルートノードのフィールドとして定義する。定義は `schema.json` の `root.fields`（§6 のフィールド定義と同じ形式）、値は `workbook.json` の `params` に置く。

```json
"root": {
  "fields": {
    "fiscalYear":   { "type": "number", "integer": true, "required": true },
    "currentMonth": { "type": "string", "pattern": "^[0-9]{4}-(0[1-9]|1[0-2])$" },
    "grandTotal":   { "type": "decimal", "scale": 0, "rollup": { "sourceType": "Entry", "sourceField": "amount", "fn": "sum", "depth": "descendants" } }
  },
  "children": { "Category": { "cardinality": "many" } }
}
```

- 式からは `root.fieldId` で参照する（§10.1）。どの型のノードからでも参照できる。
- `rollup` はワークブック全体（ルートの全子孫）を対象に集計する。`formula` も使える。`inherit` は指定できない（S13）。
- `inherit` の解決（§8.2）では、祖先をたどって候補が見つからない場合、`root.fields` に同じ ID・同じ型のフィールドがあればその実効値を採用する。`fromType` に `"Root"` を指定すると、ルートだけを候補にする。
- `params` の値は §7 の意味論（未設定と `null` の区別）と §6 の保存形式に従い、`data.jsonl` と同じ検証（D10・D11）を受ける。
- MVP ではルートノードを `data.jsonl` のレコードとしては持たない。将来ルートをレコード化する場合も、`params` の内容をそのまま移せる形にしている。

**識別子の規則。** フィールド ID・列挙 ID・チェック ID は `^[a-z][A-Za-z0-9_]{0,63}$`（lowerCamelCase 推奨）、型名は `^[A-Z][A-Za-z0-9_]{0,63}$`（UpperCamelCase）とする。`parent` と `root` は式言語の予約語のため、フィールド ID に使えない。型名 `Root` はルートノードを指す予約名で、`types` に定義できない。ID はデータと View から参照される不変の識別子であり、画面上の名称を変えたい場合は `label` を変更する。先頭を英字に限定しているのは、JavaScript のオブジェクトで整数に見えるキーだけが先頭に並べ替えられる挙動を避け、キーの記述順を保つためでもある。

## 4. 型定義

型は「ノードの種類」であり、階層の各段で持つ項目の違いを表す。

| キー | 必須 | 内容 |
|---|---|---|
| `label` | | 型の表示名。省略時は型名 |
| `description` | | 説明 |
| `titleTemplate` | | ツリーや参照表示に使うノード名のテンプレート。`{fieldId}` を値で置換する（計算フィールドも可、空値は空文字）。`{fieldId:pattern}` で `FORMAT` と同じ書式を指定できる（例 `{period:M月}`）。省略時は最初の string フィールドの値、それもなければ「型の表示名＋ID の先頭 8 文字」。置換の詳細は下記 |
| `fields` | ○ | フィールド定義。キーがフィールド ID。**記述順が既定の列順** になる（View で上書き可）。空オブジェクト可 |
| `children` | | この型の下に置ける型（§5）。省略時は葉となる型 |
| `maxDepth` | | 同じ型が連続して入れ子になる段数の上限。自己再帰する型（例：Task の下に Task）でのみ意味を持つ |
| `unique` | | 一意制約の配列（§9.1） |
| `checks` | | 検証ルールの配列（§9.2） |

**`titleTemplate` の置換。** タイトルは次のとおり決める。

- `{fieldId}` は、そのフィールドの実効値（継承値・計算結果を含む）で置き換える。string・date・datetime・decimal は保存値の文字列そのもの、number は JSON の最短表現、boolean は `TRUE` / `FALSE`（いずれも `&` の文字列化と同じ。§10.3）、enum は `value`、ref は参照先の `id` とする（ラベルや参照先のタイトルはたどらない）。`multiple` の値は要素を並び順のまま `", "`（カンマと半角スペース）でつなぐ。
- `{fieldId:pattern}` は `FORMAT(fieldId, pattern)` と同じ規則で文字列にする。書式化できない場合（date・datetime・`YYYY-MM` 形式の string 以外、使えないトークン）は空文字とする。`pattern` には `}` を書けない。
- 型に存在しないフィールドを指す `{fieldId}` は空文字に置き換える。フィールド ID の形（§3.1 の識別子の規則）でない `{…}` と、閉じていない `{` は文字のまま出力する。置換の結果が空文字になっても、省略時の既定には切り替えない。
- 省略時の既定は、宣言順で最初の string フィールド（計算フィールドを含む）の実効値とする。その値が空の場合と、string フィールドが無い場合は、型の表示名（`label`。省略時は型名）・半角スペース・ID の先頭 8 文字をつないだもの（例 `Device 413a04d8`）とする。

## 5. 子ルールと多重度

`root.children` と各型の `children` は、型名から子ルールへのマップである。

```json
"children": {
  "System":    { "cardinality": "one", "required": true },
  "Interface": { "cardinality": "many" }
}
```

| `cardinality` | 件数 | `required: true` の意味 | UI の既定表示 |
|---|---|---|---|
| `one` | 親 1 つにつき 0〜1 件 | 親の作成時に自動生成し、単独では削除できない | 縦の Key-Value（プロパティ表示） |
| `many` | 0 件以上 | 1 件以上必要（自動生成はせず、検証のみ） | 表 |

同じ型を複数の親型の子として宣言してよい。型が自分自身を子に持つ再帰も許可する（WBS の Task など）。子ルールの記述順は、UI で型ごとにまとめて表示する場合の既定の並び順になる。

## 6. フィールド定義

### 6.1 共通属性

| キー | 内容 |
|---|---|
| `type` | 必須。フィールド型（§6.2） |
| `label` / `description` | 表示名と説明 |
| `required` | 必須入力。**継承を解決した後の実効値** で判定する（§7） |
| `default` | ノード作成時に **レコードへ書き込む** 初期値。読み込み時に補う仮想的な既定値ではない。スキーマの既定値を後から変えても、既存データの意味が変わらないようにするためである |
| `rollup` | 子→親の集計（§8.1） |
| `inherit` | 親→子の継承（§8.2） |
| `formula` | 同一ノード（と親）の値からの計算（§8.3）。`required` / `default` と併用不可 |

`rollup` / `inherit` / `formula` は同時に 1 つまでしか指定できない。

### 6.2 フィールド型

| `type` | 保存形式 | 追加属性 |
|---|---|---|
| `string` | JSON 文字列 | `format`, `pattern`, `patternFlags`, `minLength`, `maxLength`, `multiline` |
| `number` | JSON 数値（NaN・Infinity 不可） | `integer`, `min`, `max`, `unit` |
| `decimal` | 10 進文字列（例 `"1234.50"`、`scale` 桁に正規化） | `scale`（必須）, `min`, `max`（いずれも 10 進文字列）, `unit` |
| `boolean` | `true` / `false` | なし |
| `date` | `"YYYY-MM-DD"` | `min`, `max` |
| `datetime` | RFC 3339、オフセット必須（例 `"2026-09-16T10:00:00+09:00"`） | `min`, `max` |
| `enum` | 列挙値の `value`。`multiple` の場合は配列（定義順に正規化） | `values` または `enumRef`（いずれか一方）, `multiple` |
| `ref` | 参照先レコードの `id`。`multiple` の場合は配列（id 昇順に正規化） | `target`（必須）, `multiple`, `onDelete` |
| `doc` | ワークブックルートからの相対パス（例 `"docs/<id>/notes.md"`） | なし |

`string` の値は Unicode の文字列でなければならない。対になっていないサロゲート（孤立サロゲート）を含む値は D10 とする。値は書き換えずに保持し、保存時はエスケープで書き出す（§11.1）。

`min` / `max` は値が範囲に収まらなければならない下限と上限で、いずれも境界の値を含む。date / datetime の `min` / `max` は、そのフィールドの保存形式で書く。保存形式でない場合と、`min` が `max` より大きい場合（number / decimal / date / datetime のいずれも）は S09 とする。

`date` の値どうしはコードポイント順に比べる（`YYYY-MM-DD` 形式なので日付順と一致する）。`datetime` の値どうしの比較（`min` / `max` の検査、式の比較演算子・`MIN` / `MAX`（§10）、rollup の `min` / `max`（§8.1）、View の `sort`）は、次の規則で行う。

- オフセットを差し引いて UTC に換算した時刻の順に比べる。表記が異なっても同じ時刻を表す値は等しい（例 `"2026-09-16T10:00:00+09:00"` と `"2026-09-16T01:00:00Z"`）。オフセット `-00:00` は `Z` と同じに扱う。
- 小数秒は桁数を制限せず、10 進の値として比べる。末尾の 0 は値を変えない（`"…T10:00:00.5Z"` と `"…T10:00:00.500Z"` は等しい）。
- 秒の `60`（うるう秒）は、うるう秒の表を持たずにどの分でも受理する。その分の `59` 秒台より後、次の分の `00` 秒より前の時刻として扱い、他のどの値とも等しくならない。
- 比較のために値を書き換えることはない。

`pattern` は値が全体一致しなければならない正規表現、`patternFlags` はそのフラグ（`i`・`s`・`u` の組み合わせ。省略時はフラグなし）である。いずれも §10.2 の「正規表現の制約」に従い、違反は S15 とする。

`unit` は表示と式の型推論の補助であり、単位換算は行わない。金額など誤差が許されない値には `decimal` を使う。

### 6.3 string の format

| `format` | 受理する値 | 保存時の正規化 |
|---|---|---|
| `hostname` | RFC 1123 のホスト名（単一ラベル可） | 小文字化 |
| `fqdn` | ドット区切りの完全修飾ドメイン名 | 小文字化、末尾のドットを除去 |
| `host` | `hostname`・IPv4・IPv6 のいずれか | 各形式に従う |
| `ipv4` | ドット 10 進表記 | 先頭ゼロの除去 |
| `ipv6` | RFC 4291 表記 | RFC 5952 の圧縮・小文字表記 |
| `cidr` | IPv4/IPv6 のネットワークアドレス＋プレフィックス長 | 上記に準ずる。ホスト部が 0 でない場合は D10 |
| `mac` | 区切り文字 `:` `-` `.` の各表記 | `aa:bb:cc:dd:ee:ff` 形式 |
| `email` / `uri` | 一般的な形式 | なし |

### 6.4 列挙値

```json
"values": [
  { "value": "access", "label": "アクセス" },
  { "value": "trunk",  "label": "トランク", "deprecated": false }
]
```

データには `value` を保存し、`label` は表示にのみ使う。`deprecated: true` の値は新たに選択できないが、既存データ上の値としては有効である。同じ集合を複数のフィールドで使う場合は、トップレベルの `enums` に定義して `enumRef` で参照する。

### 6.5 ref と doc

`ref` の `target` は参照できる型名の配列である。`onDelete` は参照先が削除されたときの扱いで、`restrict`（既定。参照されているレコードは削除できない）または `clear`（単一参照は `null`、複数参照は配列から除去）を指定する。

`doc` の本文ファイルはエンジンが `docsDir/<recordId>/<fieldId>.md` に作成・管理する。値のパスは `docsDir` 配下に限られ、`..` を含んではならない。長文をレコードの外に出すことで、JSONL の各行を短く保ち、本文の差分も Markdown として読めるようにする。

## 7. 値の意味論：「未設定」と「明示的な空」

`values` にキーが **存在しない** 状態と、値が **`null`** の状態を区別する。

| 状態 | レコード上の表現 | 継承（§8.2） | `required` の判定 |
|---|---|---|---|
| 未設定 | キーなし | 祖先から継承する | 継承後の値で判定 |
| 明示的な空 | `null` | 継承しない（遮断する） | 違反 |
| 値あり | 値 | 継承しない（上書き） | 適合 |

string の空文字 `""` は保存時に `null` へ正規化する。UI では「未設定に戻す（継承値に戻す）」と「空にする（継承も止める）」を別の操作として提供する。継承が有効なフィールドでは Delete キーを「未設定に戻す」に割り当てることを推奨する。

## 8. 計算フィールド

### 8.1 rollup（子 → 親の集計）

```json
"effort": {
  "type": "number",
  "rollup": {
    "sourceType": "Task",
    "sourceField": "effort",
    "fn": "sum",
    "depth": "children",
    "where": "status <> \"cancelled\"",
    "whenNoSource": "input"
  }
}
```

| キー | 必須 | 内容 |
|---|---|---|
| `sourceType` | ○ | 集計対象の型 |
| `sourceField` | `count` 以外で ○ | 集計対象のフィールド（`count` では指定不可） |
| `fn` | ○ | 集計関数（下表） |
| `weight` | `wavg` で ○ | 重みに使う `sourceType` のフィールド（`wavg` 以外では指定不可） |
| `depth` | | `children`（既定。直接の子のみ）または `descendants`（すべての子孫。途中に別の型を挟んでよい） |
| `where` | | 対象ノードを絞り込む式。対象ノードを文脈として評価する |
| `whenNoSource` | | 対象ノードが 0 件のときの扱い（後述） |

| `fn` | 対象フィールドの型 | 結果の型 |
|---|---|---|
| `sum` | number / decimal | 対象と同じ |
| `count` | なし | number（整数） |
| `countDistinct` | 任意（空値は数えない） | number（整数） |
| `min` / `max` | number / decimal / date / datetime | 対象と同じ |
| `avg` | number / decimal | 対象と同じ（decimal はフィールドの `scale` に四捨五入） |
| `wavg` | number / decimal（`weight` も同様） | 対象と同じ |
| `any` / `all` | boolean | boolean |

集計では空値を無視する。対象ノードが 1 件以上あってもすべて空値の場合、結果は空になる（`count` を除く）。`wavg` は、値と重みの両方が空でないノードだけを使い、重みの合計が 0 の場合は空になる。

`whenNoSource` は、範囲内に `sourceType` のノードが 1 件もない場合の扱いを決める。件数は `where` を適用する **前** に数える。

| 値 | 動作 |
|---|---|
| `empty` | 空（`count` 以外の既定） |
| `zero` | 0（`count` の既定） |
| `input` | そのノードではフィールドを入力可能にし、入力値を採用する |

`input` は WBS の「末端のタスクでは工数を入力し、親では子の合計を表示する」振る舞いを実現する。末端で入力した値はレコードに保存される。そのノードに子が追加されると入力値は **無視される** が、削除はしない（D17 で通知）。子がすべて削除されると、再び入力値が有効になる。

型が自分自身を集計する場合（Task.effort が子の Task.effort を合計するなど）は、子の **実効値**（子自身の集計結果または入力値）を使うため、多段の階層でも下から順に集計される。

### 8.2 inherit（親 → 子の継承）

```json
"ntp": { "type": "string", "format": "host", "inherit": { "fromType": "Site", "field": "ntp" } }
```

`inherit` には `true` または `{ "fromType"?, "field"? }` を指定する。`true` と `{}` は同じ意味である。`field` の既定値は自身のフィールド ID である。

**解決の手順。** 自ノードでフィールドが未設定の場合、親から順に祖先をたどる。`fromType` を指定した場合はその型の祖先だけを候補とし、指定しない場合は `field` を持つ型の祖先を候補とする。祖先に候補がなければ、`root.fields` の同名フィールドを最後の候補とする（§3.1）。最も近い候補の **実効値** を採用する。候補の実効値が `null`（明示的な空）の場合は `null` を採用する。これにより、中間の階層で「ここから下は設定しない」と宣言できる。候補が見つからない場合、値は空のままとなる。候補の実効値が空（候補自身も未設定で、継承できる値もない）の場合も空とし、`root.fields` へは進まない。候補を選ぶのは祖先の型とフィールドの定義によるもので、値の有無にはよらない。継承元と型が異なる候補（S06）は使わない。

継承元のフィールドは同じ `type` でなければならない（enum の場合は同じ値集合）。`format` が異なる場合は警告とする。UI では継承された値を通常の値と区別して表示し、編集した時点でそのノードに値が書き込まれ、継承値が上書きされる。

### 8.3 formula（同一ノードの計算）

```json
"fqdn": { "type": "string", "formula": "hostname & \".\" & parent.domain" }
```

式（§10）の結果をフィールドの値とする。常に読み取り専用である（レコードや `params` にキーがあっても使わない）。結果をフィールドの `type` に変換できない場合は D10 とする。

結果は次のとおり変換する。

- number のフィールドには decimal の結果を number にして入れる。decimal のフィールドには number・decimal の結果をフィールドの `scale` に四捨五入（half-up）して入れる。number は最短表現の 10 進の値として丸める（`ROUND` と同じ。§10.3）。
- string のフィールドには、複数値以外のすべての結果を `&` と同じ規則（§10.3）で文字列にして入れる。
- それ以外は、結果を保存形式の値（date・datetime・string は文字列、number・boolean はそのまま）として扱う。たとえば `"2026-04-01"` という string の結果は date のフィールドに入り、定義された `value` と一致する string の結果は enum のフィールドに入る。
- 変換した値は、保存値と同じ正規化と検査（§6・§11.1。format ごとの表記、`""` から `null`、`min` / `max`・`pattern` など）を受ける。型が合わない値は実効値を空にして D10 とし、制約や format に違反する値は値を保ったまま D10 とする。空の結果は D10 にしない。

### 8.4 評価順序

エンジンはスキーマの読み込み時に「型.フィールド」を単位とする依存グラフを作り、循環を検出する（S08）。依存の辺は、rollup では対象フィールドと `weight`、inherit では継承元、formula と `where` では式中の参照から得る。checks と `titleTemplate` はフィールドの値を作らないので辺に含めない。存在しないフィールドへの参照は S04・S07 として報告し、辺に含めない。

各辺には、インスタンス上で依存先のノードがどこにあるかを表す **向き** を付ける。

| 依存の出どころ | 依存先 | 向き |
|---|---|---|
| rollup の `sourceField`・`weight` | `sourceType` のフィールド | 下（真の子孫） |
| rollup の `where` の `x` | `sourceType` のフィールド | 下 |
| rollup の `where` の `parent.x` | 集計するノードの型のフィールド（`depth: "descendants"` では、その子孫になりうる型のフィールドも） | 同じ（`children`）／同じか下（`descendants`） |
| inherit | 候補になりうる祖先の型と `root.fields` の継承元フィールド | 上（真の祖先） |
| formula の `x` | 自分の型のフィールド | 同じ |
| formula の `parent.x` | 親になりうる型のフィールド | 上 |
| `root.x`（formula・`where`） | `root.fields` のフィールド | 同じ（式を持つのがルートのフィールドの場合）／上（それ以外） |

循環はインスタンス上で閉じうるものだけを S08 とする。依存グラフの強連結成分ごとに、内側の辺に「上」と「下」（「同じか下」を含む）が両方あれば、上下を往復して同じノードに戻りうるので S08 とする。そうでなければ、「同じ」と「同じか下」の辺だけで循環する部分がある場合に限り S08 とする。向きが一方にそろった循環はインスタンス上で閉じない。たとえば自己再帰型の自己集計（Task.effort が子の Task.effort を合計する）、自己再帰型の inherit、`parent.x` の連鎖（`parent.level + 1`）は対象外となる。S08 は循環する成分ごとに 1 件とし、宣言順で最初のフィールドを `at` に、成分のフィールドを宣言順に `detail.fields` に入れる。`detail.reason` は、上下の往復なら `mixedDirection`、同じノードの中の循環なら `sameNode` とする。

インスタンスの評価は、「ノード×フィールド」単位のメモ化付き遅延評価で実装すれば足りる。静的に循環がないことが保証されているため、評価中の循環はデータの親子循環（D05）がある場合にしか発生しない。

## 9. 一意制約と検証ルール

### 9.1 unique

```json
"unique": [
  { "fields": ["port"], "scope": "parent", "message": "同じ機器内でポートが重複しています" }
]
```

`fields` の組み合わせが、`scope` の範囲内で一意であることを求める。`scope` には `"parent"`（同じ親の下）、`"workbook"`（ワークブック全体）、または `{ "ancestorType": "Site" }`（指定した型の同じ祖先の下）を指定する。値は実効値（継承後・計算後）で比較する。空値を含む組み合わせは判定の対象外とする（SQL の UNIQUE 制約と同じ）。

### 9.2 checks

```json
"checks": [
  {
    "id": "accessSingleVlan",
    "expr": "IF(mode = \"access\", vlanCount <= 1, TRUE)",
    "severity": "error",
    "message": "アクセスポートに複数のVLANが設定されています"
  }
]
```

式の結果が `TRUE` なら適合、`FALSE` なら `severity`（既定は `error`）で違反とする。**結果が空の場合は判定しない。** 入力の有無は `required` で表す。

## 10. 式言語（MVP）

利用者が表計算ソフトに慣れていることを前提に、関数名や演算子は Excel に寄せる。ただし、**空値は 0 として扱わずに伝播する** 点が Excel と異なる。空を既定値に置き換える場合は `COALESCE` を使う。

### 10.1 文法

```
expr     = compare ;
compare  = concat [ ( "=" | "<>" | "<" | "<=" | ">" | ">=" ) concat ] ;
concat   = additive { "&" additive } ;
additive = term { ( "+" | "-" ) term } ;
term     = unary { ( "*" | "/" ) unary } ;
unary    = [ "-" ] primary ;
primary  = number | string | "TRUE" | "FALSE" | "BLANK"
         | ref | call | "(" expr ")" ;
ref      = [ ( "parent" | "root" ) "." ] fieldId ;
call     = FUNCNAME "(" [ expr { "," expr } ] ")" ;
string   = '"' { char | '""' } '"' ;          (* "" で " を表す *)
```

**字句規則。** 空白は ASCII の space / tab / LF / CR のみとする。数値は `[0-9]+(\.[0-9]+)?` とし、符号・指数・先頭や末尾のドット（`+1`、`1e3`、`.5`、`1.`）は不可とする。識別子は `^[a-z][A-Za-z0-9_]*$`（fieldId の規則。§3「識別子の規則」）とし、`parent` と `root` は予約語で、`.` と fieldId を続けた形でのみ使える。関数名と `TRUE` / `FALSE` / `BLANK` は `^[A-Z][A-Z0-9_]*$` とする。大文字小文字を区別し、どちらにも合致しない名前（`Abc`、`Parent`）は構文エラーとする。文字列は `"` で囲み、`""` でのみ `"` を表す。改行と非 ASCII 文字はそのまま含められる。空の式（空文字または空白のみ）は構文エラーとする。識別子の後の `.`（`foo.bar`、`parent.parent.x`）は構文エラーとする。これ以外の文字は構文エラーとする。

**参照。** `fieldId` は自ノードのフィールド、`parent.fieldId` は親ノードのフィールド、`root.fieldId` はルートノードのフィールド（§3.1）を表す。いずれも実効値（継承後・計算後）である。親になりうる型が複数ある場合は、そのすべてに同じ ID・同じ型のフィールドが存在しなければならない（S07）。兄弟や任意の他ノードを直接参照する手段は MVP では提供しない。子孫の値は rollup を介して参照する。

**型。** 論理演算の文脈には boolean 以外を置けない（S07。暗黙の真偽値変換はしない）。date に number を足し引きすると日数の加減算になる。decimal どうしの演算は精度を保ち、number と混在した場合は number に変換する。空値を含む演算・比較の結果は空になる。

### 10.2 実装依存を排除するための規定

エンジンは実行環境（ブラウザ、WebView、Node.js など）や OS の設定に依存せず、同じ入力から同じ結果を返さなければならない。

| 項目 | 規定 |
|---|---|
| 正規表現 | フィールドの `pattern` と `REGEXMATCH` は ECMAScript（ES2022）の正規表現構文に従う。使用できるフラグは `i`・`s`・`u` のみ（`v`・`g`・`y`・`m`・`d` は不可）で、フィールドでは `patternFlags`、`REGEXMATCH` では第 3 引数 `flags` に書く（同じ文字の重複は不可）。`pattern` は **全体一致**（暗黙に `^(?:…)$`）、`REGEXMATCH` は **部分一致** とする。パターンには下記の「正規表現の制約」を課す。 |
| 文字列比較 | 比較演算子・`min`/`max`・`unique`・正規化（§11.1）における文字列の順序は **Unicode コードポイント順** とする。`Intl.Collator` などロケール依存の照合を使ってはならない。ロケールに応じた並び（五十音順など）は View 側の表示時ソートで行い、エンジンの決定的な順序とは分ける。 |
| 大文字小文字 | `=` 比較は大文字小文字を区別する。`UPPER`/`LOWER` は Unicode の単純ケース変換（ロケール非依存）とする。 |
| 日付 | 先発グレゴリオ暦。`date` は文字列のまま扱い、実行環境の `Date` やタイムゾーンに依存しない自前の実装で演算する。`DAYS(end, start)` は `end − start` の日数（負数可）。`date` に足し引きする数値と `DATE(y, m, d)` の引数は、小数部を 0 方向に切り捨てた整数として扱う。`DATE` は範囲外の月日を Excel と同じく繰り上げ・繰り下げる（`DATE(2026, 13, 1)` は `2027-01-01`、`DATE(2026, 3, 0)` は `2026-02-28`。`y` は 0〜9999 でなければ空とし、Excel の「1900 未満の年に 1900 を足す」規則は採らない）。結果の日付が `0000-01-01`〜`9999-12-31` の範囲を外れる場合は空とする。`date` と `datetime` の混在演算・比較は S07 とする。`datetime` の比較は UTC に換算して行う（小数秒・うるう秒の扱いを含め §6.2 の規則に従う）。 |
| `TODAY()` / `NOW()` | ホストから与えられた「今日」の `YYYY-MM-DD`（`Host.clock.today()`。タイムゾーンは `settings.timezone` またはホストの値）と、現在時刻（`Host.clock.now()`。UTC、秒精度の datetime）を使う。いずれも全体再計算の開始時に 1 回だけ読み、再計算の間は固定する。したがってワークブック内の全ノードで同じ値になる。 |
| decimal | 整数演算（BigInt 相当）による固定小数点で実装する。加減乗は正確に、除算はフィールドの `scale` に **四捨五入（half-up）** で丸める。`avg`・`wavg` も同様。負数は 0 から遠い方に丸める（`-2.5` → `-3`。Excel の `ROUND` と同じ）。丸めは結果を求めるときに 1 回だけ行い、途中の値は丸めない。 |
| number | IEEE 754 倍精度。表示・保存は JSON の最短表現（§11.1）。 |

**正規表現の制約。** 破滅的なバックトラックと実行環境による差を避けるため、`pattern` と `REGEXMATCH` のパターンに次の制約を課す。違反は、スキーマでは S15、式では S07 とする（式ではパターンとフラグが文字列リテラルのとき。それ以外は評価時に検査し、結果を空として E20。エンジン API 仕様 §9）。

- パターンの長さは 512 以下とする（UTF-16 コード単位。`^(?:…)$` で包む前の長さ）。
- **ネストした量指定子** は使えない。上限が 2 以上の量指定子（`*`・`+`・`{n,}`、m ≥ 2 の `{n,m}`、n ≥ 2 の `{n}`）の対象の中に、下限と上限が異なる量指定子（`?`・`*`・`+`・`{n,}`、n < m の `{n,m}`）を含むものを指す。たとえば `(a+)+`・`(.*a){20}`・`(a?){3}`・`((ab)*c)+` は使えず、`(\d{3}-)+`・`(ab)+`・`(a+)?`・`a+b*` は使える。`(\d{1,3}\.){3}` も使えないので、IP アドレスには `format` を使う。
- ES2022 より後に追加された構文（修飾子 `(?i:…)`・`(?-i:…)`、同じ名前の名前付きグループの重複）は使えない。
- `u` フラグなしでは、ECMAScript 仕様の Annex B の構文（`{` や `]` をそのまま文字として書けるなど）に従う。
- `u` フラグ付きの Unicode プロパティ（`\p{…}`・`\P{…}`）は使える。ただし、実行環境が対応する Unicode のバージョンによって、新しく追加された文字が一致するかどうかが異なりうる。
- 選択肢が重なるパターン（`(a|aa)+` など）は制約の対象外とし、パターン長の上限で規模を抑える。

### 10.3 関数（MVP）

| 分類 | 関数 |
|---|---|
| 論理 | `IF(cond, then, else)`, `AND(…)`, `OR(…)`, `NOT(x)`, `ISBLANK(x)`, `COALESCE(a, b, …)` |
| 数値 | `ROUND(x, n)`, `ABS(x)`, `MIN(…)`, `MAX(…)`, `MOD(a, b)` |
| 文字列 | `LEN(s)`, `LEFT(s, n)`, `RIGHT(s, n)`, `UPPER(s)`, `LOWER(s)`, `TRIM(s)`, `REGEXMATCH(s, pattern[, flags])` |
| 日付 | `TODAY()`, `NOW()`, `DATE(y, m, d)`, `DAYS(end, start)`, `FORMAT(x, pattern)`, `FISCAL_YEAR(d)`, `FISCAL_QUARTER(d)` |
| ネットワーク | `CIDR_CONTAINS(cidr, ip)`, `IS_IPV4(s)`, `IS_IPV6(s)` |
| ノード | `ID()`, `DEPTH()`（ルート直下が 1）, `OUTLINE()`（`"1.2.3"` 形式の階層番号。同じ親の下の兄弟を型を問わず `order` 順に数える）, `CREATED()` / `UPDATED()`（datetime。未記録なら空）, `CREATED_BY()` / `UPDATED_BY()`（string。未記録なら空） |

`FORMAT(x, pattern)` は date・datetime・`YYYY-MM` 形式の string を、次のトークンで文字列にする。トークン以外の文字はそのまま出力する。

| トークン | 出力 | 備考 |
|---|---|---|
| `YYYY` / `YY` | 年（4 桁／下 2 桁） | |
| `MM` / `M` | 月（2 桁／そのまま） | |
| `DD` / `D` | 日 | `YYYY-MM` 形式には使えない |
| `HH` / `mm` / `ss` | 時・分・秒 | datetime のみ |
| `FY` | 会計年度（4 桁） | `settings.fiscalYearStart` と `fiscalYearLabel` に従う |
| `Q` | 会計四半期（1〜4） | 同上 |
| `FYQ` | 会計年度・文字 `Q`・会計四半期（「2026Q2」） | 同上。`FY` と `Q` の間に文字 `Q` を挟んで連結する |
| `CQ` | 暦年四半期（1〜4） | |

`pattern` は先頭から順に読み、各位置で一致するトークンのうち最も長いものを採る（`FYQ` は 1 個のトークン、`FY Q` は「2026 2」、`YYY` は `YY` と文字 `Y`）。トークンは大文字小文字を区別する（`MM` は月、`mm` は分）。トークンを文字として出力する手段（エスケープ）は無い。

- datetime は値に書かれたオフセットのまま（UTC に換算せずに）書式化する。`2026-04-01T23:30:00+09:00` の `DD HH:mm` は `01 23:30` である。小数秒は出力しない。うるう秒の `ss` は `60` である。
- 年は `YYYY` で 4 桁、`YY` で下 2 桁（いずれもゼロ埋め）、`MM`・`DD`・`HH`・`mm`・`ss` は 2 桁にゼロ埋めし、`M`・`D` はゼロ埋めしない。
- `FY` は 4 桁にゼロ埋めする。範囲の端で会計年度が 0 未満または 9999 を超える場合（`0000-01-01` を 4 月始まりの `start` で表すと −1）は、`-0001`・`10000` のように符号と桁をそのまま出力する。
- 使えないトークン（`YYYY-MM` 形式の string に `DD`・`D`・`HH`・`mm`・`ss`、date に `HH`・`mm`・`ss`）を含む場合と、string が `YYYY-MM` 形式（月は `01`〜`12`）でない場合は、結果を空とする。

`FISCAL_YEAR(d)` と `FISCAL_QUARTER(d)` は同じ規則で数値を返す。会計年度の開始年は、`d` の月が `fiscalYearStart` 以上ならその年、未満なら前年である。`fiscalYearLabel` が `end` のときは開始年に 1 を足す（`fiscalYearStart` が 1 なら開始年と終了年は同じなので足さない）。会計四半期は、開始月から数えた月の順番（0〜11）を 3 で割った商に 1 を足したものである。

`AND` / `OR` は、引数に `FALSE` / `TRUE` が 1 つでもあれば、ほかの引数が空でもその値を返す。`COALESCE` 以外の関数は、引数に空値があると空を返す。

**関数・演算子の詳細。** 実装によって結果が分かれないよう、次のとおり定める。

- **空値と空文字。** 空文字 `""` は空値と区別する（`ISBLANK("")` は `FALSE`）。保存時に空文字が `null` になるのは正規化（§11.1）の規則である。`multiple` の enum / ref の空配列は空値として扱う。
- **number の結果。** 0 での除算（`/`・`MOD`）と、結果が有限でない演算（桁あふれ）は空とする。`-0` は `0` とする。
- **decimal の除算。** decimal どうしの除算は、結果を保存するフィールドの `scale`（formula の保存先。保存先が無い文脈では被除数と除数の `scale` の大きい方。これを「名目の scale」と呼ぶ）より 10 桁細かい桁まで求め、残りは 0 方向に切り捨てる。切り捨てた向きを保持し、最後に保存先の `scale`（`ROUND` ではその桁数）へ四捨五入するときに、ちょうど半分に見える値を真の値の側に丸める。したがって除算が 1 回の式は、真の商を 1 回だけ丸めた値になる（§10.2「decimal」）。0 での除算は空とする。
- **`&` の文字列化。** number は JSON の最短表現（§11.1。`1e+21` のような指数表記を含む）、decimal は名目の scale の桁数（`1.50`）、boolean は `TRUE` / `FALSE`、date・datetime は値の文字列そのものにする。
- **`ROUND(x, n)`。** `n` は小数部を 0 方向に切り捨てた整数とし、負なら整数部を丸める（`ROUND(1234.5, -2)` は `1200`）。丸めは四捨五入（half-up、負数は 0 から遠い方）。number は最短表現の 10 進の値を丸める（`ROUND(2.675, 2)` は `2.68`。Excel と同じ）。decimal は桁を増やさない（`ROUND` の結果の `scale` は元の `scale` と `n` の小さい方。負の `n` では 0）。
- **`MOD(a, b)`。** 結果の符号は `b` に合わせる（`MOD(-7, 3)` は `2`、`MOD(7, -3)` は `-2`。Excel と同じ）。
- **`MIN` / `MAX`。** number と decimal が混ざれば number で比べて返す。同じ大きさの値が複数ある場合（同じ時刻を表す datetime など）は、先に現れた引数を返す。
- **文字数。** `LEN`・`LEFT`・`RIGHT` は文字数を Unicode のコードポイントで数える（`minLength` / `maxLength` と同じ）。`LEFT` / `RIGHT` の `n` は小数部を 0 方向に切り捨てた整数とし、負なら空、文字数以上なら文字列全体を返す。
- **`UPPER` / `LOWER`。** Unicode 17.0.0 の `UnicodeData.txt` の単純大文字変換・単純小文字変換で 1 コードポイントずつ写す（`ß` は変わらない、`İ` は `i`、`Σ` は語末でも `σ`）。実行環境の Unicode の版には依存しない。
- **`TRIM(s)`。** 前後の半角スペース（U+0020）を除き、間の連続した半角スペースを 1 個にまとめる（Excel と同じ）。タブ・改行・全角スペースは対象外とする。
- **`IS_IPV4` / `IS_IPV6`。** §6.3 の `ipv4` / `ipv6` の format と同じ値を受け付ける。IPv4 は各部が 1〜3 桁の 0〜255 のドット 10 進表記で、先頭のゼロを許す（10 進として読む）。IPv6 は RFC 4291 のテキスト表記（大文字小文字を問わない、`::` は 1 回まで、末尾に IPv4 を埋め込んだ形を含む）で、ゾーン ID（`%eth0`）は受け付けない。
- **`CIDR_CONTAINS(cidr, ip)`。** `cidr` は §6.3 の `cidr` の形式（プレフィックス長は先頭のゼロなしの 10 進）とし、ホスト部が 0 でなくても無視してプレフィックスだけで比べる。`cidr` か `ip` の形式が不正なら空、IPv4 と IPv6 が混ざれば `FALSE` を返す（`::ffff:10.0.0.1` は `10.0.0.0/8` に含まれない）。
- **ノード関数。** 親の不在（D04）や親子の循環（D05）でルートからの位置が決まらないノードでは、`DEPTH()` と `OUTLINE()` は空とする。`CREATED()` / `UPDATED()` は記録された値が datetime の形式でなければ空とする。

### 10.4 参照・演算子・関数の型

エンジンは式を評価する前に、参照と型を静的に検査する（S07。View の式は V06）。

**参照先のフィールドの型。** フィールドの値は次の型として扱う。

| フィールド型 | 式での型 |
|---|---|
| `string` / `number` / `decimal` / `boolean` / `date` / `datetime` | 同じ型 |
| `enum` / `ref`（単一） | string（enum は `value`、ref は参照先の `id`） |
| `enum` / `ref`（`multiple`） | 複数値。`ISBLANK`・`COALESCE` の引数にだけ置ける（式全体の結果にもできない） |
| `doc` | 参照できない（S07） |

**参照の範囲。** `parent.fieldId` は、親になりうるコンテナがルートであればその `root.fields` から引く（例：最上位の型からの `parent.fiscalYear`）。§10.1 の「同じ型」は、`type` と `multiple` が同じことをいう（decimal の `scale`、string の `format`、enum の値集合の違いは問わない）。ルートノードを文脈とする式（`root.fields` の formula など）では、`parent.fieldId` と下表のノード関数を使えない。

**文脈と結果型。** checks（§9.2）・rollup の `where`（§8.1）・View の `filter` と `rules` の式は、結果が boolean（または `BLANK`）でなければならない。formula（§8.3）の結果型とフィールドの型の適合は静的には検査せず、評価時に変換できなければ D10 とする。View の `labelExpr` など、ノードを文脈としない式では `root.fieldId` と、ノード関数以外の関数だけを使える。

**演算子。** 下表の「数値」は number と decimal を表す（混ざれば §10.1 のとおり number になる）。`BLANK` はどの型の位置にも置ける。

| 演算子 | 受け付ける型 | 結果 |
|---|---|---|
| `+` | 数値どうし、date + 数値、数値 + date | 数値、または date |
| `-` | 数値どうし、date − 数値 | 数値、または date（date − date は不可。`DAYS` を使う） |
| `*` `/` 単項 `-` | 数値どうし | 数値 |
| `&` | 複数値以外のすべての型（文字列として連結する） | string |
| `=` `<>` | 同じ型どうし（number と decimal は混ぜてよい） | boolean |
| `<` `<=` `>` `>=` | 同上。ただし boolean を除く | boolean |

datetime と数値の加減算は MVP では提供しない。date と datetime の混在比較は S07 とする（§10.2）。

**関数。** 下表の「数値」は number または decimal、「same」は対象の引数の型を演算子と同じ規則でまとめた型（そろわなければ S07）を表す。引数の個数が合わない場合と、未知の関数は S07 とする。

| 関数 | 引数 | 結果 |
|---|---|---|
| `IF(cond, then, else)` | boolean, 複数値以外, 複数値以外 | same（`then` と `else`） |
| `AND(…)` / `OR(…)` | boolean を 1 個以上 | boolean |
| `NOT(x)` | boolean | boolean |
| `ISBLANK(x)` | 任意（複数値も可） | boolean |
| `COALESCE(a, b, …)` | 任意を 2 個以上（複数値も可） | same |
| `ROUND(x, n)` | 数値, 数値 | `x` と同じ |
| `ABS(x)` | 数値 | `x` と同じ |
| `MIN(…)` / `MAX(…)` | number・decimal・date・datetime を 1 個以上 | same |
| `MOD(a, b)` | 数値, 数値 | same |
| `LEN(s)` | string | number |
| `LEFT(s, n)` / `RIGHT(s, n)` | string, 数値 | string |
| `UPPER(s)` / `LOWER(s)` / `TRIM(s)` | string | string |
| `REGEXMATCH(s, pattern[, flags])` | string, string, string（`flags` は省略可） | boolean |
| `TODAY()` / `NOW()` | なし | date / datetime |
| `DATE(y, m, d)` | 数値, 数値, 数値 | date |
| `DAYS(end, start)` | date, date | number |
| `FORMAT(x, pattern)` | date・datetime・string, string | string |
| `FISCAL_YEAR(d)` / `FISCAL_QUARTER(d)` | date | number |
| `CIDR_CONTAINS(cidr, ip)` | string, string | boolean |
| `IS_IPV4(s)` / `IS_IPV6(s)` | string | boolean |
| `ID()` / `OUTLINE()` | なし（ノード関数） | string |
| `DEPTH()` | なし（ノード関数） | number |
| `CREATED()` / `UPDATED()` | なし（ノード関数） | datetime |
| `CREATED_BY()` / `UPDATED_BY()` | なし（ノード関数） | string |

## 11. データレコード（JSONL）

`data.jsonl` の 1 行が 1 ノードを表す。

```json
{"id":"633ce429-712b-4233-86e3-85ec9a124326","type":"Interface","parent":"413a04d8-4dd6-48d6-8291-37623d5745a3","order":"a1","values":{"description":"to tky01-acc01","enabled":true,"mode":"trunk","port":"Te1/0/1","speed":"10g"}}
```

| キー | 内容 |
|---|---|
| `id` | UUIDv4（小文字・ハイフン付き） |
| `type` | 型名 |
| `parent` | 親ノードの `id`。ルート直下は `null` |
| `order` | 兄弟間の並び順を表す分数インデックス（英数字、コードポイント順で比較） |
| `created` / `updated` | システム項目（任意）。作成日時・最終更新日時。RFC 3339 の UTC（`Z` 固定）、秒精度（§11.2） |
| `createdBy` / `updatedBy` | システム項目（任意）。作成者・最終更新者の識別子（§11.2） |
| `values` | フィールド ID → 値。未設定と `null` を区別する（§7） |
| `formulas` | 予約（将来のレコード単位の数式用）。v0.1 では使用できず、存在すればレコード形式への違反（D01）。アドホックな計算は View の計算列（View 定義仕様 §6.4）で行う |

**ID に時刻順の形式を使わない理由。** 行は id 順に並べるため、UUIDv7 や ULID のような時刻順の ID を使うと、新しい行が常にファイル末尾に追加される。すると、別々のブランチで同時に行を追加したときに同じ位置で必ず衝突する。ランダムな ID であれば追加位置がファイル全体に分散する。ID は一意性だけに責任を持ち、作成順は `created`（§11.2）が担う。

**order の扱い。** `order` は同じ親の下の兄弟間で、型を問わずに比較する。`cardinality: "one"` のノードも `order` を持つ。値が重複した場合は `id` 順で安定させ、警告する（D16）。挿入時は隣接する 2 つの値の間の文字列を生成するため、他の行の書き換えは発生しない。

`order` の形式は `^[0-9A-Za-z]+$`（英数字 1 文字以上。違反は D01）だけである。エンジンが生成する値（`orderBetween`。エンジン API 仕様 §5.2）は、次の構造を持つ。手で書くデータやサンプルもこの構造に揃えることを推奨する。

- 桁は `0-9A-Za-z` の 62 文字で、コードポイント順がそのまま桁の大小になる。
- 値は「整数部 ＋ 小数部」からなる。整数部の桁数は先頭の 1 文字で決まり、`a`〜`z` は 2〜27 桁、`Z`〜`A` は 2〜27 桁（`Z` が最短）である。整数部より後ろが小数部で、空でもよい。小数部は末尾を `0` にしない。
- 最初の値は `a0` である。末尾への追加では整数部を 1 増やし（`a0`, `a1`, …, `a9`, `aA`, …, `az`, `b00`, …）、先頭への追加では整数部を 1 減らす（`Zz`, `Zy`, …）。間への挿入では小数部を伸ばす（`a0` と `a1` の間は `a0V`）。

この構造に合わない値（先頭が数字、整数部の桁が足りない、小数部の末尾が `0` など。例：`a00`、`a10`、`5`）も有効であり、診断の対象にしない。並び順は構造によらずコードポイント順で決まり、`orderBetween` もこれらの値を受け付ける（間に入る値が存在しない組を除く）。保存時も `order` は読み込んだ値のまま書き出し、構造に合わせた振り直しはしない（§11.1。振り直すと兄弟の行を書き換えることになり、マージ時の衝突を増やすため）。

### 11.1 正規化規則

エンジンは保存時に必ず次の形式で書き出す。同じ内容であれば、どの実装が書き出しても同じバイト列になることを保証する。

1. 文字コードは UTF-8（BOM なし）、改行は LF とする。1 行に 1 レコードを書き、ファイル末尾にも改行を置く。
2. レコードのキーは `id`, `type`, `parent`, `order`, `created`, `updated`, `createdBy`, `updatedBy`, `values` の順に並べる（存在するものだけ）。`values` 内のキーはコードポイント順に並べる。`values` が空でも `{}` を出力する。
3. JSON には空白を入れない。非 ASCII 文字はエスケープせずにそのまま出力する。ただし、対になっていないサロゲート（孤立サロゲート。`"\ud83d"` のようなエスケープで JSON に現れうる）は UTF-8 で表せないため、唯一の例外として `\u` と小文字 16 進 4 桁のエスケープ（例 `\ud83d`）で出力する。これは ECMAScript（ES2019 以降）の `JSON.stringify` の出力と同じである。値は読み込みから保存まで失われずに往復し、書き出す行は UTF-8 として常に正しい。孤立サロゲートを含む `string` の値は D10 とする（§6.2）。対になったサロゲート（U+10000 以上の文字）は通常の非 ASCII 文字としてそのまま出力する。
4. 行は `id` のコードポイント昇順に並べる。
5. rollup と formula の計算結果、および継承による実効値は書き出さない（`whenNoSource: "input"` の入力値は書き出す）。
6. 値は §6 の保存形式に正規化する（decimal の桁数、format ごとの表記、enum・ref の配列順、空文字から `null` への変換）。
7. 数値は JSON の最短表現で出力し、`-0` は `0` とする。
8. `order` は正規化の対象にせず、読み込んだ値をそのまま出力する（§11「order の扱い」）。
9. 読み込んだ行は失わずに書き出す。レコードとして解析できない行（D01）は、元のテキストのまま、すべてのレコードの行の後ろに元の行順で置く。`id` が重複した行（D02）はどちらも残し、それぞれを正規化して規則 4 の位置に置く（同じ `id` の行どうしは元の行順）。`id` は振り直さない（決定性を保てず、`parent`・`ref`・marks からの参照も壊れるため。どちらを残すかは利用者が決める）。空行（空白とタブだけの行を含む）とコンフリクトマーカーの行（D22）は書き出さない。

スキーマ・View・マニフェストの各 JSON にはこの規則を課さない（人が編集するため、インデント付きの整形を許容する）。

### 11.2 システム項目

`created` / `updated` / `createdBy` / `updatedBy` は、スキーマで定義せず、エンジンだけが書き込む項目である。式からは `CREATED()` / `UPDATED()` / `CREATED_BY()` / `UPDATED_BY()` で参照でき、View では特殊列 `$created` などで表示・ソート・フィルタに使える（View 定義仕様 §6.1）。エンジンが書き込む時点の詳細はエンジン API 仕様 §6.6、マージ時の扱いは同 §10.2 に定める。

| 項目 | 内容 | 書き込む時点 |
|---|---|---|
| `created` | 作成日時。RFC 3339、UTC（`2026-09-17T09:12:33Z`）、秒精度 | `create` 時（Host の時計 `Host.clock.now()`） |
| `updated` | 最終更新日時。同上（Host の時計）。省略時は `created` と同じとみなす | 値の変更（`set` / `unset` / `setDoc`）、`move`、Undo/Redo、スキーマ変更に伴う書き換え |
| `createdBy` / `updatedBy` | 利用者の識別子。Git の `user.email` と同じ位置づけで、Host が設定値を渡す（`Host.actor`。任意）。認証・検証はしない | `created` / `updated` と同時 |

- UTC 固定にするのは、端末のタイムゾーンで表記が揺れて差分に混ざるのを防ぐためである。表示時のローカル時刻への変換は View の `format` で行う。
- 1 トランザクション内で書き込む `created` / `updated` はすべて同じ時刻になる。エンジンは `apply` の開始時に `Host.clock.now()` を 1 回だけ読み、`create` 時の `created` と `updated` にも同じ値を書く（エンジン API 仕様 §6）。
- 子の追加・削除は親の `updated` を変えない（ロールアップの再計算は変更ではない）。marks・View の変更もデータの変更ではないため対象外。
- いずれも任意項目である。エンジンは読み込み時に欠けている項目を補わない（`load → serialize` の決定性を保つため）。識別子が未設定なら `createdBy` / `updatedBy` は書かない（空文字や "unknown" を入れない）。
- 同一秒内に作成された兄弟の順序は `order`、ワークブック全体では `id` で安定させる。作成順を厳密に保証するものではなく「おおむねの作成順」である。別の端末で作成されたレコードは、その端末の時計に従う。
- 利用者の識別子は個人情報になりうる。ワークブック単位で記録を止めるには `settings.privacy.recordActors: false`（§2.5）を使い、配布用に識別子を除いた複製を作るには CLI の `fmt --strip-actors` を使う。`export` は既定で `createdBy` / `updatedBy` を出力しない（明示した場合のみ）。

### 11.3 Git 運用上の注意

`.gitattributes` の `merge=union` は、同じレコードを両方のブランチで編集した場合に、同じ id の行を 2 つ残してしまう。使う場合は、マージ後に必ずエンジンの検証を実行する（D02 で検出される）。検証 CLI は pre-commit フックと CI の両方に組み込むことを推奨する。

## 12. 処理順序と診断

エンジンは次の順で処理する。診断の重大度は `error` / `warning` / `info` の 3 段階とする。`error` があっても保存は可能だが、CLI は終了コード 1 を返す。

1. スキーマの構造検証（メタスキーマ違反は S14）と意味検証（S 系）。S 系の `error` がある場合、データは読み取り専用で開く。
2. データの読み込みと構造検証（D01〜D09、D19、D22、D24）。単一ファイル形式の構造不正（D21）は、これに先立つパートへの展開（§2.2）で検出する。D24（`workbook.json` の欠落・構文エラー・メタスキーマ違反）がある場合は、`views`・`params`・`settings` を取得できないため読み込みを中止し、ワークブックを開けない（読み取り専用でも開かない。エンジン API 仕様 §4）。`dataSchemaVersion` がスキーマの `schemaVersion` と一致しない場合（D19）は、データを読み取り専用で開く。
3. 実効値の計算（§8.4）。
4. 値の検証（D10〜D18、D20、D23）。

### 12.1 スキーマの意味検証（S 系）

| コード | 重大度 | 内容 |
|---|---|---|
| S01 | error | `root.children`・`children`・`ref.target`・`fromType`・`sourceType`・`ancestorType` が未定義の型を参照している |
| S02 | warning | ルートから到達できない型がある |
| S03 | error | `sourceType` が `depth` の範囲（子、または子孫）に存在しえない |
| S04 | error | `sourceField` / `weight` が存在しない、または `fn` と型が合わない（§8.1 の表） |
| S05 | error | rollup の結果型とフィールドの `type` が合わない |
| S06 | error | 継承元が祖先として存在しえない、または型が異なる（`format` のみ異なる場合は warning） |
| S07 | error | 式の構文エラー、未知の参照・関数、予約語 `parent` の使用、型の不整合 |
| S08 | error | 計算の依存関係がインスタンス上で循環しうる（§8.4。自己再帰型の自己集計など、向きが一方にそろった循環を除く） |
| S09 | error | `enumRef` が未定義、列挙値の `value` が重複、`default` が型・制約に適合しない、`min` / `max` が保存形式でない（date / datetime）、`min` が `max` より大きい（§6.2） |
| S10 | error | `unique.fields` に存在しないフィールドがある |
| S11 | error | rollup（`whenNoSource: "input"` 以外）のフィールドに `required` / `default` がある |
| S12 | warning | 自己再帰しない型に `maxDepth` がある |
| S13 | error | `root.fields` に `inherit` がある、`types` に `Root` が定義されている、または `params` のキーが `root.fields` にない |
| S14 | error | `schema.json`（マニフェストの `schema` が指すパート）の欠落、JSON 構文エラー、またはメタスキーマ（`meta/schema.v0.1.json`）への違反。S 系の error なので、データは読み取り専用で開く |
| S15 | error | string フィールドの `pattern` / `patternFlags` が正規表現の制約（§10.2）に違反している（構文エラー、使えないフラグ・重複したフラグ、長さの超過、ネストした量指定子、ES2022 より後の構文） |

### 12.2 データの検証（D 系）

| コード | 重大度 | 内容 |
|---|---|---|
| D01 | error | JSON の構文エラー、またはレコード形式（`meta/record.v0.1.json`）への違反 |
| D02 | error | `id` が重複している |
| D03 | error | `type` がスキーマに存在しない |
| D04 | error | `parent` のノードが存在しない |
| D05 | error | 親子関係が循環している |
| D06 | error | その親の下には置けない型である |
| D07 | error | `cardinality: "one"` の子が 2 件以上ある |
| D08 | error | `required` の子が存在しない |
| D09 | error | `maxDepth` を超えている |
| D10 | error | 値の型・format・制約（pattern、min/max など）に違反している。`string` の値が孤立サロゲートを含む（§6.2） |
| D11 | error | `required` のフィールドの実効値が空である |
| D12 | error | `unique` に違反している |
| D13 | 定義による | `checks` に違反している |
| D14 | error | `ref` の参照先が存在しない、または `target` に含まれない型である |
| D15 | warning | スキーマにないフィールドがある（値は保持する） |
| D16 | warning | 兄弟間で `order` が重複している |
| D17 | info | 子が存在するため、`whenNoSource: "input"` の入力値が無視されている |
| D18 | error | doc のパスが不正、またはファイルが存在しない |
| D19 | error | `dataSchemaVersion` がスキーマの `schemaVersion` と一致しない |
| D20 | warning | 正規化されていない行がある（次回の保存時に正規化される）。正規化すると内容が変わるレコードの行ごとに報告し、行の並び・BOM・CRLF・末尾の改行の欠落・空行はパートごとに 1 件にまとめて報告する。`createdBy` / `updatedBy` の除去だけで変わる行は D23 とし、D20 にしない |
| D21 | error | 単一ファイル形式の構造が不正（先頭行の欠落・バージョン不一致、`%%end` の欠落、不正なパートパス、パート順序の違反）。解析できた範囲のパートで読み取り専用で開く |
| D22 | error | Git のコンフリクトマーカーを含む（下記）。読み取り専用で開き、自動保存を無効にする。ただし `workbook.json` に含む場合は D24 にもなり、ワークブックを開けない |
| D23 | info | `privacy.recordActors` が `false` なのに `createdBy` / `updatedBy` を持つレコードがある（次回の保存時に除去される） |
| D24 | error | `workbook.json` の欠落、JSON 構文エラー、またはメタスキーマ（`meta/workbook.v0.1.json`）への違反。ワークブックを開けない（§12 の手順 2） |

**コンフリクトマーカー（D22）。** 行頭が `<<<<<<<`・`|||||||`・`>>>>>>>` のいずれかで、その直後が空白または行末である行をコンフリクトマーカーとする。`=======` だけの行は、同じパートにほかのコンフリクトマーカーがある場合に限りコンフリクトマーカーとする（Markdown の見出しの下線と区別するため）。すべてのパートを対象とし、マーカーの行ごとに D22 を報告する。`data.jsonl` のマーカーの行は D01 としない。

## 13. バージョニング

`specVersion` は本仕様（ファイル形式）のバージョン、`schemaVersion` は利用者のスキーマの改訂番号、`dataSchemaVersion` はデータが準拠しているスキーマの改訂番号である。

`label`、`description`、列挙値の追加、制約の緩和は、`schemaVersion` を変えずに行ってよい。フィールド ID・型名・列挙値 `value` の変更、フィールドの型の変更は互換性のない変更として `schemaVersion` を増やし、データと View 定義を同じコミットで移行する。MVP では宣言的なマイグレーションを提供せず、バージョンが一致しない場合は D19 として読み取り専用で開く。

## 14. 例

### 14.1 パラメータシート

`examples/param-sheet/` に、スキーマ・データ・マニフェストの一式をフォルダ形式で置く。`tsheet pack` で単一ファイル形式に変換できる。型の構成は次のとおりである。

```
(root)
└─ Site         拠点           many
   └─ Device    機器           many
      ├─ System     基本設定   one（required）  ← ntp / dns / syslog を Site から継承
      └─ Interface  IF         many
         └─ Vlan    VLAN       many
```

サンプルデータには次のケースを含めている。

| ノード | 内容 | 期待される実効値 |
|---|---|---|
| tky01-core01 の System | `timezone` のみ保存 | ntp / dns / syslog をすべて Site から継承 |
| tky01-acc01 の System | `ntp` を上書き、`syslog: null` | ntp は `10.10.0.2`、dns は継承、syslog は空（継承を遮断） |
| tky01-acc01 の Te1/1/1 | `uplink` で tky01-core01 の Te1/0/1 を参照 | 対向 IF の表示名は `Te1/0/1` |
| Device.fqdn | formula | `tky01-core01.example.co.jp` など |
| Device.vlanTotal | `depth: "descendants"` の count | tky01-core01 は 2、tky01-acc01 は 3 |

### 14.2 WBS

自己再帰型、`whenNoSource: "input"`、加重平均、階層番号を使う例である。

```json
{
  "specVersion": "0.1",
  "schemaVersion": 1,
  "root": { "children": { "Task": { "cardinality": "many" } } },
  "types": {
    "Task": {
      "label": "タスク",
      "titleTemplate": "{wbs} {name}",
      "maxDepth": 6,
      "children": { "Task": { "cardinality": "many" } },
      "fields": {
        "wbs":      { "type": "string", "label": "WBS番号", "formula": "OUTLINE()" },
        "name":     { "type": "string", "label": "タスク名", "required": true },
        "assignee": { "type": "string", "label": "担当" },
        "effort": {
          "type": "number", "label": "工数", "unit": "人日", "min": 0,
          "rollup": { "sourceType": "Task", "sourceField": "effort", "fn": "sum", "whenNoSource": "input" }
        },
        "start": {
          "type": "date", "label": "開始",
          "rollup": { "sourceType": "Task", "sourceField": "start", "fn": "min", "whenNoSource": "input" }
        },
        "end": {
          "type": "date", "label": "終了",
          "rollup": { "sourceType": "Task", "sourceField": "end", "fn": "max", "whenNoSource": "input" }
        },
        "progress": {
          "type": "number", "label": "進捗", "unit": "%", "min": 0, "max": 100,
          "rollup": {
            "sourceType": "Task", "sourceField": "progress",
            "fn": "wavg", "weight": "effort", "whenNoSource": "input"
          }
        },
        "days":      { "type": "number", "label": "暦日数", "integer": true, "formula": "DAYS(end, start) + 1" },
        "dependsOn": { "type": "ref", "label": "先行タスク", "target": ["Task"], "multiple": true, "onDelete": "clear" }
      },
      "checks": [
        { "id": "dateOrder", "expr": "end >= start", "message": "終了日が開始日より前です" }
      ]
    }
  }
}
```

## 15. MVP の対象外と今後の検討事項

型の共通フィールドをまとめる仕組み（mixin や型の継承）、データファイルの分割（シャーディング。方針は `id` の先頭 1 文字で `data/0.jsonl`〜`data/f.jsonl` の 16 分割）、宣言的なマイグレーション（フィールド名の変更や列挙値の対応付け）、複数軸の汎用ピボット（1 つの子型を 1 つのキーで横展開するクロス集計は View 定義仕様の crosstab モードで扱う）、ルートノードの `data.jsonl` 上のレコード化（v0.1 では `params` として持つ）、条件付き必須（MVP では `checks` と `ISBLANK` で代替する）、レコード単位の数式（レコードの `formulas` キーを予約する。§11。v0.1 ではアドホックな計算を View の計算列で行う）、多言語ラベル、単位換算、権限管理、CRDT によるリアルタイム同期は、v0.1 では扱わない。

CLI の `export` は、計算済みの実効値を含むフラットな表を出力する。階層は `path`（`titleTemplate` の値を `/` で結合）と `id`・`parentId` の列で表し、型ごとに 1 ファイル（Power Query・Excel のシート分け向け）と、`type` 列＋全型フィールドの和集合による単一の横長テーブルの 2 形式を提供する。出力形式の詳細は CLI 仕様（別紙。`tsheet-cli-v0.1.md` §8）で定める。

特に CRDT による同期を導入する場合は、Git のコミットと CRDT の操作ログのどちらを正本とするかを決める必要がある。本仕様の正規化済み JSONL は、どちらの方式を採っても「ある時点のスナップショット」として使えるように設計している。
