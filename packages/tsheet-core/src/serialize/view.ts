// View 定義と marks の書き出し（View 仕様 §8.2・§10）。
//
// 規則：
//  - 2 スペースのインデント（`JSON.stringify(x, null, 2)`）、UTF-8・LF・末尾改行。
//  - キーは仕様の表の記載順。表に挙がっていないキーはメタスキーマのプロパティ順（`$schema` は先頭、rule の `description` は `id` の次）。
//    どちらにもないキー（メタスキーマが拒否するので通常は現れない）はその後ろにコードポイント順。
//  - 既定値と同じ値は書き出さない。既定値は、メタスキーマの `default` と、仕様の表に固定の値で書かれたもの（下記 DEFAULTS）。
//    型によって決まる既定（列の `align`、`format.decimals`）は省略しない。
//  - 省略の結果（または元から）空になった任意のオブジェクト（`tree`・`rows`・`filter`・`panel`・`format`、marks の `cells`）は書き出さない。
//  - 配列の順序（columns・sort・rules など）は変えない。
//  - marks の `records` は id、`cells` はフィールド ID のコードポイント順。存在しないレコード・フィールドの項目（V11）は削除する。
import { compareCodePoints } from "../compare.ts";

type Obj = Record<string, unknown>;

function isObject(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function define(target: Obj, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

interface Shape {
  /** キーの順。 */
  readonly order: readonly string[];
  /** 省略する既定値（プリミティブ）。 */
  readonly defaults?: Readonly<Obj>;
  /** 値の中を整える関数。 */
  readonly nested?: Readonly<Record<string, (v: unknown) => unknown>>;
  /** 空のオブジェクトなら書き出さないキー。 */
  readonly dropEmpty?: readonly string[];
}

function shape(src: unknown, s: Shape, defaults: Readonly<Obj> | undefined = s.defaults): unknown {
  if (!isObject(src)) return src;
  const known = new Set(s.order);
  const rest = Object.keys(src)
    .filter((k) => !known.has(k))
    .sort(compareCodePoints);
  const out: Obj = {};
  for (const key of [...s.order, ...rest]) {
    if (!Object.hasOwn(src, key)) continue;
    let value = src[key];
    const f = s.nested?.[key];
    if (f !== undefined) value = f(value);
    if (defaults !== undefined && Object.hasOwn(defaults, key) && defaults[key] === value) continue;
    if (s.dropEmpty?.includes(key) === true && isObject(value) && Object.keys(value).length === 0) continue;
    define(out, key, value);
  }
  return out;
}

function eachItem(f: (v: unknown) => unknown): (v: unknown) => unknown {
  return (v) => (Array.isArray(v) ? v.map(f) : v);
}

function eachValue(f: (v: unknown) => unknown): (v: unknown) => unknown {
  return (v) => {
    if (!isObject(v)) return v;
    const out: Obj = {};
    for (const key of Object.keys(v)) define(out, key, f(v[key]));
    return out;
  };
}

/** 既定値（メタスキーマの `default` と仕様の表の固定値）。repo のテストでメタスキーマの `default` と照合する。 */
export const VIEW_DEFAULTS = {
  tree: { expandDepth: 1, showTypeBadge: true, showOutline: false },
  rows: { height: "auto", grayOutUnavailable: true },
  column: { hidden: false, pinned: false, wrap: false, readOnly: false },
  /** 列幅（§6.2）。`$title` の列だけ 240。 */
  width: { title: 240, other: 120 },
  format: { unit: "suffix", boolean: "checkbox", enum: "label", ref: "title", doc: "preview" },
  sort: { dir: "asc", collation: "codepoint" },
  filter: { ancestors: "dim" },
  rule: { target: "row", stop: false },
  crosstab: { keys: "fromData", columnWidth: 96, rowTotal: false, columnTotal: false, editable: true },
} as const;

const FORMAT: Shape = {
  order: ["decimals", "thousands", "unit", "percent", "date", "datetime", "boolean", "enum", "ref", "doc"],
  defaults: VIEW_DEFAULTS.format,
};
const formatFn = (v: unknown): unknown => shape(v, FORMAT);

const COLUMN: Shape = {
  order: ["field", "expr", "label", "labelExpr", "width", "hidden", "pinned", "align", "wrap", "readOnly", "format"],
  nested: { format: formatFn },
  dropEmpty: ["format"],
};
function columnFn(v: unknown): unknown {
  if (!isObject(v)) return v;
  const width = v["field"] === "$title" ? VIEW_DEFAULTS.width.title : VIEW_DEFAULTS.width.other;
  return shape(v, COLUMN, { ...VIEW_DEFAULTS.column, width });
}
const columnsFn = eachItem(columnFn);

const STYLE: Shape = { order: ["bg", "fg", "bold", "italic", "strike", "underline"] };
const styleFn = (v: unknown): unknown => shape(v, STYLE);

const VIEW: Shape = {
  order: ["$schema", "specVersion", "name", "title", "description", "mode", "tree", "rows", "columns", "sort", "filter", "rules", "panel", "crosstab"],
  nested: {
    tree: (v) => shape(v, { order: ["types", "expandDepth", "showTypeBadge", "showOutline"], defaults: VIEW_DEFAULTS.tree }),
    rows: (v) => shape(v, { order: ["height", "grayOutUnavailable"], defaults: VIEW_DEFAULTS.rows }),
    columns: columnsFn,
    sort: eachItem((v) => shape(v, { order: ["field", "dir", "collation"], defaults: VIEW_DEFAULTS.sort })),
    filter: (v) => shape(v, { order: ["types", "expr", "ancestors"], defaults: VIEW_DEFAULTS.filter }),
    rules: eachItem((v) =>
      shape(v, { order: ["id", "description", "types", "when", "target", "fields", "style", "stop"], defaults: VIEW_DEFAULTS.rule, nested: { style: styleFn } }),
    ),
    panel: (v) =>
      shape(v, {
        order: ["width", "types"],
        nested: { types: eachValue((t) => shape(t, { order: ["columns", "collapsed"], nested: { columns: columnsFn } })) },
      }),
    crosstab: (v) =>
      shape(v, {
        order: ["sourceType", "key", "keys", "keyLabel", "value", "fn", "columnWidth", "format", "rowTotal", "columnTotal", "editable"],
        defaults: VIEW_DEFAULTS.crosstab,
        nested: { keys: (k) => shape(k, { order: ["from", "to", "step"] }), format: formatFn },
        dropEmpty: ["format"],
      }),
  },
  dropEmpty: ["tree", "rows", "filter", "panel"],
};

function stringify(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** 構造検証（V16）を通った View 定義の JSON を書き出す。 */
export function formatView(view: unknown): string {
  return stringify(shape(view, VIEW));
}

/** marks の項目を残すかどうか（V11 の削除）。`field` がなければレコード単位の判定。 */
export type MarkFilter = (record: string, field?: string) => boolean;

/** 構造検証（V16）を通った marks の JSON を書き出す。`keep` が false を返す項目を削除する。 */
export function formatMarks(marks: unknown, keep: MarkFilter = () => true): string {
  const records = (v: unknown): unknown => {
    if (!isObject(v)) return v;
    const out: Obj = {};
    for (const id of Object.keys(v).sort(compareCodePoints)) {
      if (!keep(id)) continue;
      const cells = (c: unknown): unknown => {
        if (!isObject(c)) return c;
        const kept: Obj = {};
        for (const field of Object.keys(c).sort(compareCodePoints)) {
          if (keep(id, field)) define(kept, field, shape(c[field], { order: ["style", "note"], nested: { style: styleFn } }));
        }
        return kept;
      };
      define(out, id, shape(v[id], { order: ["height", "style", "note", "cells"], nested: { style: styleFn, cells }, dropEmpty: ["cells"] }));
    }
    return out;
  };
  return stringify(shape(marks, { order: ["$schema", "specVersion", "view", "records"], nested: { records } }));
}
