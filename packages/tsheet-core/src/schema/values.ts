// `default` の値がフィールドの型・制約に適合するか（S09、本体仕様 §6.2 の保存形式）。
// 自己完結した検査で、Host を必要としない。
//
// 前提と保守的な解釈（PR の「仕様の確認事項」にも記載）：
//  - null は全型で適合（§7 の「明示的な空」）。required との組み合わせは D11 の領分とする。
//  - string の `format`（hostname / ipv4 …）の受理と正規化は値の検証（L-07）に委ね、ここでは検査しない。
//  - string の空文字は保存時に null へ正規化される（§7）ので適合とする。
//  - enum の `deprecated: true` の値は「既存データ上の値としては有効」（§6.4）なので不適合にしない。
//  - ref は UUIDv4（小文字）の形式だけを見て、参照先の存在は確認しない。
//
// `min` / `max` との比較は §6.2 の規則に従う（datetime は UTC に換算した時刻の順。datetime.ts）。
// `min` / `max` そのものの問題（保存形式でない・min > max）は checkBounds で S09 として報告し、
// default の検査では読めない境界を比べず、min > max のフィールドでは範囲を比べない（連鎖抑止）。
import { compareInstants, isValidDate, parseDateTime, type DateTimeInstant } from "../datetime.ts";
import { compareDecimal, parseDecimal, type Decimal } from "../decimal.ts";
import { ucs2length } from "../meta-runtime.ts";
import { compileRegex } from "../regex.ts";
import type { EnumValue, FieldDef } from "./model.ts";

/** `default` の違反の種類。 */
export type DefaultViolation =
  | "jsonType"
  | "integer"
  | "min"
  | "max"
  | "minLength"
  | "maxLength"
  | "pattern"
  | "scale"
  | "decimalFormat"
  | "dateFormat"
  | "datetimeFormat"
  | "enumValue"
  | "duplicate"
  | "refFormat"
  | "docPath";

/** `min` / `max` そのものの問題（S09、§6.2）。 */
export type BoundProblem =
  | { readonly reason: "boundInvalid"; readonly bound: "min" | "max"; readonly value: string }
  | { readonly reason: "boundOrder"; readonly min: number | string; readonly max: number | string };

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** 範囲の検査に使う、読めた境界と比較関数。読めない境界は undefined。 */
interface Range<T> {
  readonly min: T | undefined;
  readonly max: T | undefined;
  readonly compare: (a: T, b: T) => number;
}

type RangedField = Extract<FieldDef, { type: "number" | "decimal" | "date" | "datetime" }>;

function compareNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function rangeOf(field: RangedField): Range<number> | Range<Decimal> | Range<string> | Range<DateTimeInstant> {
  switch (field.type) {
    case "number":
      return { min: field.min, max: field.max, compare: compareNumbers };
    case "decimal": {
      // decimal の min / max の形式はメタスキーマ（decimalString）で確認済み。万一読めない場合は検査しない。
      const read = (s: string | undefined): Decimal | undefined => (s === undefined ? undefined : parseDecimal(s));
      return { min: read(field.min), max: read(field.max), compare: compareDecimal };
    }
    case "date": {
      // date はコードポイント順が日付順と一致する（§6.2）。
      const read = (s: string | undefined): string | undefined => (s !== undefined && isValidDate(s) ? s : undefined);
      return { min: read(field.min), max: read(field.max), compare: compareStrings };
    }
    case "datetime": {
      const read = (s: string | undefined): DateTimeInstant | undefined => (s === undefined ? undefined : parseDateTime(s));
      return { min: read(field.min), max: read(field.max), compare: compareInstants };
    }
  }
}

function isRanged(field: FieldDef): field is RangedField {
  return field.type === "number" || field.type === "decimal" || field.type === "date" || field.type === "datetime";
}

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

/**
 * 値を `min` / `max` と比べる。読めない境界は比べない。min > max のフィールドは boundOrder で報告済みなので比べない（連鎖抑止）。
 */
