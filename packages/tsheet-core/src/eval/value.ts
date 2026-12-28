// 式の評価中の値（本体仕様 §10.1・§10.4）。
//
// date・datetime は文字列のまま持つので、string と区別するために型の印を付ける。空値は null。
// decimal は固定小数点（decimal.ts）に、式の中の除算のための 2 つの情報を添える：
//  - `nominal`：名目の scale。除算以外では値の scale と同じ。除算の結果は予備桁ぶん細かいので、
//    `&` で文字列にするときはこの桁に丸める。
//  - `bias`：除算で切り捨てた向き。真の値は `value` より bias の向きにわずかにずれている（0 なら正確）。
//    最後の丸め（roundDecimalValue）で、ちょうど半分に見える値を正しい側に丸めるために使う。
import type { Value } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import { isValidDate, parseDateTime } from "../datetime.ts";
import { formatDecimal, parseDecimal, rescale, toNumber, type Decimal } from "../decimal.ts";
import type { ExprType } from "../expr/functions.ts";
import type { FieldDef } from "../schema/model.ts";

export type Bias = -1 | 0 | 1;

export interface NumberValue { readonly type: "number"; readonly value: number }
export interface DecimalValue { readonly type: "decimal"; readonly value: Decimal; readonly nominal: number; readonly bias: Bias }
export interface StringValue { readonly type: "string"; readonly value: string }
export interface BooleanValue { readonly type: "boolean"; readonly value: boolean }
export interface DateValue { readonly type: "date"; readonly value: string }
export interface DateTimeValue { readonly type: "datetime"; readonly value: string }
export interface ListValue { readonly type: "list"; readonly value: readonly string[] }

/** 評価中の値。null は空値。 */
export type RtValue = NumberValue | DecimalValue | StringValue | BooleanValue | DateValue | DateTimeValue | ListValue | null;

export type NumericValue = NumberValue | DecimalValue;

/**
 * number の値を作る。有限でなければ空（0 での除算・桁あふれ。§10.3「関数・演算子の詳細」）、−0 は 0 にそろえる。
 */
export function num(x: number): NumberValue | null {
  if (!Number.isFinite(x)) return null;
  return { type: "number", value: x === 0 ? 0 : x };
}

/** 正確な decimal の値。 */
export function dec(value: Decimal, bias: Bias = 0, nominal: number = value.scale): DecimalValue {
  return { type: "decimal", value, nominal, bias };
}

export function str(value: string): StringValue {
  return { type: "string", value };
}

export function bool(value: boolean): BooleanValue {
  return { type: "boolean", value };
}

export function date(value: string): DateValue {
  return { type: "date", value };
}

export function datetime(value: string): DateTimeValue {
  return { type: "datetime", value };
}

export function isNumeric(v: RtValue): v is NumericValue {
  return v !== null && (v.type === "number" || v.type === "decimal");
}

/** 数値を number にする（decimal との混在演算。§10.1）。 */
export function toNum(v: NumericValue): number {
  return v.type === "number" ? v.value : toNumber(v.value);
}

/** 静的な結果型が number のとき、decimal を number に変える（IF・COALESCE で number と decimal が混ざる場合）。 */
export function coerceTo(v: RtValue, type: ExprType | undefined): RtValue {
  if (type === "number" && v !== null && v.type === "decimal") return num(toNum(v));
  return v;
}

/** number を最短表現の 10 進として decimal にする（ROUND を 2 進の誤差に左右されずに行うため）。 */
export function decimalOfNumber(x: number): Decimal {
  const m = /^(-?)([0-9]+)(?:\.([0-9]+))?(?:e([+-][0-9]+))?$/.exec(String(x));
  if (m === null) throw new RangeError(`有限でない数: ${String(x)}`);
  const digits = (m[2] ?? "") + (m[3] ?? "");
  const exponent = Number(m[4] ?? "0") - (m[3] ?? "").length; // 値 = digits × 10^exponent
  const units = BigInt(digits) * (exponent > 0 ? 10n ** BigInt(exponent) : 1n);
  return { units: m[1] === "-" ? -units : units, scale: exponent < 0 ? -exponent : 0 };
}

/** number の文字列表現。JSON の最短表現と同じで、−0 は "0"（§11.1）。 */
export function numberText(x: number): string {
  return x === 0 ? "0" : String(x);
}

