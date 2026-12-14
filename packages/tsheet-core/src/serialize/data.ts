// data.jsonl の書き出し（本体仕様 §11.1）と、未正規化の検出（D20、§12.2）・識別子の除去の通知（D23、§2.5）。
//
// 書き出しの規則：
//  - 1 行 1 レコード。キーは id, type, parent, order, created, updated, createdBy, updatedBy, values の順（あるものだけ）。
//    values のキーはコードポイント順。空でも `{}`。
//  - `JSON.stringify` で出力する（空白なし、非 ASCII はそのまま、孤立サロゲートは `\udxxx`、`-0` は `0`、数値は最短表現）。
//  - 値はスキーマのフィールドの保存形式に正規化する（value/normalize.ts）。正規化できない値（D10）は入力のまま。
//    スキーマにないフィールド（D15）とスキーマにない型（D03）のレコードの値は、そのまま残す。
//  - rollup（`whenNoSource: "input"` を除く）と formula のフィールドの保存値は書き出さない（規則 5）。
//  - order は読んだ値のまま（規則 8）。
//  - `settings.privacy.recordActors: false` なら createdBy / updatedBy を除く（§2.5）。
//  - 行は id のコードポイント順。id が重複した行（D02）は両方残し、同じ id の中では元の行順（規則 9）。
//  - 解析できない行（D01）は元のテキストのまま、レコードの行の後ろに元の行順で置く。空行とコンフリクトマーカーの行（D22）は書き出さない（規則 9）。
//  - 末尾にも改行を置く。0 行なら空文字列。
import type { Diagnostic, PartPath } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import type { DataRecord, InvalidLine } from "../load/data.ts";
import { splitLines } from "../load/lines.ts";
import type { FieldDef, SchemaModel, TypeDef } from "../schema/model.ts";
import { normalizeValue } from "../value/normalize.ts";

/** システム項目を含むレコードのキーの順（§11.1 規則 2）。values は別に扱う。 */
const HEAD_KEYS = ["id", "type", "parent", "order", "created", "updated", "createdBy", "updatedBy"] as const;
const ACTOR_KEYS: ReadonlySet<string> = new Set(["createdBy", "updatedBy"]);

export interface SerializeRecordOptions {
  /** createdBy / updatedBy を除く（`recordActors: false`）。 */
  readonly stripActors?: boolean;
}

function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** 保存値を書き出さない計算フィールドか（§11.1 規則 5）。継承の入力値と `whenNoSource: "input"` の入力値は書き出す。 */
function isComputedOnly(field: FieldDef): boolean {
  const c = field.computed;
  if (c === undefined) return false;
  if (c.kind === "formula") return true;
  if (c.kind === "rollup") return c.whenNoSource !== "input";
  return false;
}

/**
 * 1 レコードを正規化した 1 行（改行なし）にする。
 * @param type レコードの型。スキーマにない型、またはスキーマを読めなかった場合は undefined（値を正規化しない）
 */
export function serializeRecord(record: DataRecord, type: TypeDef | undefined, opts: SerializeRecordOptions = {}): string {
  const out: Record<string, unknown> = {};
  for (const key of HEAD_KEYS) {
    if (opts.stripActors === true && ACTOR_KEYS.has(key)) continue;
    const value = record[key];
    if (value === undefined) continue;
    define(out, key, value);
  }
  const values: Record<string, unknown> = {};
  for (const key of Object.keys(record.values).sort(compareCodePoints)) {
    const raw: unknown = record.values[key];
    const field = type?.fieldIndex.get(key);
    if (field === undefined) {
      define(values, key, raw);
      continue;
    }
    if (isComputedOnly(field)) continue;
    define(values, key, normalizeValue(field, raw).value);
  }
  define(out, "values", values);
  return JSON.stringify(out);
}

/** data.jsonl を書き出すための入力。 */
export interface DataSource {
  /** D01 の行を除くすべてのレコード（D02 を含む）。 */
  readonly records: readonly DataRecord[];
  readonly invalidLines: readonly InvalidLine[];
  /** スキーマを読めなかった場合は undefined。 */
  readonly schema: SchemaModel | undefined;
  readonly stripActors: boolean;
}

function isBlank(text: string): boolean {
  return /^[ \t]*$/.test(text);
}