function checkRange<T>(range: Range<T>, value: T): DefaultViolation | undefined {
  const { min, max, compare } = range;
  if (min !== undefined && max !== undefined && compare(min, max) > 0) return undefined;
  if (min !== undefined && compare(value, min) < 0) return "min";
  if (max !== undefined && compare(value, max) > 0) return "max";
  return undefined;
}

function checkString(field: Extract<FieldDef, { type: "string" }>, value: string): DefaultViolation | undefined {
  // 空文字は保存時に null へ正規化される（§7）ので制約は見ない。
  if (value === "") return undefined;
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

function checkNumber(field: Extract<FieldDef, { type: "number" }>, value: number): DefaultViolation | undefined {
  if (!Number.isFinite(value)) return "jsonType";
  if (field.integer && !Number.isInteger(value)) return "integer";
  return checkRange(rangeOf(field) as Range<number>, value);
}

function checkDecimal(field: Extract<FieldDef, { type: "decimal" }>, value: string): DefaultViolation | undefined {
  const decimal = parseDecimal(value);
  if (decimal === undefined) return "decimalFormat";
  if (decimal.scale > field.scale) return "scale";
  return checkRange(rangeOf(field) as Range<Decimal>, decimal);
}

function checkEnum(values: readonly EnumValue[] | undefined, value: unknown, multiple: boolean): DefaultViolation | undefined {
  const allowed = values === undefined ? undefined : new Set(values.map((v) => v.value));
  const check = (item: unknown): DefaultViolation | undefined => {
    if (typeof item !== "string") return "jsonType";
    // `values` が未解決（enumRef が未定義）のときは列挙検査をスキップする（S09 undefinedEnumRef で報告済み）。
    if (allowed !== undefined && !allowed.has(item)) return "enumValue";
    return undefined;
  };
  if (!multiple) return check(value);
  if (!Array.isArray(value)) return "jsonType";
  const seen = new Set<string>();
  for (const item of value as unknown[]) {
    const violation = check(item);
    if (violation !== undefined) return violation;
    if (seen.has(item as string)) return "duplicate";
    seen.add(item as string);
  }
  return undefined;
}

function checkRef(value: unknown, multiple: boolean): DefaultViolation | undefined {
  const check = (item: unknown): DefaultViolation | undefined => {
    if (typeof item !== "string") return "jsonType";
    return UUID_V4.test(item) ? undefined : "refFormat";
  };
  if (!multiple) return check(value);
  if (!Array.isArray(value)) return "jsonType";
  const seen = new Set<string>();
  for (const item of value as unknown[]) {
    const violation = check(item);
    if (violation !== undefined) return violation;
    if (seen.has(item as string)) return "duplicate";
    seen.add(item as string);
  }
  return undefined;
}

/**
 * `default` の値がフィールドの型と制約に適合するかを調べ、違反があればその種類を返す。
 * 値は JSON.parse の結果（メタスキーマは `default` を any としている）なので unknown で受ける。
 */
export function checkDefaultValue(field: FieldDef, value: unknown): DefaultViolation | undefined {
  if (value === null) return undefined;
  switch (field.type) {
    case "string":
      return typeof value === "string" ? checkString(field, value) : "jsonType";
    case "number":
      return typeof value === "number" ? checkNumber(field, value) : "jsonType";
    case "decimal":
      return typeof value === "string" ? checkDecimal(field, value) : "jsonType";
    case "boolean":
      return typeof value === "boolean" ? undefined : "jsonType";
    case "date":
      if (typeof value !== "string") return "jsonType";
      if (!isValidDate(value)) return "dateFormat";
      return checkRange(rangeOf(field) as Range<string>, value);
    case "datetime": {
      if (typeof value !== "string") return "jsonType";
      const instant = parseDateTime(value);
      if (instant === undefined) return "datetimeFormat";
      return checkRange(rangeOf(field) as Range<DateTimeInstant>, instant);
    }
    case "enum":
      return checkEnum(field.values, value, field.multiple);
    case "ref":
      return checkRef(value, field.multiple);
    case "doc":
      if (typeof value !== "string") return "jsonType";
      return value.includes("..") ? "docPath" : undefined;
  }
}
