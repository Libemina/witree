// ノードのタイトル（本体仕様 §4 の `titleTemplate`）。ツリーのタイトル列、ref の表示、CLI の export の `path` が使う。
// `NodeView.title` への組み込みは engine/query.ts。
//
// テンプレートがある型：
//  - `{fieldId}` をそのフィールドの **実効値** で置き換える（計算フィールド・継承値も可）。空値は空文字。
//      string・date・datetime・decimal  保存値の文字列そのもの
//      number                         JSON の最短表現（`&` と同じ）
//      boolean                        TRUE / FALSE（`&` と同じ）
//      enum・ref                      value・参照先の id（ラベルや参照先のタイトルはたどらない）
//      multiple                       要素を並び順のまま ", " でつなぐ
//  - `{fieldId:pattern}` は `FORMAT(fieldId, pattern)` と同じ書式で文字列にする（date・datetime・`YYYY-MM` の string）。
//    書式化できない値（それ以外の型、形式の合わない値、使えないトークン）は空文字。pattern には `}` を書けない。
//  - 型に無いフィールドは空文字。フィールド ID の形（`^[a-z][A-Za-z0-9_]{0,63}$`）でない `{…}` と、閉じていない `{` は
//    文字のまま出す。テンプレート全体が空文字になっても既定のタイトルには切り替えない。
// テンプレートが無い型：
//  - 宣言順で最初の string フィールドの実効値。それが空、または string フィールドが無ければ
//    「型の表示名（`label`、無ければ型名）＋半角スペース＋ID の先頭 8 文字」。
// スキーマに無い型のノード（D03）は、型名＋ID の先頭 8 文字にする。
import type { FieldId, NodeId, Value } from "../api.ts";
import { DEFAULT_FISCAL, formatDate, type FiscalSettings } from "../date.ts";
import type { FieldDef, SchemaModel, TypeDef } from "../schema/model.ts";
import type { Evaluator } from "./evaluator.ts";
import type { Instance } from "./instance.ts";
import { fromFieldValue, numberText } from "./value.ts";

/** テンプレートの部品。 */
export type TitlePart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "field"; readonly field: FieldId; readonly pattern?: string };

const PLACEHOLDER = /\{([a-z][A-Za-z0-9_]{0,63})(?::([^}]*))?\}/y;

/** `titleTemplate` を部品に分ける。隣り合う文字は 1 つにまとめる。 */
export function parseTitleTemplate(template: string): TitlePart[] {
  const parts: TitlePart[] = [];
  let text = "";
  let i = 0;
  while (i < template.length) {
    if (template.charAt(i) === "{") {
      PLACEHOLDER.lastIndex = i;
      const m = PLACEHOLDER.exec(template);
      if (m !== null) {
        if (text !== "") parts.push({ kind: "text", text });
        text = "";
        const field = m[1] ?? "";
        parts.push(m[2] === undefined ? { kind: "field", field } : { kind: "field", field, pattern: m[2] });
        i = PLACEHOLDER.lastIndex;
        continue;
      }
    }
    text += template.charAt(i);
    i += 1;
  }
  if (text !== "") parts.push({ kind: "text", text });
  return parts;
}

export interface TitleOptions {
  /** `{fieldId:pattern}` の `FY`・`Q` の会計年度の設定。既定は DEFAULT_FISCAL。 */
  readonly fiscal?: FiscalSettings;
}

/** ノードのタイトルを求める関数を作る。ノードが無ければ undefined を返す。テンプレートは型ごとに 1 回だけ解析する。 */
export function createTitler(model: SchemaModel, instance: Instance, evaluator: Evaluator, opts: TitleOptions = {}): (id: NodeId) => string | undefined {
  const fiscal = opts.fiscal ?? DEFAULT_FISCAL;
  const templates = new Map<string, readonly TitlePart[] | null>();
  const templateOf = (type: TypeDef): readonly TitlePart[] | null => {
    let parts = templates.get(type.name);
    if (parts === undefined) {
      parts = type.titleTemplate === undefined ? null : parseTitleTemplate(type.titleTemplate);
      templates.set(type.name, parts);
    }
    return parts;
  };

  return (id) => {
    const node = instance.node(id);
    if (node === undefined) return undefined;
    const type = model.typeIndex.get(node.type);
    if (type === undefined) return fallback(node.type, id);
    const valueOf = (field: FieldId): Value | undefined => evaluator.effective(id, field)?.value;
    const parts = templateOf(type);
    if (parts === null) {
      const first = type.fields.find((f) => f.type === "string");
      const text = first === undefined ? "" : plainText(valueOf(first.id));
      return text === "" ? fallback(type.label ?? type.name, id) : text;
    }
    let out = "";
    for (const part of parts) {
      if (part.kind === "text") {
        out += part.text;
        continue;
      }
      const def = type.fieldIndex.get(part.field);
      if (def === undefined) continue;
      const value = valueOf(def.id);
      out += part.pattern === undefined ? plainText(value) : formattedText(def, value, part.pattern, fiscal);
    }
    return out;
  };
}

/** 既定のタイトルの最後の候補。ID の先頭 8 文字はコードポイントで数える。 */
function fallback(label: string, id: NodeId): string {
  return `${label} ${Array.from(id).slice(0, 8).join("")}`;
}

/** `{fieldId}` の置換文字列。 */
function plainText(value: Value | undefined): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map((v) => plainText(v)).join(", ");
  switch (typeof value) {
    case "string":
      return value;
    case "number":
      return numberText(value);
    case "boolean":
      return value ? "TRUE" : "FALSE";
  }
}

/** `{fieldId:pattern}` の置換文字列（`FORMAT` と同じ）。 */
function formattedText(def: FieldDef, value: Value | undefined, pattern: string, fiscal: FiscalSettings): string {
  const v = fromFieldValue(def, value);
  if (v === null || (v.type !== "date" && v.type !== "datetime" && v.type !== "string")) return "";
  const kind = v.type === "string" ? "yearMonth" : v.type;
  return formatDate(v.value, kind, pattern, fiscal) ?? "";
}
