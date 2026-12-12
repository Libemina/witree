// 関数ライブラリ（本体仕様 §10.2・§10.3、X-05）。構文木をたどる評価器（X-07）から、評価済みの引数で呼ぶ。
//
//  - 引数の型と個数は型検査（X-02、expr/functions.ts の表）が保証する。合わない値が来た場合は空を返す。
//  - `COALESCE` と `ISBLANK` 以外は、引数に空値があると空を返す。ただし `AND` / `OR` は、FALSE / TRUE が
//    1 つでもあれば、ほかの引数が空でもその値を返す（§10.3）。
//  - IF・AND・OR を遅延評価するかは評価器が決める。副作用は無いので、ここで全引数を受け取っても結果は同じ。
//  - リテラルでない正規表現が制約に違反した場合は、空の代わりに LIMIT_EXCEEDED を返す。評価器はこれを空と E20 にする
//    （エンジン API 仕様 §9）。
import type { NodeId } from "../api.ts";
import { daysBetween, fiscalQuarter, fiscalYear, formatDate, makeDate, type ClockSnapshot, type FiscalSettings } from "../date.ts";
import { isValidDateTime } from "../datetime.ts";
import * as D from "../decimal.ts";
import type { ExprType } from "../expr/functions.ts";
import { cidrContains, parseIpv4, parseIpv6 } from "../net.ts";
import { compileRegex } from "../regex.ts";
import { simpleLower, simpleUpper } from "./casemap.ts";
import { compareValues, type OperatorEnv } from "./operators.ts";
import { bool, coerceTo, date, datetime, dec, isNumeric, num, roundDecimalValue, str, toNum, type RtValue } from "./value.ts";

/** 評価を打ち切るべき制限に達した（E20）。 */
export const LIMIT_EXCEEDED: unique symbol = Symbol("LIMIT_EXCEEDED");
export type FunctionResult = RtValue | typeof LIMIT_EXCEEDED;

/** ノード関数の文脈（§10.3「ノード」）。 */
export interface NodeContext {
  readonly id: NodeId;
  /** ルート直下を 1 とする深さ。位置が決まらなければ null。 */
  depth(): number | null;
  /** "1.2.3" 形式の階層番号。位置が決まらなければ null。 */
  outline(): string | null;
  readonly created?: string;
  readonly updated?: string;
  readonly createdBy?: string;
  readonly updatedBy?: string;
}

export interface FunctionEnv extends OperatorEnv {
  /** 全体再計算の開始時に読んだ今日と現在時刻（§10.2）。 */
  readonly clock: ClockSnapshot;
  readonly fiscal: FiscalSettings;
  /** ノードを文脈とする式のときだけある。 */
  readonly node?: NodeContext;
}

/**
 * 関数の実装。`resultType` は型検査が求めた呼び出しの結果型で、IF・COALESCE で number と decimal が
 * 混ざる場合（結果型 number）に decimal を number に変えるために使う。
 */
export type FunctionImpl = (args: readonly RtValue[], env: FunctionEnv, resultType?: ExprType) => FunctionResult;

function hasBlank(args: readonly RtValue[]): boolean {
  return args.some((a) => a === null);
}

/** 空の引数があれば空、そうでなければ f の結果。 */
function strict(f: (args: readonly Exclude<RtValue, null>[], env: FunctionEnv) => FunctionResult): FunctionImpl {
  return (args, env) => (hasBlank(args) ? null : f(args as readonly Exclude<RtValue, null>[], env));
}

function asString(v: RtValue | undefined): string | undefined {
  return v?.type === "string" ? v.value : undefined;
}

function asDate(v: RtValue | undefined): string | undefined {
  return v?.type === "date" ? v.value : undefined;
}

function asBoolean(v: RtValue | undefined): boolean | undefined {
  return v?.type === "boolean" ? v.value : undefined;
}

/** 数値の引数を、小数部を 0 方向に切り捨てた整数にする（ROUND の桁数、LEFT / RIGHT の文字数）。 */
function asInt(v: RtValue | undefined): number | undefined {
  if (v === undefined || !isNumeric(v)) return undefined;
  const n = Math.trunc(toNum(v));
  return Number.isFinite(n) ? n : undefined;
}

