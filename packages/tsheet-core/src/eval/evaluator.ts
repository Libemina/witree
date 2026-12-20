// 実効値の評価器（本体仕様 §7・§8、エンジン API 仕様 §7.1）。
//
// 「ノード×フィールド」単位のメモ化付き遅延評価（§8.4）。スキーマに S08 が無ければ評価中の循環は
// データの親子循環（D05）からしか起きないので、評価中のセルに戻ってきたら空として打ち切る。
//
// フィールドの種類ごとの評価：
//   計算フィールドでない  保存値があれば stored、無ければ empty
//   inherit               eval/inherit.ts（§8.2）
//   rollup                eval/rollup.ts（§8.1）
//   formula               eval/formula.ts（§8.3）
import type { FieldId, NodeId, NodeView, Value } from "../api.ts";
import { DEFAULT_FISCAL, type ClockSnapshot, type FiscalSettings } from "../date.ts";
import type { FieldDef, SchemaModel } from "../schema/model.ts";
import type { ValueViolation } from "../value/normalize.ts";
import { EVAL_LIMITS, type EvalLimits, type LimitReason } from "./expr-eval.ts";
import { createFormulaCache, resolveFormula, type FormulaCache } from "./formula.ts";
import { resolveInherit } from "./inherit.ts";
import { storedValue, type Instance, type InstanceNode } from "./instance.ts";
import { createNodeTree, type NodeTree } from "./node-info.ts";
import { createWhereCache, resolveRollup, type WhereCache } from "./rollup.ts";

export type EffectiveSource = NodeView["effective"][string]["source"];

/** 実効値。`NodeView.effective` の要素に、評価の付帯情報（診断の材料）を加えたもの。 */
export interface Effective {
  readonly value: Value;
  readonly source: EffectiveSource;
  /** 値の出どころのノード（inherit のとき）。ルートの params から継承した場合は無い。 */
  readonly from?: NodeId;
  /** rollup の where・formula の評価が制限を超えたため、結果を空にした（E20 の材料）。 */
  readonly limit?: LimitReason;
  /** `whenNoSource: "input"` の入力値が、対象ノードがあるため無視されている（D17 の材料）。 */
  readonly ignoredInput?: true;
  /**
   * formula の結果をフィールドの型に変換できない、または制約・format に違反している（D10 の材料）。
   * `value` は変換前の結果を保存形式で表したもの。
   */
  readonly invalid?: { readonly reason: ValueViolation; readonly value: Value };
}

export interface Evaluator {
  /** ノードのフィールドの実効値。ノードが無い、または型にそのフィールドが定義されていなければ undefined。 */
  effective: (node: NodeId, field: FieldId) => Effective | undefined;
  /** ルートのフィールド（`root.fields`）の実効値。定義されていなければ undefined。 */
  param: (field: FieldId) => Effective | undefined;
}

export interface EvaluatorOptions {
  /** rollup の where・formula の `TODAY()`・`NOW()`。既定は今日・現在時刻なし（空）。 */
  readonly clock?: ClockSnapshot;
  /** rollup の where・formula の会計年度の関数。既定は DEFAULT_FISCAL。 */
  readonly fiscal?: FiscalSettings;
  /** rollup の where・formula の評価時の制限（式 1 回の評価ごと）。既定は EVAL_LIMITS。 */
  readonly limits?: EvalLimits;
  /** rollup の where・formula の `DEPTH()`・`OUTLINE()` の材料。無ければ instance から作る。 */
  readonly tree?: NodeTree;
}

export const EMPTY: Effective = { value: null, source: "empty" };

/** 評価中に各計算から呼ぶ文脈。 */
export interface EvalContext {
  readonly model: SchemaModel;
  readonly instance: Instance;
  readonly clock: ClockSnapshot;
  readonly fiscal: FiscalSettings;
  readonly limits: EvalLimits;
  readonly tree: NodeTree;
  readonly whereCache: WhereCache;
  readonly formulaCache: FormulaCache;
  /** 計算から参照の値を引くための評価器（自身）。 */
  readonly evaluator: Evaluator;
  effective: (node: NodeId, field: FieldId) => Effective | undefined;
  param: (field: FieldId) => Effective | undefined;
}

const NO_CLOCK: ClockSnapshot = { today: null, now: null };

export function createEvaluator(model: SchemaModel, instance: Instance, opts: EvaluatorOptions = {}): Evaluator {
  const memo = new Map<NodeId, Map<FieldId, Effective>>();
  const paramMemo = new Map<FieldId, Effective>();
  const inProgress = new Set<string>();
  const paramInProgress = new Set<FieldId>();

  const evaluator: Evaluator = {
    effective(id, field) {
      const node = instance.node(id);
      if (node === undefined) return undefined;
      const def = model.typeIndex.get(node.type)?.fieldIndex.get(field);
      if (def === undefined) return undefined;
      let row = memo.get(id);
      const hit = row?.get(field);
      if (hit !== undefined) return hit;
      const key = `${id}\u0000${field}`;
      if (inProgress.has(key)) return EMPTY; // データの親子循環（D05）
      inProgress.add(key);
      const result = evaluateField(ctx, node, def);
      inProgress.delete(key);
      if (row === undefined) {
        row = new Map();
        memo.set(id, row);
      }
      row.set(field, result);
      return result;
    },
    param(field) {
      const def = model.root.fieldIndex.get(field);
      if (def === undefined) return undefined;
      const hit = paramMemo.get(field);
      if (hit !== undefined) return hit;
      // ルートの rollup の where・formula が `root.x` で自身を参照する循環は S08 で拒否されるが、評価は止める。
      if (paramInProgress.has(field)) return EMPTY;
      paramInProgress.add(field);
      const result = evaluateRootField(ctx, def);
      paramInProgress.delete(field);
      paramMemo.set(field, result);
      return result;
    },
  };
  const ctx: EvalContext = {
    model,
    instance,
    clock: opts.clock ?? NO_CLOCK,
    fiscal: opts.fiscal ?? DEFAULT_FISCAL,
    limits: opts.limits ?? EVAL_LIMITS,
    tree: opts.tree ?? createNodeTree(instance),
    whereCache: createWhereCache(),
    formulaCache: createFormulaCache(),
    evaluator,
    effective: evaluator.effective,
    param: evaluator.param,
  };
  return evaluator;
}

function evaluateField(ctx: EvalContext, node: InstanceNode, def: FieldDef): Effective {
  switch (def.computed?.kind) {
    case "inherit":
      return resolveInherit(ctx, node, def, def.computed);
    case "rollup":
      return resolveRollup(ctx, node, def, def.computed);
    case "formula":
      return resolveFormula(ctx, node, def, def.computed);
    case undefined:
      return fromStored(storedValue(node.values, def.id));
  }
}

/** ルートのフィールド。inherit は持たない（S13）。 */
function evaluateRootField(ctx: EvalContext, def: FieldDef): Effective {
  switch (def.computed?.kind) {
    case "rollup":
      return resolveRollup(ctx, undefined, def, def.computed);
    case "formula":
      return resolveFormula(ctx, undefined, def, def.computed);
    default:
      return fromStored(ctx.instance.param(def.id));
  }
}

function fromStored(stored: Value | undefined): Effective {
  return stored === undefined ? EMPTY : { value: stored, source: "stored" };
}
