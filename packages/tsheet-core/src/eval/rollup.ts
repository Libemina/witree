// rollup（子 → 親の集計）の解決（本体仕様 §3.1・§8.1、エンジン API 仕様 §7.1）。
//
// 手順：
//  1. 範囲内の `sourceType` のノードを集める。`children` は直下の子、`descendants` はすべての子孫（途中の型を問わない）。
//     ルートの rollup はルート直下から。並びは兄弟を (order, id) の順にした深さ優先（前順）で、これが集計順になる。
//     number の和は IEEE 754 の演算なので、入力の行順ではなくこの順で足して結果を決める。
//     親子が循環している（D05）場合は、一度訪れたノードで打ち切る。
//  2. 件数が 0（where の適用前に数える）なら `whenNoSource` に従う：
//       empty  空
//       zero   0（number は 0、decimal はフィールドの scale の 0）
//       input  保存値（入力値）。null・未設定なら空。採用したら source は default-input
//     件数が 1 以上で `input` の入力値（null 以外の保存値）があれば、それを無視したことを `ignoredInput` で示す（D17）。
//  3. `where` があれば、対象ノードを文脈として評価し、true のノードだけを残す（空・false は除く）。
//     評価時の制限（E20）は対象ノード 1 件の評価ごとに数える（合算しない）。どれかが制限を超えたら、
//     一部だけの集計を避けるため結果全体を空にし、`limit` で示す。
//     where が型検査（S07）を通らなければ評価できないので、結果を空にする。
//  4. 対象のフィールドの **実効値** を集計する。自己集計（Task.effort が子の Task.effort を合計する）では子の実効値
//     （子自身の集計結果か入力値）を使うので、多段の階層でも下から順に決まる。空値は無視する。
//       sum / avg / wavg  decimal は decimal.ts で正確に計算し、avg・wavg はフィールドの scale に四捨五入する。
//                         number は集計順に IEEE 754 で計算する。wavg は値と重みの両方が空でないノードだけを使い、
//                         重みの合計が 0 なら空。値と重みの型が違えば、値の型で計算する
//       min / max         比較演算子と同じ順序（decimal は値、datetime は UTC 換算）。同順位は集計順で最初の値
//       count             対象ノードの数
//       countDistinct     空でない値の異なり数（multiple の enum / ref は要素ごと）。等値は比較演算子 `=` と同じ
//       any / all         boolean
//     値が 1 つも無ければ空（count・countDistinct を除く）。
//  5. 結果をフィールドの保存形式にする。decimal はフィールドの scale の文字列（細かい桁は half-up で 1 回だけ丸める）。
//     source は値があれば rollup、空なら empty。
//
// rollup のフィールドの保存値は、`whenNoSource: "input"` で対象ノードが無いときだけ使う。
import type { ExprContext, Value } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import { formatDecimal, toNumber, avg as decimalAvg, sum as decimalSum, wavg as decimalWavg, type Decimal } from "../decimal.ts";
import { isValidDate, parseDateTime } from "../datetime.ts";
import type { CallNode, ExprNode } from "../expr/ast.ts";
import { checkExpressionIn } from "../expr/check.ts";
import type { ExprType } from "../expr/functions.ts";
import type { Computed, FieldDef } from "../schema/model.ts";
import { EMPTY, type EvalContext, type Effective } from "./evaluator.ts";
import { evaluateAst } from "./expr-eval.ts";
import { storedValue, type InstanceNode } from "./instance.ts";
import { compareValues } from "./operators.ts";
import { createRefs, nodeContext } from "./refs.ts";
import { fromFieldValue, num, numberText, type BooleanValue, type NumericValue, type RtValue } from "./value.ts";

type RollupDef = Extract<Computed, { kind: "rollup" }>;

interface CompiledWhere {
  readonly ast: ExprNode;
  readonly callTypes: ReadonlyMap<CallNode, ExprType>;
}

/** where の構文木のキャッシュ（rollup のフィールドごとに 1 回だけ型検査する）。 */
export interface WhereCache {
  readonly entries: Map<string, CompiledWhere | null>;
}

export function createWhereCache(): WhereCache {
  return { entries: new Map() };
}

