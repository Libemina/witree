// 保存値の検査（D10・D15、本体仕様 §6.2・§12.2）。
//
// - D10 は data.jsonl のレコードと `workbook.json` の `params`（§3.1）を対象にする。
// - D15（スキーマにないフィールド）は data.jsonl のレコードだけを対象にする。`params` の未知のキーは S13 で報告する。
// - レコードの値は書き換えない（正規化した値を書き出すのは serialize の役割）。
// - スキーマにない型のレコード（D03）は対象外。
// - 計算結果（rollup / formula）の型の不適合は評価の役割で、ここでは保存値だけを見る。
import type { Diagnostic, FieldId, NodeId, PartPath, TypeName } from "../api.ts";
import type { SchemaModel, TypeDef } from "../schema/model.ts";
import { normalizeValue, type ValueViolation } from "./normalize.ts";

export const VALUE_DIAGNOSTIC_CODE = "D10";
export const UNKNOWN_FIELD_DIAGNOSTIC_CODE = "D15";

/** D10 の違反の種類ごとのメッセージ（formula の結果の D10 でも使う）。 */
export const VALUE_VIOLATION_MESSAGES: Readonly<Record<ValueViolation, string>> = {
  jsonType: "値の型がフィールドの型と一致しません",
  notFinite: "NaN・Infinity は number の値にできません",
  integer: "integer のフィールドに整数でない値があります",
  min: "値が min より小さくなっています",
  max: "値が max より大きくなっています",
  scale: "decimal の小数桁が scale を超えています",
  decimalFormat: "decimal の保存形式（10 進文字列）ではありません",
  dateFormat: "date の保存形式（実在する YYYY-MM-DD）ではありません",
  datetimeFormat: "datetime の保存形式（オフセット付きの RFC 3339）ではありません",
  enumValue: "列挙値に定義されていない値です",
  duplicate: "配列に同じ値が重複しています",
  refFormat: "ref の値が UUIDv4（小文字）の形式ではありません",
  loneSurrogate: "対になっていないサロゲートを含んでいます",
  format: "format の形式に合っていません",
  cidrHostBits: "CIDR のホスト部が 0 ではありません（ネットワークアドレスで書いてください）",
  minLength: "文字数が minLength より少なくなっています",
  maxLength: "文字数が maxLength を超えています",
  pattern: "pattern に一致しません",
};

/** 値の検査の対象。 */
export interface ValueSource {
  readonly values: Readonly<Record<FieldId, unknown>>;
  readonly node?: NodeId;
  readonly line?: number;
}

/** 1 つのコンテナ（型またはルート）の値を検査して D10 を返す。キーの順（入力の順）に並ぶ。 */
export function checkValues(type: TypeDef, source: ValueSource, part: PartPath): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const key of Object.keys(source.values)) {
    const field = type.fieldIndex.get(key);
    if (field === undefined) continue;
    const raw = source.values[key];
    const result = normalizeValue(field, raw);
    if (result.ok) continue;
    const at: NonNullable<Diagnostic["at"]> = {};
    if (source.node !== undefined) at.node = source.node;
    at.field = key;
    at.part = part;
    if (source.line !== undefined) at.line = source.line;
    diagnostics.push({
      code: VALUE_DIAGNOSTIC_CODE,
      severity: "error",
      message: `${key}：${VALUE_VIOLATION_MESSAGES[result.violation]}`,
      at,
      detail: { reason: result.violation, value: raw },
    });
  }
  return diagnostics;
}

/** data.jsonl のレコード（id ごとに最初のもの）。 */
export interface ValueRecord {
  readonly id: NodeId;
  readonly type: TypeName;
  readonly values: Readonly<Record<FieldId, unknown>>;
  readonly line: number;
}

/**
 * 保存値を検査する。順序は params → レコード（入力の順）。
 * @param paramsPart params を持つパート（`workbook.json`）
 */
export function validateStoredValues(
  schema: SchemaModel,
  input: { readonly params: Readonly<Record<FieldId, unknown>>; readonly paramsPart: PartPath; readonly records: readonly ValueRecord[]; readonly dataPart: PartPath },
): Diagnostic[] {
  const diagnostics = checkValues(schema.root, { values: input.params }, input.paramsPart);
  for (const record of input.records) {
    const type = schema.typeIndex.get(record.type);
    if (type === undefined) continue;
    diagnostics.push(...checkValues(type, { values: record.values, node: record.id, line: record.line }, input.dataPart));
  }
  return diagnostics;
}

/**
 * レコードの `values` のうち、型のフィールド定義にないキーごとに D15 を返す。順序はレコード → キー（どちらも入力の順）。
 * 値が null でもキーがあれば対象にする。
 */
export function validateUnknownFields(schema: SchemaModel, input: { readonly records: readonly ValueRecord[]; readonly dataPart: PartPath }): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const record of input.records) {
    const type = schema.typeIndex.get(record.type);
    if (type === undefined) continue;
    for (const key of Object.keys(record.values)) {
      if (type.fieldIndex.has(key)) continue;
      diagnostics.push({
        code: UNKNOWN_FIELD_DIAGNOSTIC_CODE,
        severity: "warning",
        message: `型 "${record.type}" にフィールド "${key}" がありません（値は保持します）`,
        at: { node: record.id, field: key, part: input.dataPart, line: record.line },
        detail: { reason: "unknownField", value: record.values[key] },
      });
    }
  }
  return diagnostics;
}
