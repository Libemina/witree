// decimal の固定小数点演算（本体仕様 §6.2・§8.1・§10.1・§10.2、X-03）。
//
// 値は「整数 units × 10^-scale」で表し、演算はすべて BigInt で行う。浮動小数点数を経由しないので、
// 実行環境に依存せず同じ結果になる。
//  - 加減乗は正確に計算する（結果の桁数は加減が max(sa, sb)、乗が sa + sb）。
//  - 除算・avg・wavg・桁数の変更は、指定した scale に四捨五入（half-up）で丸める。
//    負数は 0 から遠い方に丸める（−2.5 → −3。Excel の ROUND と同じ）。
//  - 0 での除算と、重みの合計が 0 の wavg は undefined（空）を返す。式の中での意味は評価器（X-07）が決める。
//  - 空値を除くこと、number と混ざったときの変換（§10.1）の判断は呼び出し側が行う。

/** decimal の値。値は `units × 10^-scale`。変更しない値として扱う。 */
export interface Decimal {
  readonly units: bigint;
  readonly scale: number;
}

/** 保存形式（§6.2）。メタスキーマの decimalString と同じ。 */
const STORED = /^-?(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
/** 式の数値リテラル（§10.1 の字句規則）。符号を持たず、先頭のゼロを許す。 */
const LITERAL = /^([0-9]+)(?:\.([0-9]+))?$/;

function assertScale(scale: number): void {
  if (!Number.isInteger(scale) || scale < 0) throw new RangeError(`decimal の scale が不正: ${String(scale)}`);
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

function abs(n: bigint): bigint {
  return n < 0n ? -n : n;
}

/** n / d を整数に四捨五入する（0 から遠い方へ）。d は 0 でないこと。 */
function divRound(n: bigint, d: bigint): bigint {
  const q = n / d; // BigInt の除算は 0 方向への切り捨て
  const r = n % d;
  if (2n * abs(r) >= abs(d)) return (n < 0n) === (d < 0n) ? q + 1n : q - 1n;
  return q;
}

function make(units: bigint, scale: number): Decimal {
  return { units, scale };
}

function fromParts(negative: boolean, intPart: string, fraction: string | undefined): Decimal {
  const frac = fraction ?? "";
  const units = BigInt(intPart + frac);
  return make(negative ? -units : units, frac.length);
}

/** 保存形式の 10 進文字列（§6.2、例 `"-1234.50"`）を読む。形式に合わなければ undefined。小数桁はそのまま保つ。 */
export function parseDecimal(text: string): Decimal | undefined {
  const m = STORED.exec(text);
  if (m === null) return undefined;
  return fromParts(text.startsWith("-"), m[1] ?? "0", m[2]);
}

/** 式の数値リテラルの原文（`NumberNode.text`、例 `"007.50"`）を読む。形式に合わなければ undefined。 */
export function parseDecimalLiteral(text: string): Decimal | undefined {
  const m = LITERAL.exec(text);
  if (m === null) return undefined;
  return fromParts(false, m[1] ?? "0", m[2]);
}

/** `scale` 桁に四捨五入する。桁を増やす場合は正確。 */
export function rescale(x: Decimal, scale: number): Decimal {
  assertScale(scale);
  if (scale === x.scale) return x;
  if (scale > x.scale) return make(x.units * pow10(scale - x.scale), scale);
  return make(divRound(x.units, pow10(x.scale - scale)), scale);
}

/** `scale` 桁に四捨五入した保存形式の文字列にする。ゼロに `-` は付けない。 */
export function formatDecimal(x: Decimal, scale: number): string {
  const { units } = rescale(x, scale);
  const digits = abs(units).toString().padStart(scale + 1, "0");
  const sign = units < 0n ? "-" : "";
  if (scale === 0) return sign + digits;
  return `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function align(a: Decimal, b: Decimal): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [a.units * pow10(scale - a.scale), b.units * pow10(scale - b.scale), scale];
}

/** a + b（正確）。 */
export function add(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(a, b);
  return make(x + y, scale);
}

/** a − b（正確）。 */
export function sub(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(a, b);
  return make(x - y, scale);
}

/** a × b（正確）。 */
export function mul(a: Decimal, b: Decimal): Decimal {
  return make(a.units * b.units, a.scale + b.scale);
}

/** −x（正確）。 */
export function neg(x: Decimal): Decimal {
  return make(-x.units, x.scale);
}

/** a ÷ b を `scale` 桁に四捨五入する（丸めは 1 回だけ）。b が 0 なら undefined。 */
export function div(a: Decimal, b: Decimal, scale: number): Decimal | undefined {
  assertScale(scale);
  if (b.units === 0n) return undefined;
  // (ua·10^-sa) / (ub·10^-sb) · 10^scale = ua·10^(sb+scale) / (ub·10^sa)
  return make(divRound(a.units * pow10(b.scale + scale), b.units * pow10(a.scale)), scale);
}

/**
 * a ÷ b を `scale` 桁で 0 方向に切り捨てる。`remainder` は切り捨てた部分の符号（真の値 − 結果。0 なら割り切れた）。
 * 式の中の除算（X-05）が、予備桁を持たせて途中の値を丸めないために使う。b が 0 なら undefined。
 */
export function divTruncate(a: Decimal, b: Decimal, scale: number): { value: Decimal; remainder: -1 | 0 | 1 } | undefined {
  assertScale(scale);
  if (b.units === 0n) return undefined;
  const n = a.units * pow10(b.scale + scale);
  const d = b.units * pow10(a.scale);
  const q = n / d;
  const r = n % d;
  if (r === 0n) return { value: make(q, scale), remainder: 0 };
  // 0 方向への切り捨てなので、真の値は q より 0 から遠い側にある。
  return { value: make(q, scale), remainder: (n < 0n) === (d < 0n) ? 1 : -1 };
}

/**
 * 小数点以下 `digits` 桁に四捨五入する（half-up、負数は 0 から遠い方）。`digits` は負でもよい（−2 なら 100 の位）。
 * 桁が足りていれば x をそのまま返す。結果の scale は max(digits, 0)。`ROUND`（§10.3）が使う。
 */
export function roundTo(x: Decimal, digits: number): Decimal {
  if (!Number.isInteger(digits)) throw new RangeError(`桁数が整数でない: ${String(digits)}`);
  if (digits >= x.scale) return x;
  const q = divRound(x.units, pow10(x.scale - digits));
  return digits >= 0 ? make(q, digits) : make(q * pow10(-digits), 0);
}

/** 総和（正確）。空なら 0（scale 0）。 */
export function sum(values: readonly Decimal[]): Decimal {
  let total = make(0n, 0);
  for (const v of values) total = add(total, v);
  return total;
}

/** 平均を `scale` 桁に四捨五入する。空なら undefined。 */
export function avg(values: readonly Decimal[], scale: number): Decimal | undefined {
  assertScale(scale);
  if (values.length === 0) return undefined;
  return div(sum(values), make(BigInt(values.length), 0), scale);
}

/** 加重平均 Σ(値×重み) ÷ Σ重み を `scale` 桁に四捨五入する。空、または重みの合計が 0 なら undefined。 */
export function wavg(pairs: readonly (readonly [value: Decimal, weight: Decimal])[], scale: number): Decimal | undefined {
  assertScale(scale);
  let numerator = make(0n, 0);
  let weights = make(0n, 0);
  for (const [value, weight] of pairs) {
    numerator = add(numerator, mul(value, weight));
    weights = add(weights, weight);
  }
  return div(numerator, weights, scale);
}

/** 大小の比較（−1 / 0 / 1）。桁数が違っても値で比べる（`1.0` と `1.00` は等しい）。 */
export function compareDecimal(a: Decimal, b: Decimal): -1 | 0 | 1 {
  const [x, y] = align(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** number への変換（§10.1 の number との混在演算用）。10 進文字列からの変換なので環境に依存しない。 */
export function toNumber(x: Decimal): number {
  const n = Number(formatDecimal(x, x.scale));
  return n === 0 ? 0 : n; // -0 を出さない
}
