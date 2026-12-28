// inherit（親 → 子の継承）の解決（本体仕様 §3.1・§7・§8.2、エンジン API 仕様 §7.1）。
//
// 手順：
//  1. 自ノードに保存値があればそれを使う（stored）。null は明示的な空で、継承を遮断する。
//  2. 親から順に祖先をたどり、最も近い候補を探す。`fromType` があればその型の祖先、無ければ `field` を持つ型の
//     祖先が候補。`fromType` が "Root" なら祖先は見ない。
//  3. 祖先に候補が無ければ、`root.fields` の同じ ID のフィールドを最後の候補とする。
//  4. 候補の実効値を採用する：
//       値あり・明示的な空（null）  inherited。`from` は値の出どころ（候補自身も継承していればその `from`）
//       空                         empty（何も継承していない）
//     ルートから継承した場合は、ルートがノード ID を持たないので `from` を付けない。
//
// 型が異なる候補は使わない（S06 があっても評価は続くため）。親が存在しない（D04）場合は祖先をたどれないので
// ルートへ進む。親子が循環している（D05）場合も、一度訪れたノードで打ち切る。
import type { FieldId, NodeId } from "../api.ts";
import type { Computed, FieldDef, SchemaModel } from "../schema/model.ts";
import { EMPTY, type EvalContext, type Effective } from "./evaluator.ts";
import { storedValue, type Instance, type InstanceNode } from "./instance.ts";

type InheritDef = Extract<Computed, { kind: "inherit" }>;

/** 継承元のフィールド。`node` が無ければルートのフィールド。 */
export interface InheritSource {
  readonly node?: NodeId;
  readonly field: FieldId;
}

export function resolveInherit(ctx: EvalContext, node: InstanceNode, def: FieldDef, inherit: InheritDef): Effective {
  const stored = storedValue(node.values, def.id);
  if (stored !== undefined) return { value: stored, source: "stored" };

  const source = findInheritSource(ctx.model, ctx.instance, node, def, inherit);
  if (source === undefined) return EMPTY;
  const r = source.node === undefined ? ctx.param(source.field) : ctx.effective(source.node, source.field);
  return r === undefined ? EMPTY : adopt(r, source.node);
}

/** 継承元の候補（手順 2・3）。値の有無は見ない。候補が無ければ undefined。 */
export function findInheritSource(model: SchemaModel, instance: Instance, node: InstanceNode, def: FieldDef, inherit: InheritDef): InheritSource | undefined {
  if (inherit.fromType !== "Root") {
    const candidate = findAncestorCandidate(model, instance, node, def, inherit);
    if (candidate !== undefined) return { node: candidate, field: inherit.field };
  }
  return model.root.fieldIndex.get(inherit.field)?.type === def.type ? { field: inherit.field } : undefined;
}

/** 最も近い候補の祖先。見つからなければ undefined。 */
function findAncestorCandidate(model: SchemaModel, instance: Instance, node: InstanceNode, def: FieldDef, inherit: InheritDef): NodeId | undefined {
  const visited = new Set<NodeId>([node.id]);
  let parentId = node.parent;
  while (parentId !== null && !visited.has(parentId)) {
    visited.add(parentId);
    const ancestor = instance.node(parentId);
    if (ancestor === undefined) return undefined; // D04
    if (inherit.fromType === undefined || ancestor.type === inherit.fromType) {
      const source = model.typeIndex.get(ancestor.type)?.fieldIndex.get(inherit.field);
      if (source?.type === def.type) return ancestor.id;
    }
    parentId = ancestor.parent;
  }
  return undefined;
}

/** 候補の実効値を継承値にする。`candidate` が undefined ならルートからの継承。 */
function adopt(r: Effective, candidate: NodeId | undefined): Effective {
  if (r.source === "empty") return EMPTY;
  // 候補自身が継承した値なら、その出どころを引き継ぐ（ルートからの継承なら `from` は無いまま）。
  const from = r.source === "inherited" ? r.from : candidate;
  return from === undefined ? { value: r.value, source: "inherited" } : { value: r.value, source: "inherited", from };
}