/** rollup のフィールドの実効値。`node` が undefined ならルートのフィールド。 */
export function resolveRollup(ctx: EvalContext, node: InstanceNode | undefined, def: FieldDef, rollup: RollupDef): Effective {
  const stored = node === undefined ? ctx.instance.param(def.id) : storedValue(node.values, def.id);
  const sources = collectSources(ctx, node, rollup);

  if (sources.length === 0) {
    switch (rollup.whenNoSource) {
      case "empty":
        return EMPTY;
      case "zero":
        return result(zeroOf(def));
      case "input":
        return stored === undefined || stored === null ? EMPTY : { value: stored, source: "default-input" };
    }
  }

  const ignoredInput = rollup.whenNoSource === "input" && stored !== undefined && stored !== null;
  const flag = (e: Effective): Effective => (ignoredInput ? { ...e, ignoredInput: true } : e);

  let targets: readonly InstanceNode[] = sources;
  if (rollup.where !== undefined) {
    const where = compileWhere(ctx, def, rollup);
    if (where === null) return flag(EMPTY);
    const kept: InstanceNode[] = [];
    for (const source of sources) {
      const outcome = evaluateAst(where.ast, {
        refs: createRefs(ctx.model, ctx.instance, ctx.evaluator, source),
        callTypes: where.callTypes,
        limits: ctx.limits,
        clock: ctx.clock,
        fiscal: ctx.fiscal,
        node: nodeContext(source, ctx.tree),
      });
      if (!outcome.ok) return flag({ ...EMPTY, limit: outcome.limit });
      if (outcome.value?.type === "boolean" && outcome.value.value) kept.push(source);
    }
    targets = kept;
  }

  return flag(result(toFieldValue(def, aggregate(ctx, def, rollup, targets))));
}

function result(value: Value): Effective {
  return value === null ? EMPTY : { value, source: "rollup" };
}

/** 範囲内の `sourceType` のノード（集計順）。 */
function collectSources(ctx: EvalContext, node: InstanceNode | undefined, rollup: RollupDef): InstanceNode[] {
  const start = node === undefined ? null : node.id;
  const out: InstanceNode[] = [];
  if (rollup.depth === "children") {
    for (const child of ctx.tree.children(start)) {
      if (child.type === rollup.sourceType && child.id !== start) out.push(child);
    }
    return out;
  }
  const visited = new Set<string>();
  if (start !== null) visited.add(start);
  const walk = (parent: string | null): void => {
    for (const child of ctx.tree.children(parent)) {
      if (visited.has(child.id)) continue; // 親子の循環（D05）
      visited.add(child.id);
      if (child.type === rollup.sourceType) out.push(child);
      walk(child.id);
    }
  };
  walk(start);
  return out;
}

function compileWhere(ctx: EvalContext, def: FieldDef, rollup: RollupDef): CompiledWhere | null {
  const where = rollup.where;
  if (where === undefined) return null;
  const key = `${def.owner}\u0000${def.id}`;
  const cached = ctx.whereCache.entries.get(key);
  if (cached !== undefined) return cached;
  const container = ctx.model.typeIndex.get(rollup.sourceType);
  let compiled: CompiledWhere | null = null;
  if (container !== undefined) {
    const exprCtx: ExprContext = { type: rollup.sourceType, purpose: "rollupWhere" };
    const checked = checkExpressionIn(ctx.model, where.text, exprCtx, container);
    if (checked.ast !== undefined) compiled = { ast: checked.ast, callTypes: checked.callTypes ?? new Map() };
  }
  ctx.whereCache.entries.set(key, compiled);
  return compiled;
}

/** 対象ノードのフィールドの実効値を式の値にする。保存形式に合わない値（D10）は空として無視する。 */
function sourceValue(ctx: EvalContext, node: InstanceNode, field: string): RtValue {
  const def = ctx.model.typeIndex.get(node.type)?.fieldIndex.get(field);
  const r = ctx.effective(node.id, field);
  if (def === undefined || r === undefined || r.unsupported !== undefined) return null;
  const v = fromFieldValue(def, r.value);
  if (v?.type === "date" && !isValidDate(v.value)) return null;
  if (v?.type === "datetime" && parseDateTime(v.value) === undefined) return null;
  return v;
}

function aggregate(ctx: EvalContext, def: FieldDef, rollup: RollupDef, targets: readonly InstanceNode[]): RtValue {
  if (rollup.fn === "count") return num(targets.length);
  const field = rollup.sourceField;
  if (field === undefined) return null; // S04（count 以外で sourceField が無い）
  const values = targets.map((t) => sourceValue(ctx, t, field));
  switch (rollup.fn) {
    case "countDistinct":
      return num(countDistinct(values));
    case "sum":
      return sumOf(numerics(values));
    case "avg":
      return avgOf(numerics(values), def);
    case "wavg": {
      const weightField = rollup.weight;
      if (weightField === undefined) return null; // S04
      const pairs: [NumericValue, NumericValue][] = [];
      targets.forEach((t, i) => {
        const v = values[i] ?? null;
        const w = sourceValue(ctx, t, weightField);
        if (isNumericValue(v) && isNumericValue(w)) pairs.push([v, w]);
      });
      return wavgOf(pairs, def);
    }
    case "min":
    case "max":
      return extreme(values, rollup.fn === "min" ? -1 : 1);
    case "any":
    case "all": {
      const bools = values.filter((v): v is BooleanValue => v?.type === "boolean");
      if (bools.length === 0) return null;
      const want = rollup.fn === "any";
      return { type: "boolean", value: bools.some((b) => b.value === want) === want };
    }
  }
}

function isNumericValue(v: RtValue): v is NumericValue {
  return v !== null && (v.type === "number" || v.type === "decimal");
}