// ---------------------------------------------------------------------------
// 論理
// ---------------------------------------------------------------------------

const IF: FunctionImpl = (args, _env, resultType) => {
  const cond = asBoolean(args[0]);
  if (cond === undefined) return null;
  return coerceTo((cond ? args[1] : args[2]) ?? null, resultType);
};

/** AND / OR。`decisive` が 1 つでもあればその値、それ以外で空があれば空、すべて揃えば `!decisive`。 */
function logical(decisive: boolean): FunctionImpl {
  return (args) => {
    let blank = false;
    for (const a of args) {
      const b = asBoolean(a);
      if (b === decisive) return bool(decisive);
      if (b === undefined) blank = true;
    }
    return blank ? null : bool(!decisive);
  };
}

const NOT = strict(([x]) => {
  const b = asBoolean(x);
  return b === undefined ? null : bool(!b);
});

/** 空値か。複数値の空配列も空とみなす（保存時は null に正規化される。§11.1）。 */
function isBlankValue(v: RtValue | undefined): boolean {
  return v === null || v === undefined || (v.type === "list" && v.value.length === 0);
}

const ISBLANK: FunctionImpl = ([x]) => bool(isBlankValue(x));

const COALESCE: FunctionImpl = (args, _env, resultType) => {
  for (const a of args) if (!isBlankValue(a)) return coerceTo(a ?? null, resultType);
  return null;
};

// ---------------------------------------------------------------------------
// 数値
// ---------------------------------------------------------------------------

/** number を最短表現の 10 進として decimal にする（ROUND を 2 進の誤差に左右されずに行うため）。 */
function decimalOfNumber(x: number): D.Decimal {
  const m = /^(-?)([0-9]+)(?:\.([0-9]+))?(?:e([+-][0-9]+))?$/.exec(String(x));
  if (m === null) throw new RangeError(`有限でない数: ${String(x)}`);
  const digits = (m[2] ?? "") + (m[3] ?? "");
  const exponent = Number(m[4] ?? "0") - (m[3] ?? "").length; // 値 = digits × 10^exponent
  const units = BigInt(digits) * (exponent > 0 ? 10n ** BigInt(exponent) : 1n);
  return { units: m[1] === "-" ? -units : units, scale: exponent < 0 ? -exponent : 0 };
}

/** ROUND の桁数の範囲。これを超えて細かい桁はどの number にも無く、粗い桁ではどの number も 0 になる。 */
const ROUND_DIGITS_LIMIT = 400;

const ROUND = strict(([x, n]) => {
  const digits = asInt(n);
  if (digits === undefined || x === undefined || !isNumeric(x)) return null;
  if (x.type === "decimal") {
    if (digits >= x.value.scale) return x.bias === 0 ? x : dec(x.value);
    // 除算の結果（予備桁つき）は、切り捨てた向きを考えに入れて丸める。
    if (digits >= 0) return dec(roundDecimalValue(x, digits));
    return dec(D.roundTo(x.value, Math.max(digits, -ROUND_DIGITS_LIMIT)));
  }
  if (digits >= ROUND_DIGITS_LIMIT) return x;
  if (digits <= -ROUND_DIGITS_LIMIT) return num(0);
  return num(D.toNumber(D.roundTo(decimalOfNumber(x.value), digits)));
});

const ABS = strict(([x]) => {
  if (x === undefined || !isNumeric(x)) return null;
  if (x.type === "number") return num(Math.abs(x.value));
  return x.value.units < 0n ? dec(D.neg(x.value), (-x.bias || 0) as typeof x.bias, x.nominal) : x;
});

/** MIN / MAX。number と decimal が混ざれば number にする。同じ大きさなら先の引数を返す。 */
function extreme(wantGreater: boolean): FunctionImpl {
  return strict((args) => {
    const mixed = args.some((a) => a.type === "number") && args.some((a) => a.type === "decimal");
    let best: Exclude<RtValue, null> | undefined;
    for (const raw of args) {
      const a = mixed && raw.type === "decimal" ? num(toNum(raw)) : raw;
      if (a === null) return null;
      if (best === undefined) {
        best = a;
        continue;
      }
      const c = compareValues(a, best);
      if (c === undefined) return null;
      if (wantGreater ? c > 0 : c < 0) best = a;
    }
    return best ?? null;
  });
}

