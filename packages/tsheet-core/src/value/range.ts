// `min` / `max` による範囲の検査（本体仕様 §6.2）。スキーマの default の検査（S09）と値の検査（D10）で共有する。
//
// 比較の規則：number は数値の順、decimal は桁を揃えた値の順、date はコードポイント順（日付順と一致する）、
// datetime は UTC に換算した時刻の順（datetime.ts）。
import { compareInstants, isValidDate, parseDateTime, type DateTimeInstant } from "../datetime.ts";
import { compareDecimal, parseDecimal, type Decimal } from "../decimal.ts";
import type { FieldDef } from "../schema/model.ts";

/** 範囲の検査に使う、読めた境界と比較関数。読めない境界は undefined。 */
export interface Range<T> {
  readonly min: T | undefined;
  readonly max: T | undefined;
  readonly compare: (a: T, b: T) => number;
}

export type RangedField = Extract<FieldDef, { type: "number" | "decimal" | "date" | "datetime" }>;

function compareNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isRanged(field: FieldDef): field is RangedField {
  return field.type === "number" || field.type === "decimal" || field.type === "date" || field.type === "datetime";
}

export function rangeOf(field: Extract<RangedField, { type: "number" }>): Range<number>;
export function rangeOf(field: Extract<RangedField, { type: "decimal" }>): Range<Decimal>;
export function rangeOf(field: Extract<RangedField, { type: "date" }>): Range<string>;
export function rangeOf(field: Extract<RangedField, { type: "datetime" }>): Range<DateTimeInstant>;
export function rangeOf(field: RangedField): Range<number> | Range<Decimal> | Range<string> | Range<DateTimeInstant>;
export function rangeOf(field: RangedField): Range<number> | Range<Decimal> | Range<string> | Range<DateTimeInstant> {
  switch (field.type) {
    case "number":
      return { min: field.min, max: field.max, compare: compareNumbers };
    case "decimal": {
      // decimal の min / max の形式はメタスキーマ（decimalString）で確認済み。万一読めない場合は検査しない。
      const read = (s: string | undefined): Decimal | undefined => (s === undefined ? undefined : parseDecimal(s));
      return { min: read(field.min), max: read(field.max), compare: compareDecimal };
    }
    case "date": {
      const read = (s: string | undefined): string | undefined => (s !== undefined && isValidDate(s) ? s : undefined);
      return { min: read(field.min), max: read(field.max), compare: compareStrings };
    }
    case "datetime": {
      const read = (s: string | undefined): DateTimeInstant | undefined => (s === undefined ? undefined : parseDateTime(s));
      return { min: read(field.min), max: read(field.max), compare: compareInstants };
    }
  }
}

/**
 * 値を `min` / `max` と比べる。読めない境界は比べない。min > max のフィールドは S09（boundOrder）で報告済みなので
 * 比べない（連鎖抑止）。
 */
export function checkRange<T>(range: Range<T>, value: T): "min" | "max" | undefined {
  const { min, max, compare } = range;
  if (min !== undefined && max !== undefined && compare(min, max) > 0) return undefined;
  if (min !== undefined && compare(value, min) < 0) return "min";
  if (max !== undefined && compare(value, max) > 0) return "max";
  return undefined;
}