function numerics(values: readonly RtValue[]): NumericValue[] {
  return values.filter(isNumericValue);
}

function sumOf(values: readonly NumericValue[]): RtValue {
  if (values.length === 0) return null;
  if (values.every((v) => v.type === "decimal")) return decimalValue(decimalSum(values.map((v) => v.value)));
  let total = 0;
  for (const v of values) total += asNumber(v);
  return num(total);
}

/** 結果の decimal の scale。フィールドが decimal でない（S05）場合は対象の最大の scale。 */
function resultScale(def: FieldDef, values: readonly NumericValue[]): number {
  if (def.type === "decimal") return def.scale;
  return Math.max(0, ...values.map((v) => (v.type === "decimal" ? v.value.scale : 0)));
}

function avgOf(values: readonly NumericValue[], def: FieldDef): RtValue {
  if (values.length === 0) return null;
  if (values.every((v) => v.type === "decimal")) {
    const r = decimalAvg(values.map((v) => v.value), resultScale(def, values));
    return r === undefined ? null : decimalValue(r);
  }
  let total = 0;
  for (const v of values) total += asNumber(v);
  return num(total / values.length);
}

function wavgOf(pairs: readonly (readonly [NumericValue, NumericValue])[], def: FieldDef): RtValue {
  if (pairs.length === 0) return null;
  const first = pairs[0]?.[0];
  if (first?.type === "decimal") {
    const decimals: [Decimal, Decimal][] = [];
    for (const [v, w] of pairs) {
      const dv = asDecimal(v);
      const dw = asDecimal(w);
      if (dv !== undefined && dw !== undefined) decimals.push([dv, dw]);
    }
    const r = decimalWavg(decimals, resultScale(def, pairs.map((p) => p[0])));
    return r === undefined ? null : decimalValue(r);
  }
  let numerator = 0;
  let weights = 0;
  for (const [v, w] of pairs) {
    numerator += asNumber(v) * asNumber(w);
    weights += asNumber(w);
  }
  return weights === 0 ? null : num(numerator / weights);
}

function extreme(values: readonly RtValue[], direction: -1 | 1): RtValue {
  let best: RtValue = null;
  for (const v of values) {
    if (v === null || v.type === "list") continue;
    if (best === null) {
      best = v;
      continue;
    }
    const c = compareValues(v, best);
    if (c !== undefined && c * direction > 0) best = v;
  }
  return best;
}

function countDistinct(values: readonly RtValue[]): number {
  const keys = new Set<string>();
  for (const v of values) {
    if (v === null) continue;
    if (v.type === "list") {
      for (const e of v.value) keys.add(`s:${e}`);
      continue;
    }
    keys.add(distinctKey(v));
  }
  return keys.size;
}

/** 比較演算子 `=` で等しい値が同じになるキー。 */
function distinctKey(v: Exclude<RtValue, null>): string {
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

function asNumber(v: NumericValue): number {
  return v.type === "number" ? v.value : toNumber(v.value);
}

function asDecimal(v: NumericValue): Decimal | undefined {
  return v.type === "decimal" ? v.value : decimalOfNumber(v.value);
}

function decimalValue(value: Decimal): RtValue {
  return { type: "decimal", value, nominal: value.scale, bias: 0 };
}

/** number の最短表現（指数表記を含む）を正確な decimal にする。 */
function decimalOfNumber(x: number): Decimal | undefined {
  const m = /^(-?)([0-9]+)(?:\.([0-9]+))?(?:e([+-][0-9]+))?$/.exec(numberText(x));
  if (m === null) return undefined;
  const fraction = m[3] ?? "";
  const digits = BigInt((m[2] ?? "0") + fraction) * (m[1] === "-" ? -1n : 1n);
  const exponent = Number(m[4] ?? "0") - fraction.length;
  return exponent >= 0 ? { units: digits * 10n ** BigInt(exponent), scale: 0 } : { units: digits, scale: -exponent };
}

function zeroOf(def: FieldDef): Value {
  if (def.type === "number") return 0;
  if (def.type === "decimal") return formatDecimal({ units: 0n, scale: 0 }, def.scale);
  return null;
}

/** 集計結果をフィールドの保存形式にする。型が合わない（S05）なら空。 */
function toFieldValue(def: FieldDef, v: RtValue): Value {
  if (v === null) return null;
  switch (def.type) {
    case "number":
      if (v.type === "number") return v.value;
      if (v.type === "decimal") return num(toNumber(v.value))?.value ?? null;
      return null;
    case "decimal": {
      if (v.type === "decimal") return formatDecimal(v.value, def.scale);
      if (v.type === "number") {
        const d = decimalOfNumber(v.value);
        return d === undefined ? null : formatDecimal(d, def.scale);
      }
      return null;
    }
    case "boolean":
    case "date":
    case "datetime":
      return v.type === def.type ? v.value : null;
    default:
      return null;
  }
}
