// formula（同一ノードの計算）の解決（本体仕様 §3.1・§8.3・§10.4、エンジン API 仕様 §7.1）。
//
// 手順：
//  1. 式を、式を持つコンテナ（ノードの型、ルートのフィールドなら "Root"）を文脈として型検査する。
//     型検査（S07）を通らなければ評価できないので、結果を空にする。構文木はフィールドごとに 1 回だけ作る。
//  2. 自ノード（ルートのフィールドならルート）を文脈として評価する。参照の値は評価器の実効値から取る（eval/refs.ts）。
//     保存先が decimal なら、その `scale` を名目の scale として除算に渡す（§10.3「decimal の除算」）。
//     評価時の制限を超えたら、結果を空にして `limit` で示す（E20）。
//  3. 結果をフィールドの型に変換する（convertFormulaResult）。
//       number ← decimal       number にする
//       decimal ← number・decimal  フィールドの scale に四捨五入（half-up）する。number は最短表現の 10 進として扱う
//       string ← 複数値以外    `&` と同じ規則で文字列にする（number は最短表現、decimal は名目の scale、boolean は TRUE / FALSE）
//       それ以外               結果を保存形式の値（date・datetime・string は文字列、boolean・number はそのまま）にする
//     変換した値を保存値と同じ正規化（value/normalize.ts）に通す。format の正規化や `""` → null もここで行う。
//       受理された         その値。空なら empty、値があれば formula
//       型が合わない       値を空にして `invalid` で示す（D10。変換前の値を残す）
//       制約・format の違反 正規化した値（できなければ変換した値）を残して `invalid` で示す（D10）
//
// formula のフィールドの保存値は使わない（formula は常に読み取り専用。§8.3）。
import type { ExprContext, Value } from "../api.ts";
import { formatDecimal } from "../decimal.ts";
import type { CallNode, ExprNode } from "../expr/ast.ts";
import { checkExpressionIn } from "../expr/check.ts";
import type { ExprType } from "../expr/functions.ts";
import type { Computed, FieldDef } from "../schema/model.ts";
import { normalizeValue, type ValueViolation } from "../value/normalize.ts";
import { EMPTY, type EvalContext, type Effective } from "./evaluator.ts";
import { evaluateAst } from "./expr-eval.ts";
import type { InstanceNode } from "./instance.ts";
import { createRefs, nodeContext } from "./refs.ts";
import { decimalOfNumber, roundDecimalValue, textOf, toNum, type RtValue } from "./value.ts";

type FormulaDef = Extract<Computed, { kind: "formula" }>;

interface CompiledFormula {
  readonly ast: ExprNode;
  readonly callTypes: ReadonlyMap<CallNode, ExprType>;
}

/** formula の構文木のキャッシュ（フィールドごとに 1 回だけ型検査する）。 */
export interface FormulaCache {
  readonly entries: Map<string, CompiledFormula | null>;
}

export function createFormulaCache(): FormulaCache {
  return { entries: new Map() };
}

/** formula のフィールドの実効値。`node` が undefined ならルートのフィールド。 */
export function resolveFormula(ctx: EvalContext, node: InstanceNode | undefined, def: FieldDef, formula: FormulaDef): Effective {
  const compiled = compileFormula(ctx, def, formula);
  if (compiled === null) return EMPTY;
  const outcome = evaluateAst(compiled.ast, {
    refs: createRefs(ctx.model, ctx.instance, ctx.evaluator, node),
    callTypes: compiled.callTypes,
    limits: ctx.limits,
    clock: ctx.clock,
    fiscal: ctx.fiscal,
    ...(node === undefined ? {} : { node: nodeContext(node, ctx.tree) }),
    ...(def.type === "decimal" ? { decimalScale: def.scale } : {}),
  });
  if (!outcome.ok) return { ...EMPTY, limit: outcome.limit };
  const converted = convertFormulaResult(def, outcome.value);
  const base: Effective = converted.value === null ? EMPTY : { value: converted.value, source: "formula" };
  return converted.ok ? base : { ...base, invalid: { reason: converted.violation, value: converted.raw } };
}

function compileFormula(ctx: EvalContext, def: FieldDef, formula: FormulaDef): CompiledFormula | null {
  const key = `${def.owner}\u0000${def.id}`;
  const cached = ctx.formulaCache.entries.get(key);
  if (cached !== undefined) return cached;
  const container = ctx.model.typeOrRoot(def.owner);
  let compiled: CompiledFormula | null = null;
  if (container !== undefined) {
    const exprCtx: ExprContext = { type: def.owner, purpose: "formula" };
    const checked = checkExpressionIn(ctx.model, formula.expr.text, exprCtx, container);
    if (checked.ast !== undefined) compiled = { ast: checked.ast, callTypes: checked.callTypes ?? new Map() };
  }
  ctx.formulaCache.entries.set(key, compiled);
  return compiled;
}

/** formula の結果の変換結果。`ok: false` は D10 で、`raw` は変換前の値（保存形式で表したもの）。 */
export type FormulaConversion =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly value: Value; readonly violation: ValueViolation; readonly raw: Value };

/** formula の結果をフィールドの型に変換し、保存値と同じ正規化に通す。 */
export function convertFormulaResult(def: FieldDef, v: RtValue): FormulaConversion {
  const raw = toStorage(def, v);
  const r = normalizeValue(def, raw);
  if (r.ok) return { ok: true, value: r.value };
  if (r.violation === "jsonType") return { ok: false, value: null, violation: r.violation, raw };
  return { ok: false, value: r.value as Value, violation: r.violation, raw };
}

/** 結果を、フィールドの型に合わせた保存形式の値にする。合わない型はそのまま表して正規化に任せる。 */
function toStorage(def: FieldDef, v: RtValue): Value {
  if (v === null) return null;
  if (def.type === "decimal" && (v.type === "number" || v.type === "decimal")) {
    const d = v.type === "decimal" ? roundDecimalValue(v, def.scale) : decimalOfNumber(v.value);
    return formatDecimal(d, def.scale);
  }
  if (def.type === "number" && v.type === "decimal") return toNum(v);
  if (def.type === "string" && v.type !== "list") return textOf(v) ?? null;
  switch (v.type) {
    case "number":
    case "boolean":
    case "string":
    case "date":
    case "datetime":
      return v.value;
    case "decimal":
      return textOf(v) ?? null;
    case "list":
      return [...v.value];
  }
}
