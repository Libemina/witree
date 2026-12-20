// serialize と contentHash（エンジン API 仕様 §4、本体仕様 §11.1、View 仕様 §10）。
//
// - data.jsonl（マニフェストの `data`）は §11.1 の規則で書き出す（serialize/data.ts）。パートがなければ空のパートとして書き出す。
// - View 定義と marks（マニフェストの `views`・`marks`）は View 仕様 §10 の形式で書き直す（serialize/view.ts）。
//   構造違反（V16）のものは元のテキストのまま。marks の V11 の項目の削除はスキーマを読めた場合だけ行う。
// - それ以外のパート（workbook.json・schema.json・doc の本文など）は元のテキストのまま（§11.1 の最後の段落）。
// - Host の時計・乱数は使わない（同じ入力に対して常に同じ出力）。
import type { Host, NodeId, PartMap, TypeName } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import { encodeUtf8 } from "../host/utf8.ts";
import type { LoadedWorkbook } from "../load/index.ts";
import { pack } from "../pack.ts";
import { stripBom, validateMarksJson, validateViewJson } from "../structure.ts";
import { isStaleMark } from "../view/validate.ts";
import { serializeData, shouldStripActors } from "./data.ts";
import { formatMarks, formatView, type MarkFilter } from "./view.ts";

export { actorDiagnostics, normalizationDiagnostics, serializeData, serializeRecord, shouldStripActors, type DataSource, type LayoutCause, type SerializeRecordOptions } from "./data.ts";
export { formatMarks, formatView, VIEW_DEFAULTS, type MarkFilter } from "./view.ts";

function define(target: PartMap, key: string, value: string): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** 読み込んだワークブックを正規化した `PartMap` にする。キーはパートのパスのコードポイント順。 */
export function serializeWorkbook(wb: LoadedWorkbook): PartMap {
  const { manifest, schema } = wb;
  const out = new Map<string, string>();
  for (const path of Object.keys(wb.parts)) out.set(path, wb.parts[path] ?? "");

  out.set(
    manifest.data,
    serializeData({ records: wb.records, invalidLines: wb.invalidLines, schema, stripActors: shouldStripActors(manifest.settings) }),
  );

  for (const path of manifest.views) {
    const text = wb.parts[path];
    if (text === undefined || !Object.hasOwn(wb.parts, path) || validateViewJson(text, path).length > 0) continue;
    out.set(path, formatView(JSON.parse(stripBom(text))));
  }

  const types = new Map<NodeId, TypeName>();
  for (const node of wb.nodes) types.set(node.id, node.type);
  const keep: MarkFilter = schema === undefined ? () => true : (id, field) => !isStaleMark(schema, types, id, field);
  for (const path of manifest.marks) {
    const text = wb.parts[path];
    if (text === undefined || !Object.hasOwn(wb.parts, path) || validateMarksJson(text, path).length > 0) continue;
    out.set(path, formatMarks(JSON.parse(stripBom(text)), keep));
  }

  const result: PartMap = {};
  for (const path of [...out.keys()].sort(compareCodePoints)) define(result, path, out.get(path) ?? "");
  return result;
}

/** `Host.hash(UTF-8(pack(parts)))`（エンジン API 仕様 §4）。`parts` には `serializeWorkbook` の結果を渡す。 */
export function contentHash(parts: PartMap, host: Pick<Host, "hash">): string {
  return host.hash(encodeUtf8(pack(parts)));
}