/** MOD(a, b)：結果の符号は除数に合わせる（Excel と同じ）。b が 0 なら空。 */
const MOD = strict(([a, b]) => {
  if (a === undefined || b === undefined || !isNumeric(a) || !isNumeric(b)) return null;
  if (a.type === "decimal" && b.type === "decimal") {
    if (b.value.units === 0n) return null;
    const scale = Math.max(a.value.scale, b.value.scale);
    const x = D.rescale(a.value, scale).units;
    const y = D.rescale(b.value, scale).units;
    let r = x % y;
    if (r !== 0n && r < 0n !== y < 0n) r += y;
    return dec({ units: r, scale }, 0, Math.max(a.nominal, b.nominal));
  }
  const x = toNum(a);
  const y = toNum(b);
  if (y === 0) return null;
  let r = x % y;
  if (r !== 0 && r < 0 !== y < 0) r += y;
  return num(r);
});

// ---------------------------------------------------------------------------
// 文字列（長さと位置はコードポイントで数える）
// ---------------------------------------------------------------------------

function codePoints(s: string): string[] {
  return Array.from(s);
}

const LEN = strict(([s]) => {
  const text = asString(s);
  return text === undefined ? null : num(codePoints(text).length);
});

function slicer(fromRight: boolean): FunctionImpl {
  return strict(([s, n]) => {
    const text = asString(s);
    const count = asInt(n);
    if (text === undefined || count === undefined || count < 0) return null;
    const cps = codePoints(text);
    if (count >= cps.length) return str(text);
    return str((fromRight ? cps.slice(cps.length - count) : cps.slice(0, count)).join(""));
  });
}

function stringMap(f: (s: string) => string): FunctionImpl {
  return strict(([s]) => {
    const text = asString(s);
    return text === undefined ? null : str(f(text));
  });
}

/** TRIM：前後の半角スペース（U+0020）を除き、間の連続した半角スペースを 1 個にまとめる（Excel と同じ）。 */
function trimSpaces(s: string): string {
  return s.replace(/ {2,}/g, " ").replace(/^ /, "").replace(/ $/, "");
}

const REGEXMATCH = strict(([s, pattern, flags]) => {
  const text = asString(s);
  const p = asString(pattern);
  const f = flags === undefined ? "" : asString(flags);
  if (text === undefined || p === undefined || f === undefined) return null;
  // パターンとフラグが文字列リテラルなら型検査（S07）で拒否済み。それ以外の違反は評価時の制限（E20）。
  const re = compileRegex(p, f, "partial");
  if (re === undefined) return LIMIT_EXCEEDED;
  return bool(re.test(text));
});

// ---------------------------------------------------------------------------
// 日付
// ---------------------------------------------------------------------------

const TODAY: FunctionImpl = (_args, env) => (env.clock.today === null ? null : date(env.clock.today));
const NOW: FunctionImpl = (_args, env) => (env.clock.now === null ? null : datetime(env.clock.now));

const DATE = strict(([y, m, d]) => {
  if (y === undefined || m === undefined || d === undefined || !isNumeric(y) || !isNumeric(m) || !isNumeric(d)) return null;
  const out = makeDate(toNum(y), toNum(m), toNum(d));
  return out === undefined ? null : date(out);
});

const DAYS = strict(([end, start]) => {
  const e = asDate(end);
  const s = asDate(start);
  if (e === undefined || s === undefined) return null;
  const n = daysBetween(e, s);
  return n === undefined ? null : num(n);
});

const FORMAT = strict(([x, pattern], env) => {
  const p = asString(pattern);
  if (p === undefined || x === undefined) return null;
  const kind = x.type === "date" ? "date" : x.type === "datetime" ? "datetime" : x.type === "string" ? "yearMonth" : undefined;
  if (kind === undefined) return null;
  const out = formatDate(x.value as string, kind, p, env.fiscal);
  return out === undefined ? null : str(out);
});

