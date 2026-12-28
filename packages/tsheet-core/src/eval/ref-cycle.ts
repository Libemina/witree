// ref の循環の検出（D25、本体仕様 §6.5・§12.2）。
// 全体の診断への組み込みは、ほかの値の検証と同じく X-12・X-13 で行う。
//
// `acyclic: true` の ref フィールドごとに、同じ型のノードを頂点、同じフィールドの実効値の参照を辺とするグラフを作り、
// 強連結成分を求める。2 件以上の成分のノードと、自身を参照するノードが循環の上にある。
// 参照先がない・型が target に合わない参照（D14）は辺にしない。
import type { Diagnostic, FieldId, NodeId, TypeName } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import { stronglyConnected } from "../graph.ts";
import type { SchemaModel } from "../schema/model.ts";
import type { Evaluator } from "./evaluator.ts";

/** D25 の診断コード。 */
export const REF_CYCLE_DIAGNOSTIC_CODE = "D25";

/** D25 の `detail.reason`。selfReference は自ノードだけの循環、refCycle はほかのノードを通る循環。 */
export type RefCycleReason = "selfReference" | "refCycle";

/**
 * ref の循環の診断。`nodes` は対象のノード（順不同、id は一意）。
 * 順序はノードの id のコードポイント順 × 型のフィールドの宣言順。
 */
export function refCycleDiagnostics(model: SchemaModel, nodes: Iterable<{ readonly id: NodeId; readonly type: TypeName }>, evaluator: Evaluator): Diagnostic[] {
  // 循環は同じ型の中でしか閉じないので、型ごとに調べる。
  const byType = new Map<TypeName, NodeId[]>();
  for (const node of nodes) {
    const ids = byType.get(node.type);
    if (ids === undefined) byType.set(node.type, [node.id]);
    else ids.push(node.id);
  }

  const found: { readonly node: NodeId; readonly diagnostic: Diagnostic }[] = [];
  for (const type of model.types) {
    const ids = byType.get(type.name)?.sort(compareCodePoints);
    if (ids === undefined) continue;
    for (const field of type.fields) {
      if (field.type !== "ref" || !field.acyclic || !field.target.includes(type.name)) continue;
      for (const { reason, members } of findRefCycles(ids, field.id, evaluator)) {
        for (const node of members) {
          found.push({
            node,
            diagnostic: {
              code: REF_CYCLE_DIAGNOSTIC_CODE,
              severity: "error",
              message: reason === "selfReference" ? `${field.id}：自分自身を参照しています` : `${field.id}：参照が循環しています（${members.length} 件）`,
              at: { node, type: type.name, field: field.id },
              detail: { reason, nodes: members },
            },
          });
        }
      }
    }
  }
  // 安定ソートなので、同じノードの中ではフィールドの宣言順が保たれる。
  return found.sort((a, b) => compareCodePoints(a.node, b.node)).map((f) => f.diagnostic);
}

/** 1 つのフィールドの循環。`ids` は同じ型のノード（昇順）。`members` も昇順。 */
function findRefCycles(ids: readonly NodeId[], field: FieldId, evaluator: Evaluator): { reason: RefCycleReason; members: NodeId[] }[] {
  const indexOf = new Map(ids.map((id, i) => [id, i]));
  const adjacency = new Map<number, number[]>();
  const selfReferences = new Set<number>();
  for (const [i, id] of ids.entries()) {
    const value = evaluator.effective(id, field)?.value;
    const targets: number[] = [];
    for (const ref of Array.isArray(value) ? value : [value]) {
      const to = typeof ref === "string" ? indexOf.get(ref) : undefined;
      if (to === undefined) continue; // 空、D14、または別の型のノード
      if (to === i) selfReferences.add(i);
      targets.push(to);
    }
    if (targets.length > 0) adjacency.set(i, targets);
  }

  const cycles: { reason: RefCycleReason; members: NodeId[] }[] = [];
  for (const component of stronglyConnected([...ids.keys()], adjacency)) {
    if (component.length === 1 && !selfReferences.has(component[0] ?? -1)) continue;
    cycles.push({
      reason: component.length === 1 ? "selfReference" : "refCycle",
      members: component.map((i) => ids[i]).filter((id): id is NodeId => id !== undefined),
    });
  }
  return cycles;
}
