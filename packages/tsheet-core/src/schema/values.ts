// `default` の値がフィールドの型・制約に適合するか（S09、本体仕様 §6.2 の保存形式）。
// 自己完結した検査で、Host を必要としない。
//
// 型・保存形式・integer・min・max の規則は値の正規化（value/normalize.ts、D10）と共通にする。default は
// ノード作成時にレコードへ書き込まれ、そのとき正規化される（§6.1）ので、正規化できる値（例 scale 2 の "1.500"）は適合とする。
//
// 前提と保守的な解釈（PR の「仕様の確認事項」にも記載）：
//  - null は全型で適合（§7 の「明示的な空」）。required との組み合わせは D11 の領分とする。
//  - string の `format`（hostname / ipv4 …）の受理と正規化は値の検証（L-07）に委ね、ここでは検査しない。
//  - string の空文字は保存時に null へ正規化される（§7）ので適合とする。
//  - enum の `deprecated: true` の値は「既存データ上の値としては有効」（§6.4）なので不適合にしない。
//  - ref は UUIDv4（小文字）の形式だけを見て、参照先の存在は確認しない。
//
// `min` / `max` そのものの問題（保存形式でない・min > max）は checkBounds で S09 として報告し、
// default の検査では読めない境界を比べず、min > max のフィールドでは範囲を比べない（連鎖抑止。value/range.ts）。
import { ucs2length } from "../meta-runtime.ts";
import { compileRegex } from "../regex.ts";
import { normalizeValue, type ValueViolation } from "../value/normalize.ts";
import { isRanged, rangeOf, type Range } from "../value/range.ts";
import type { FieldDef } from "./model.ts";

/** `default` の違反の種類。値の違反（ValueViolation）に、string の長さ・pattern と doc のパスを足したもの。 */
export type DefaultViolation = ValueViolation | "minLength" | "maxLength" | "pattern" | "docPath";

/** `min` / `max` そのものの問題（S09、§6.2）。 */
export type BoundProblem =
  | { readonly reason: "boundInvalid"; readonly bound: "min" | "max"; readonly value: string }
  | { readonly reason: "boundOrder"; readonly min: number | string; readonly max: number | string };

/**
 * フィールドの `min` / `max` そのものを検査する（S09、§6.2）。
 * date / datetime で保存形式でない境界は boundInvalid（min → max の順）、両方読めて min > max なら boundOrder。
 */
export function checkBounds(field: FieldDef): BoundProblem[] {
  if (!isRanged(field)) return [];
  const problems: BoundProblem[] = [];
  const range = rangeOf(field) as Range<unknown>;
  if (field.type === "date" || field.type === "datetime") {
    if (field.min !== undefined && range.min === undefined) problems.push({ reason: "boundInvalid", bound: "min", value: field.min });
    if (field.max !== undefined && range.max === undefined) problems.push({ reason: "boundInvalid", bound: "max", value: field.max });
  }
  // 読めた境界は元の値も必ずある（field.min / field.max の検査は型の絞り込みのため）。
  if (field.min !== undefined && field.max !== undefined && range.min !== undefined && range.max !== undefined && range.compare(range.min, range.max) > 0) {
    problems.push({ reason: "boundOrder", min: field.min, max: field.max });
  }
  return problems;
}

/** string の長さと pattern（L-07 で値の検査にも入る予定の規則）。 */
function checkStringConstraints(field: Extract<FieldDef, { type: "string" }>, value: string): DefaultViolation | undefined {
  const length = ucs2length(value);
  if (field.minLength !== undefined && length < field.minLength) return "minLength";
  if (field.maxLength !== undefined && length > field.maxLength) return "maxLength";
  if (field.pattern !== undefined) {
    // 全体一致（§10.2）。制約に違反するパターン（S15）は検査しない。
    const re = compileRegex(field.pattern, field.patternFlags ?? "", "full");
    if (re !== undefined && !re.test(value)) return "pattern";
  }
  return undefined;
}

/**
 * `default` の値がフィールドの型と制約に適合するかを調べ、違反があればその種類を返す。
 * 値は JSON.parse の結果（メタスキーマは `default` を any としている）なので unknown で受ける。
 */
export function checkDefaultValue(field: FieldDef, value: unknown): DefaultViolation | undefined {
  const result = normalizeValue(field, value);
  if (!result.ok) return result.violation;
  const normalized = result.value;
  // 空文字は null に正規化されるので、制約は見ない。
  if (field.type === "string" && typeof normalized === "string") return checkStringConstraints(field, normalized);
  if (field.type === "doc" && typeof normalized === "string" && normalized.includes("..")) return "docPath";
  return undefined;
}