function fiscal(f: typeof fiscalYear): FunctionImpl {
  return strict(([d], env) => {
    const text = asDate(d);
    const n = text === undefined ? undefined : f(text, env.fiscal);
    return n === undefined ? null : num(n);
  });
}

// ---------------------------------------------------------------------------
// ネットワーク
// ---------------------------------------------------------------------------

const CIDR_CONTAINS = strict(([cidr, ip]) => {
  const c = asString(cidr);
  const a = asString(ip);
  if (c === undefined || a === undefined) return null;
  const out = cidrContains(c, a);
  return out === undefined ? null : bool(out);
});

function ipTest(parse: (s: string) => bigint | undefined): FunctionImpl {
  return strict(([s]) => {
    const text = asString(s);
    return text === undefined ? null : bool(parse(text) !== undefined);
  });
}

// ---------------------------------------------------------------------------
// ノード（ノードを文脈とする式でだけ型検査を通る。文脈が無ければ空）
// ---------------------------------------------------------------------------

function nodeFn(f: (node: NodeContext) => RtValue): FunctionImpl {
  return (_args, env) => (env.node === undefined ? null : f(env.node));
}

function systemDateTime(value: string | undefined): RtValue {
  return value !== undefined && isValidDateTime(value) ? datetime(value) : null;
}

function systemActor(value: string | undefined): RtValue {
  return value === undefined || value === "" ? null : str(value);
}

// ---------------------------------------------------------------------------

/** §10.3 の関数の実装。キーは expr/functions.ts の FUNCTIONS と同じ（テストで一致を確かめる）。 */
export const FUNCTION_IMPLS: ReadonlyMap<string, FunctionImpl> = new Map<string, FunctionImpl>([
  ["ABS", ABS],
  ["AND", logical(false)],
  ["CIDR_CONTAINS", CIDR_CONTAINS],
  ["COALESCE", COALESCE],
  ["CREATED", nodeFn((n) => systemDateTime(n.created))],
  ["CREATED_BY", nodeFn((n) => systemActor(n.createdBy))],
  ["DATE", DATE],
  ["DAYS", DAYS],
  ["DEPTH", nodeFn((n) => {
    const d = n.depth();
    return d === null ? null : num(d);
  })],
  ["FISCAL_QUARTER", fiscal(fiscalQuarter)],
  ["FISCAL_YEAR", fiscal(fiscalYear)],
  ["FORMAT", FORMAT],
  ["ID", nodeFn((n) => str(n.id))],
  ["IF", IF],
  ["ISBLANK", ISBLANK],
  ["IS_IPV4", ipTest(parseIpv4)],
  ["IS_IPV6", ipTest(parseIpv6)],
  ["LEFT", slicer(false)],
  ["LEN", LEN],
  ["LOWER", stringMap(simpleLower)],
  ["MAX", extreme(true)],
  ["MIN", extreme(false)],
  ["MOD", MOD],
  ["NOT", NOT],
  ["NOW", NOW],
  ["OR", logical(true)],
  ["OUTLINE", nodeFn((n) => {
    const o = n.outline();
    return o === null ? null : str(o);
  })],
  ["REGEXMATCH", REGEXMATCH],
  ["RIGHT", slicer(true)],
  ["ROUND", ROUND],
  ["TODAY", TODAY],
  ["TRIM", stringMap(trimSpaces)],
  ["UPDATED", nodeFn((n) => systemDateTime(n.updated))],
  ["UPDATED_BY", nodeFn((n) => systemActor(n.updatedBy))],
  ["UPPER", stringMap(simpleUpper)],
]);

/** 関数を呼ぶ。未知の関数は型検査で拒否済みなので、ここでは空を返す。 */
export function callFunction(name: string, args: readonly RtValue[], env: FunctionEnv, resultType?: ExprType): FunctionResult {
  const impl = FUNCTION_IMPLS.get(name);
  return impl === undefined ? null : impl(args, env, resultType);
}