/** 書き出すレコードの順（id のコードポイント順、同じ id は行順）。 */
function sortedRecords(records: readonly DataRecord[]): DataRecord[] {
  return [...records].sort((a, b) => compareCodePoints(a.id, b.id) || a.line - b.line);
}

/** 書き出す D01 の行（空行とコンフリクトマーカーの行を除く。行順）。 */
function keptInvalidLines(invalidLines: readonly InvalidLine[]): InvalidLine[] {
  return invalidLines.filter((l) => !l.conflictMarker && !isBlank(l.text)).sort((a, b) => a.line - b.line);
}

/** data.jsonl を正規化したテキストにする。 */
export function serializeData(src: DataSource): string {
  const lines: string[] = [];
  for (const record of sortedRecords(src.records)) {
    lines.push(serializeRecord(record, src.schema?.typeIndex.get(record.type), { stripActors: src.stripActors }));
  }
  for (const l of keptInvalidLines(src.invalidLines)) lines.push(l.text);
  return lines.map((l) => `${l}\n`).join("");
}

/** パート単位の D20 の原因。 */
export type LayoutCause = "bom" | "crlf" | "finalNewline" | "blankLine" | "lineOrder";

/**
 * 未正規化の検出（D20）。
 *  - 正規化すると内容が変わるレコード行ごとに 1 件（`detail.reason: "record"`）。識別子の除去だけで変わる行は D23 に任せ、D20 にしない。
 *  - 行の並び・CRLF・BOM・末尾改行の欠落・空行は、パートごとに 1 件（`detail.reason: "layout"`、`detail.causes`）。
 * コンフリクトマーカーの行（D22）は対象にしない（読み取り専用で開くため）。
 */
export function normalizationDiagnostics(text: string, part: PartPath, src: DataSource): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const lines = splitLines(text);
  for (const record of src.records) {
    const expected = serializeRecord(record, src.schema?.typeIndex.get(record.type));
    if (lines[record.line - 1] === expected) continue;
    diagnostics.push({
      code: "D20",
      severity: "warning",
      message: `${record.line} 行目のレコード ${record.id} は正規化されていません（次回の保存時に正規化されます）`,
      at: { node: record.id, part, line: record.line },
      detail: { reason: "record" },
    });
  }

  const causes: LayoutCause[] = [];
  if (text.startsWith("\uFEFF")) causes.push("bom");
  if (text.includes("\r\n")) causes.push("crlf");
  if (text !== "" && !text.endsWith("\n")) causes.push("finalNewline");
  const markers = new Set(src.invalidLines.filter((l) => l.conflictMarker).map((l) => l.line));
  if (src.invalidLines.some((l) => !l.conflictMarker && isBlank(l.text))) causes.push("blankLine");
  const actual = lines.map((_, i) => i + 1).filter((n) => !markers.has(n) && !isBlank(lines[n - 1] ?? ""));
  const expectedOrder = [...sortedRecords(src.records).map((r) => r.line), ...keptInvalidLines(src.invalidLines).map((l) => l.line)];
  if (actual.length !== expectedOrder.length || actual.some((n, i) => n !== expectedOrder[i])) causes.push("lineOrder");
  if (causes.length > 0) {
    diagnostics.push({
      code: "D20",
      severity: "warning",
      message: `${part} の行の並びまたは改行が正規化されていません（次回の保存時に正規化されます）`,
      at: { part },
      detail: { reason: "layout", causes },
    });
  }
  return diagnostics;
}

/** `recordActors: false` のワークブックで createdBy / updatedBy を持つレコード（D23）。行順。 */
export function actorDiagnostics(records: readonly DataRecord[], part: PartPath): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const record of records) {
    const keys = [...ACTOR_KEYS].filter((k) => record[k as "createdBy" | "updatedBy"] !== undefined);
    if (keys.length === 0) continue;
    diagnostics.push({
      code: "D23",
      severity: "info",
      message: `レコード ${record.id} の ${keys.join("・")} は、recordActors が false のため次回の保存時に除去されます`,
      at: { node: record.id, part, line: record.line },
      detail: { reason: "recordActors", keys },
    });
  }
  return diagnostics;
}

/** マニフェストの settings から、識別子を除くかどうかを読む（`privacy.recordActors === false`）。 */
export function shouldStripActors(settings: Readonly<Record<string, unknown>>): boolean {
  const privacy = settings["privacy"];
  return typeof privacy === "object" && privacy !== null && (privacy as Record<string, unknown>)["recordActors"] === false;
}
