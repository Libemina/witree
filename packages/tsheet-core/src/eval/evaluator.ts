// 実効値の評価器（本体仕様 §7・§8、エンジン API 仕様 §7.1）。
//
// 「ノード×フィールド」単位のメモ化付き遅延評価（§8.4）。スキーマに S08 が無ければ評価中の循環は
// データの親子循環（D05）からしか起きないので、評価中のセルに戻ってきたら空として打ち切る。
//
// フィールドの種類ごとの評価：
//   計算フィールドでない  保存値があれば stored、無ければ empty
//   inherit               eval/inherit.ts（§8.2）
//   rollup / formula      X-09・X-11 で実装する。それまでは値を返さず、`unsupported` を付けた空を返す
import type { FieldId, NodeId, NodeView, Value } from "../api.ts";
import type { FieldDef, SchemaModel } from "../schema/model.ts";
import { resolveInherit } from "./inherit.ts";
import { storedValue, type Instance, type InstanceNode } from "./instance.ts";

export type EffectiveSource = NodeView["effective"][string]["source"];

/** 実効値。`NodeView.effective` の要素に、未実装の計算の印（`unsupported`）を加えたもの。 */
export interface Effective {
  readonly value: Value;
  readonly source: EffectiveSource;
  /** 値の出どころのノード（inherit のとき）。ルートの params から継承した場合は無い。 */
  readonly from?: NodeId;
  /** まだ評価できない計算（X-09 rollup、X-11 formula）。このときの `value` と `source` は意味を持たない。 */
  readonly unsupported?: "rollup" | "formula";
}

export interface Evaluator {
  /** ノードのフィールドの実効値。ノードが無い、または型にそのフィールドが定義されていなければ undefined。 */
  effective: (node: NodeId, field: FieldId) => Effective | undefined;
  /** ルートのフィールド（`root.fields`）の実効値。定義されていなければ undefined。 */
  param: (field: FieldId) => Effective | undefined;
}

export const EMPTY: Effective = { value: null, source: "empty" };

/** 評価中に各計算から呼ぶ文脈。 */
export interface EvalContext {
  readonly model: SchemaModel;
  readonly instance: Instance;
  effective: (node: NodeId, field: FieldId) => Effective | undefined;
  param: (field: FieldId) => Effective | undefined;
}

export function createEvaluator(model: SchemaModel, instance: Instance): Evaluator {
  const memo = new Map<NodeId, Map<FieldId, Effective>>();
  const paramMemo = new Map<FieldId, Effective>();
  const inProgress = new Set<string>();

  const ctx: EvalContext = {
    model,
    instance,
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
      const result = evaluateStoredOrComputed(def, instance.param(field));
      paramMemo.set(field, result);
      return result;
    },
  };
  return { effective: ctx.effective, param: ctx.param };
}

function evaluateField(ctx: EvalContext, node: InstanceNode, def: FieldDef): Effective {
  if (def.computed?.kind === "inherit") return resolveInherit(ctx, node, def, def.computed);
  return evaluateStoredOrComputed(def, storedValue(node.values, def.id));
}

/** inherit 以外のフィールド。ルートのフィールドは inherit を持たない（S13）ので、ここだけで評価できる。 */
function evaluateStoredOrComputed(def: FieldDef, stored: Value | undefined): Effective {
  const kind = def.computed?.kind;
  if (kind === "rollup" || kind === "formula") return { ...EMPTY, unsupported: kind };
  return stored === undefined ? EMPTY : { value: stored, source: "stored" };
}