/**
 * decimal を `scale` 桁に四捨五入する（half-up）。除算で切り捨てた向き（bias）を考えに入れるので、
 * 予備桁を持った除算の結果も、真の値を 1 回だけ丸めたのと同じになる。
 */
export function roundDecimalValue(v: DecimalValue, scale: number): Decimal {
  const { value, bias } = v;
  if (bias === 0 || scale >= value.scale) return rescale(value, scale);
  // 切り捨てた部分がちょうど半分のときだけ、真の値の側（bias の向き）で判定し直す。
  const unit = 10n ** BigInt(value.scale - scale);
  const rem = value.units % unit;
  const half = unit / 2n;
  const absRem = rem < 0n ? -rem : rem;
  if (absRem === half) {
    const q = value.units / unit; // 0 方向に切り捨て
    const positive = value.units > 0n;
    // 真の値の絶対値が半分より大きければ 0 から遠い方、小さければ 0 方向。
    const awayFromZero = positive ? bias > 0 : bias < 0;
    const units = awayFromZero ? q + (positive ? 1n : -1n) : q;
    return { units, scale };
  }
  return rescale(value, scale);
}

/** `&` で連結するときの文字列（§10.3「関数・演算子の詳細」）。空値と複数値は undefined。 */
export function textOf(v: RtValue): string | undefined {
  if (v === null) return undefined;
  switch (v.type) {
    case "number":
      return numberText(v.value);
    case "decimal": {
      const r = roundDecimalValue(v, v.nominal);
      return formatDecimal(r, v.nominal);
    }
    case "boolean":
      return v.value ? "TRUE" : "FALSE";
    case "string":
    case "date":
    case "datetime":
      return v.value;
    case "list":
      return undefined;
  }
}

/**
 * フィールドの実効値を式の値にする（§10.4「参照先のフィールドの型」）。enum・ref の単一は string、multiple は list。
 * 保存形式に合わない値（D10 の対象）と doc は空にする。
 */
export function fromFieldValue(field: FieldDef, value: Value | undefined): RtValue {
  if (value === null || value === undefined) return null;
  switch (field.type) {
    case "number":
      return typeof value === "number" ? num(value) : null;
    case "decimal": {
      const d = typeof value === "string" ? parseDecimal(value) : undefined;
      return d === undefined ? null : dec(d);
    }
    case "boolean":
      return typeof value === "boolean" ? bool(value) : null;
    case "string":
      return typeof value === "string" ? str(value) : null;
    case "date":
      return typeof value === "string" ? date(value) : null;
    case "datetime":
      return typeof value === "string" ? datetime(value) : null;
    case "enum":
    case "ref":
      if (field.multiple) return Array.isArray(value) && value.length > 0 ? { type: "list", value } : null;
      return typeof value === "string" ? str(value) : null;
    case "doc":
      return null;
  }
}

/** fromFieldValue と同じだが、実在しない日付・読めない日時も空にする（rollup の集計と unique の比較で使う）。 */
export function readableValue(field: FieldDef, value: Value | undefined): RtValue {
  const v = fromFieldValue(field, value);
  if (v?.type === "date" && !isValidDate(v.value)) return null;
  if (v?.type === "datetime" && parseDateTime(v.value) === undefined) return null;
  return v;
}

/** 比較演算子 `=` で等しい値が同じになるキー。 */
export function distinctKey(v: Exclude<RtValue, null>): string {
  switch (v.type) {
    case "number":
      return `n:${numberText(v.value)}`;
    case "decimal": {
      // 末尾の 0 を除いて、1.0 と 1.00 を同じにする。
      let { units, scale } = v.value;
      while (scale > 0 && units % 10n === 0n) {
        units /= 10n;
        scale -= 1;
      }
      return `d:${units.toString()}e-${String(scale)}`;
    }
    case "datetime": {
      const t = parseDateTime(v.value);
      return t === undefined ? `t:${v.value}` : `t:${String(t.minute)}:${String(t.second)}.${t.fraction}`;
    }
    case "boolean":
      return v.value ? "b:1" : "b:0";
    case "string":
    case "date":
      return `s:${v.value}`;
    case "list":
      return `l:${[...v.value].sort(compareCodePoints).join("\u0000")}`;
  }
}
