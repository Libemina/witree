// L-10: View の書き出し（View 仕様 §10）で省く既定値の表（VIEW_DEFAULTS）が、メタスキーマ（meta/view.v0.1.json）の
// `default` と食い違わないことを確かめる。メタスキーマにある `default` はすべて表にあり、値も同じでなければならない。
// 表にだけある既定値（expandDepth 1、rows.height "auto"、列幅、crosstab の columnWidth・keys、format の各既定値）は
// 仕様の表に固定の値で書かれたもので、メタスキーマには `default` がない。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { VIEW_DEFAULTS } from "../packages/tsheet-core/src/serialize/view.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const meta = JSON.parse(readFileSync(join(root, "meta", "view.v0.1.json"), "utf8")) as Record<string, unknown>;

type Obj = Record<string, unknown>;

function at(path: readonly string[]): Obj {
  let node: unknown = meta;
  for (const key of path) node = (node as Obj)[key];
  return node as Obj;
}

/** メタスキーマのオブジェクト定義の `properties` から `default` を集める。 */
function metaDefaults(path: readonly string[]): Obj {
  const props = at([...path, "properties"]);
  const out: Obj = {};
  for (const [key, def] of Object.entries(props)) {
    if (Object.hasOwn(def as Obj, "default")) out[key] = (def as Obj)["default"];
  }
  return out;
}

const CASES: [string, readonly string[], Obj][] = [
  ["tree", ["properties", "tree"], VIEW_DEFAULTS.tree],
  ["rows", ["properties", "rows"], VIEW_DEFAULTS.rows],
  ["column", ["$defs", "column"], VIEW_DEFAULTS.column],
  ["format", ["$defs", "format"], VIEW_DEFAULTS.format],
  ["sort", ["properties", "sort", "items"], VIEW_DEFAULTS.sort],
  ["filter", ["properties", "filter"], VIEW_DEFAULTS.filter],
  ["rule", ["$defs", "rule"], VIEW_DEFAULTS.rule],
  ["crosstab", ["properties", "crosstab"], VIEW_DEFAULTS.crosstab],
  ["style", ["$defs", "style"], {}],
  ["panel", ["properties", "panel"], {}],
];

for (const [name, path, table] of CASES) {
  test(`${name}：メタスキーマの default はすべて VIEW_DEFAULTS にあり、値が一致する`, () => {
    const fromMeta = metaDefaults(path);
    for (const [key, value] of Object.entries(fromMeta)) expect({ [key]: table[key] }).toEqual({ [key]: value });
  });
}
