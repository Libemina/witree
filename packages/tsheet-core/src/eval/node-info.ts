// ノード関数の材料（本体仕様 §10.3「ノード」）：`DEPTH()` と `OUTLINE()`。
//
//  - DEPTH はルート直下を 1 とする深さ。
//  - OUTLINE は "1.2.3" 形式の階層番号。同じ親の下の兄弟を、型を問わず (order, id) の順（§11「order の扱い」）に数える。
//  - 親が見つからない（D04）か、親をたどって循環する（D05）ノードは、ルートからの位置が決まらないので空（null）。
// 兄弟の整列と各ノードの結果はメモ化する。インスタンスを変えたら作り直す。
import type { NodeId } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import type { Instance, InstanceNode } from "./instance.ts";

export interface NodeTree {
  /** ルート直下を 1 とする深さ。位置が決まらなければ null。 */
  depth(id: NodeId): number | null;
  /** 階層番号。位置が決まらなければ null。 */
  outline(id: NodeId): string | null;
}

export function createNodeTree(instance: Instance): NodeTree {
  const sortedChildren = new Map<NodeId | null, ReadonlyMap<NodeId, number>>();
  const outlines = new Map<NodeId, string | null>();

  /** 兄弟の中での 1 始まりの番号。 */
  function positionOf(node: InstanceNode): number {
    let index = sortedChildren.get(node.parent);
    if (index === undefined) {
      const sorted = [...instance.children(node.parent)].sort(
        (a, b) => compareCodePoints(a.order ?? "", b.order ?? "") || compareCodePoints(a.id, b.id),
      );
      index = new Map(sorted.map((n, i) => [n.id, i + 1]));
      sortedChildren.set(node.parent, index);
    }
    return index.get(node.id) ?? 0;
  }

  /** ノードからルート直下までの祖先の列（自身を含む、深い順）。位置が決まらなければ undefined。 */
  function chain(id: NodeId): InstanceNode[] | undefined {
    const path: InstanceNode[] = [];
    const seen = new Set<NodeId>();
    let current: NodeId | null = id;
    while (current !== null) {
      if (seen.has(current)) return undefined; // 循環（D05）
      seen.add(current);
      const node = instance.node(current);
      if (node === undefined) return undefined; // 親の不在（D04）、またはノード自体が無い
      path.push(node);
      current = node.parent;
    }
    return path;
  }

  return {
    depth(id) {
      return chain(id)?.length ?? null;
    },
    outline(id) {
      if (outlines.has(id)) return outlines.get(id) ?? null;
      const path = chain(id);
      const result = path === undefined ? null : path.map(positionOf).reverse().join(".");
      outlines.set(id, result);
      return result;
    },
  };
}
