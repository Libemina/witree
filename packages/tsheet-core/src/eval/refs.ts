// 式の参照（`x`・`parent.x`・`root.x`）とノード関数の文脈を、評価器の実効値から作る。
// `Engine.evaluate`（evaluate.ts）と rollup の where（rollup.ts）が使う。
//
//   `x`         文脈のノードの実効値（ルートが文脈なら params）
//   `parent.x`  親の実効値。親がルートなら params、親が見つからない（D04）なら空
//   `root.x`    params の実効値
// formula の実効値は X-11 までは求まらないので空として扱う。
import type { FieldId } from "../api.ts";
import type { FieldDef, SchemaModel } from "../schema/model.ts";
import type { Effective, Evaluator } from "./evaluator.ts";
import type { ExprRefs } from "./expr-eval.ts";
import type { NodeContext } from "./functions.ts";
import type { Instance, InstanceNode } from "./instance.ts";
import type { NodeTree } from "./node-info.ts";
import { fromFieldValue, type RtValue } from "./value.ts";

/** 実効値を式の値にする。formula が未実装（unsupported）なら空。 */
function valueOf(def: FieldDef | undefined, r: Effective | undefined): RtValue {
  if (def === undefined || r === undefined || r.unsupported !== undefined) return null;
  return fromFieldValue(def, r.value);
}

/** `node` を文脈とする参照。`node` が undefined ならルートが文脈。 */
export function createRefs(model: SchemaModel, instance: Instance, evaluator: Evaluator, node: InstanceNode | undefined): ExprRefs {
  const param = (field: FieldId): RtValue => valueOf(model.root.fieldIndex.get(field), evaluator.param(field));
  const fieldOf = (n: InstanceNode, field: FieldId): RtValue =>
    valueOf(model.typeIndex.get(n.type)?.fieldIndex.get(field), evaluator.effective(n.id, field));
  return {
    self: (field) => (node === undefined ? param(field) : fieldOf(node, field)),
    parent: (field) => {
      if (node === undefined) return null; // ルートに親は無い（型検査で拒否済み）
      if (node.parent === null) return param(field);
      const parent = instance.node(node.parent);
      return parent === undefined ? null : fieldOf(parent, field);
    },
    root: param,
  };
}

/** ノード関数（`DEPTH()`・`OUTLINE()`・`CREATED()` など）の文脈。 */
export function nodeContext(node: InstanceNode, tree: NodeTree): NodeContext {
  return {
    id: node.id,
    depth: () => tree.depth(node.id),
    outline: () => tree.outline(node.id),
    ...(node.created === undefined ? {} : { created: node.created }),
    ...(node.updated === undefined ? {} : { updated: node.updated }),
    ...(node.createdBy === undefined ? {} : { createdBy: node.createdBy }),
    ...(node.updatedBy === undefined ? {} : { updatedBy: node.updatedBy }),
  };
}
