// 演算子の値レベルの実装（本体仕様 §10.1・§10.2・§10.4）。構文木をたどる評価器（X-07）から呼ぶ。
//
//  - 空値を含む演算・比較の結果は空。
//  - number と decimal が混ざれば number に変換して計算する。decimal どうしは正確に計算し、
//    除算だけは予備桁（DECIMAL_GUARD_DIGITS）を持たせて切り捨て、最後の丸めで真の値の 1 回の丸めと同じになるようにする。
//  - number の結果が有限でなければ（0 での除算・桁あふれ）空。decimal の 0 での除算も空。
//  - 文字列の大小はコードポイント順、datetime は UTC に換算した時刻で比べる。
//  - 型の組み合わせは型検査（X-02）が保証する。合わない組み合わせが来た場合は空を返す。
import { compareCodePoints } from "../compare.ts";
import { addDays } from "../date.ts";
import { compareDateTime } from "../datetime.ts";
import * as D from "../decimal.ts";
import type { BinaryOperator } from "../expr/ast.ts";
import { bool, date, dec, isNumeric, num, str, textOf, toNum, type Bias, type DecimalValue, type RtValue } from "./value.ts";

/** decimal の除算で、結果の scale より細かく持つ桁数（§10.3「関数・演算子の詳細」）。 */
export const DECIMAL_GUARD_DIGITS = 10;

export interface OperatorEnv {
  /** 結果を保存するフィールドの decimal の scale（formula の保存先）。無い文脈では undefined。 */
  readonly decimalScale?: number;
}

type CompareOperator = "=" | "<>" | "<" | "<=" | ">" | ">=";

function sign(n: bigint): Bias {
  return n > 0n ? 1 : n < 0n ? -1 : 0;
}

/** 2 つのずれの向きを合わせる。逆向きなら打ち消し合うとみなして 0。 */
function combine(a: Bias, b: Bias): Bias {
  if (a === b || b === 0) return a;
  if (a === 0) return b;
  return 0;
}

function decimalAdd(a: DecimalValue, b: DecimalValue): DecimalValue {
  return dec(D.add(a.value, b.value), combine(a.bias, b.bias), Math.max(a.nominal, b.nominal));
}

function decimalNeg(a: DecimalValue): DecimalValue {
  return dec(D.neg(a.value), (-a.bias || 0) as Bias, a.nominal);
}

function decimalMul(a: DecimalValue, b: DecimalValue): DecimalValue {
  let bias: Bias = 0;
  if (a.bias !== 0 && b.bias === 0) bias = (a.bias * sign(b.value.units) || 0) as Bias;
  else if (b.bias !== 0 && a.bias === 0) bias = (b.bias * sign(a.value.units) || 0) as Bias;
  return dec(D.mul(a.value, b.value), bias, a.nominal + b.nominal);
}

/** decimal の除算。名目の scale は保存先の scale（無ければ被除数と除数の名目の scale の大きい方）。 */
export function decimalDiv(a: DecimalValue, b: DecimalValue, env: OperatorEnv = {}): DecimalValue | null {
  const nominal = env.decimalScale ?? Math.max(a.nominal, b.nominal);
  const q = D.divTruncate(a.value, b.value, nominal + DECIMAL_GUARD_DIGITS);
  if (q === undefined) return null;
  let bias: Bias = q.remainder;
  if (bias === 0 && b.bias === 0) bias = (a.bias * sign(b.value.units) || 0) as Bias;
  return dec(q.value, bias, nominal);
}

function arithmetic(op: "+" | "-" | "*" | "/", l: RtValue, r: RtValue, env: OperatorEnv): RtValue {
  if (l === null || r === null) return null;
  // date ± 数値（§10.4）。数値は小数部を 0 方向に切り捨てる。
  if (l.type === "date" && isNumeric(r) && (op === "+" || op === "-")) {
    const n = toNum(r);
    const out = addDays(l.value, op === "+" ? n : -n);
    return out === undefined ? null : date(out);
  }
  if (op === "+" && isNumeric(l) && r.type === "date") return arithmetic("+", r, l, env);
  if (!isNumeric(l) || !isNumeric(r)) return null;
  if (l.type === "decimal" && r.type === "decimal") {
    switch (op) {
      case "+":
        return decimalAdd(l, r);
      case "-":
        return decimalAdd(l, decimalNeg(r));
      case "*":
        return decimalMul(l, r);
      case "/":
        return decimalDiv(l, r, env);
    }
  }
  const x = toNum(l);
  const y = toNum(r);
  switch (op) {
    case "+":
      return num(x + y);
    case "-":
      return num(x - y);
    case "*":
      return num(x * y);
    case "/":
      return y === 0 ? null : num(x / y);
  }
}

/** 2 つの値の順序。比べられない組み合わせ（型が違う、datetime の形式が不正）は undefined。 */
export function compareValues(l: Exclude<RtValue, null>, r: Exclude<RtValue, null>): number | undefined {
  if (isNumeric(l) && isNumeric(r)) {
    if (l.type === "decimal" && r.type === "decimal") return D.compareDecimal(l.value, r.value);
    const x = toNum(l);
    const y = toNum(r);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (l.type !== r.type) return undefined;
  switch (l.type) {
    case "string":
    case "date":
      return compareCodePoints(l.value, r.value as string);
    case "datetime":
      return compareDateTime(l.value, r.value as string);
    case "boolean":
      return l.value === r.value ? 0 : l.value ? 1 : -1;
    default:
      return undefined;
  }
}

function compare(op: CompareOperator, l: RtValue, r: RtValue): RtValue {
  if (l === null || r === null) return null;
  // boolean の大小は比べない（§10.4）。
  if (l.type === "boolean" && op !== "=" && op !== "<>") return null;
  const c = compareValues(l, r);
  if (c === undefined) return null;
  switch (op) {
    case "=":
      return bool(c === 0);
    case "<>":
      return bool(c !== 0);
    case "<":
      return bool(c < 0);
    case "<=":
      return bool(c <= 0);
    case ">":
      return bool(c > 0);
    case ">=":
      return bool(c >= 0);
  }
}

/** 二項演算子。 */
export function binary(op: BinaryOperator, l: RtValue, r: RtValue, env: OperatorEnv = {}): RtValue {
  switch (op) {
    case "&": {
      const a = textOf(l);
      const b = textOf(r);
      return a === undefined || b === undefined ? null : str(a + b);
    }
    case "+":
    case "-":
    case "*":
    case "/":
      return arithmetic(op, l, r, env);
    default:
      return compare(op, l, r);
  }
}

/** 単項マイナス。 */
export function negate(v: RtValue): RtValue {
  if (v === null || !isNumeric(v)) return null;
  return v.type === "decimal" ? decimalNeg(v) : num(-v.value);
}
