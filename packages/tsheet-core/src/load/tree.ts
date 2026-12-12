// 木構造の検証（本体仕様 §4・§5・§12.2 の D03〜D09）。
//
// 対象は id ごとに最初に現れたレコード（D02 の 2 件目以降は除く）。スキーマがない場合（S14）は、
// スキーマを使わない D04（親の不在）と D05（循環）だけを検査する。
//
// 仕様に明記がなく、保守的に解釈した点：
//  1. D03 の型、D04 の親、D05 の循環に当たるノードについては、D06（置けない型）の判定を行わない。親の型が不明でも行わない。
//  2. D05 は循環の上にある各ノードに 1 件ずつ報告する。循環にぶら下がるだけのノード（循環の上にない）は D05 にしない。
//     `detail.cycle` には、循環を親の向きにたどった id の列を、最小の id（コードポイント順）から始めて入れる。
//  3. D07 は、同じ親の下の `cardinality: "one"` の子を (order, id) の順に並べ、2 件目以降に報告する。
//  4. D08 は親（ルートを含む）に報告する。`cardinality: "one"` の `required` の子も対象とする（作成時に自動生成されるが、
//     外部の編集で欠けうる）。
//  5. D09 の段数は、そのノードから親をたどって同じ型が連続する数（自身を含む）。`maxDepth` を超えた各ノードに報告する。
import type { Diagnostic, NodeId, PartPath, TypeName } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import type { SchemaModel, TypeDef } from "../schema/index.ts";
import type { DataRecord } from "./data.ts";

/** ルート直下を表す親のキー。 */
const ROOT_KEY = null;

function nodeAt(node: DataRecord, part: PartPath): NonNullable<Diagnostic["at"]> {
  return { node: node.id, type: node.type, part, line: node.line };
}

function bySiblingOrder(a: DataRecord, b: DataRecord): number {
  return compareCodePoints(a.order, b.order) || compareCodePoints(a.id, b.id);
}

/** 循環の上にあるノードの集合と、循環ごとの id の列（発見順）。 */
function findCycles(nodes: readonly DataRecord[], byId: ReadonlyMap<NodeId, DataRecord>): { inCycle: Set<NodeId>; cycles: NodeId[][] } {
  const done = new Set<NodeId>();
  const inCycle = new Set<NodeId>();
  const cycles: NodeId[][] = [];
  for (const start of nodes) {
    if (done.has(start.id)) continue;
    const path: NodeId[] = [];
    const indexInPath = new Map<NodeId, number>();
    let current: DataRecord | undefined = start;
    while (current !== undefined && !done.has(current.id)) {
      const seen = indexInPath.get(current.id);
      if (seen !== undefined) {
        const cycle = path.slice(seen);
        for (const id of cycle) inCycle.add(id);
        cycles.push(cycle);
        break;
      }
      indexInPath.set(current.id, path.length);
      path.push(current.id);
      current = current.parent === null ? undefined : byId.get(current.parent);
    }
    for (const id of path) done.add(id);
  }
  return { inCycle, cycles };
}

/** 最小の id から始まるように回転する。 */
function rotateToMin(cycle: readonly NodeId[]): NodeId[] {
  let min = 0;
  for (let i = 1; i < cycle.length; i++) if (compareCodePoints(cycle[i] ?? "", cycle[min] ?? "") < 0) min = i;
  return [...cycle.slice(min), ...cycle.slice(0, min)];
}

export function validateTree(nodes: readonly DataRecord[], schema: SchemaModel | undefined, part: PartPath): Diagnostic[] {
  const byId = new Map<NodeId, DataRecord>();
  for (const n of nodes) byId.set(n.id, n);
  const typeOf = (name: TypeName): TypeDef | undefined => schema?.typeIndex.get(name);

  const d03: Diagnostic[] = [];
  const d04: Diagnostic[] = [];
  const d05: Diagnostic[] = [];
  const d06: Diagnostic[] = [];
  const d07: Diagnostic[] = [];
  const d08: Diagnostic[] = [];
  const d09: Diagnostic[] = [];

  // D03・D04
  for (const n of nodes) {
    if (schema !== undefined && typeOf(n.type) === undefined) {
      d03.push({
        code: "D03",
        severity: "error",
        message: `型 ${n.type} はスキーマに存在しません`,
        at: nodeAt(n, part),
        detail: { reason: "unknownType" },
      });
    }
    if (n.parent !== null && !byId.has(n.parent)) {
      d04.push({
        code: "D04",
        severity: "error",
        message: `親のノード ${n.parent} が存在しません`,
        at: nodeAt(n, part),
        detail: { reason: "missingParent", parent: n.parent },
      });
    }
  }

  // D05
  const { inCycle, cycles } = findCycles(nodes, byId);
  for (const cycle of cycles) {
    const rotated = rotateToMin(cycle);
    for (const id of rotated) {
      const n = byId.get(id);
      if (n === undefined) continue;
      d05.push({
        code: "D05",
        severity: "error",
        message: `親子関係が循環しています（${rotated.length} 件）`,
        at: nodeAt(n, part),
        detail: { reason: "cycle", cycle: rotated },
      });
    }
  }

  if (schema !== undefined) {
    // 親（ルートは null）ごとの子。親が存在しない子（D04）は入れない。
    const children = new Map<NodeId | null, DataRecord[]>();
    children.set(ROOT_KEY, []);
    for (const n of nodes) children.set(n.id, []);
    for (const n of nodes) {
      if (n.parent !== null && !byId.has(n.parent)) continue;
      children.get(n.parent)?.push(n);
    }
    /** 親のコンテナ。ルート直下ならルート、親の型が不明・親が存在しないなら undefined。 */
    const containerOf = (parent: NodeId | null): TypeDef | undefined => {
      if (parent === null) return schema.root;
      const p = byId.get(parent);
      return p === undefined ? undefined : typeOf(p.type);
    };

    // D06
    for (const n of nodes) {
      if (typeOf(n.type) === undefined || inCycle.has(n.id)) continue;
      const container = containerOf(n.parent);
      if (container === undefined || container.childIndex.has(n.type)) continue;
      d06.push({
        code: "D06",
        severity: "error",
        message: container.isRoot ? `型 ${n.type} はルート直下に置けません` : `型 ${n.type} は ${container.name} の下に置けません`,
        at: nodeAt(n, part),
        detail: { reason: "childNotAllowed", parentType: container.name },
      });
    }

    // D07・D08（ルート → ノードの行順）
    const parents: (DataRecord | null)[] = [null, ...nodes];
    for (const p of parents) {
      const container = p === null ? schema.root : typeOf(p.type);
      if (container === undefined) continue;
      const kids = children.get(p === null ? ROOT_KEY : p.id) ?? [];
      for (const rule of container.children) {
        const ofType = kids.filter((k) => k.type === rule.child);
        if (rule.cardinality === "one" && ofType.length > 1) {
          const sorted = [...ofType].sort(bySiblingOrder);
          for (const extra of sorted.slice(1)) {
            d07.push({
              code: "D07",
              severity: "error",
              message: `型 ${rule.child} は ${container.isRoot ? "ルート直下" : container.name} に 1 件までです（${ofType.length} 件あります）`,
              at: nodeAt(extra, part),
              detail: { reason: "cardinalityOne", parent: p === null ? null : p.id, count: ofType.length },
            });
          }
        }
        if (rule.required && ofType.length === 0) {
          d08.push({
            code: "D08",
            severity: "error",
            message: `必須の子（型 ${rule.child}）がありません`,
            at: p === null ? { type: "Root", part } : nodeAt(p, part),
            detail: { reason: "requiredChildMissing", parent: p === null ? null : p.id, child: rule.child },
          });
        }
      }
    }

    // D09
    for (const n of nodes) {
      const def = typeOf(n.type);
      if (def?.maxDepth === undefined || inCycle.has(n.id)) continue;
      let depth = 1;
      let current = n.parent === null ? undefined : byId.get(n.parent);
      // 循環にぶら下がるノードでも止まるよう、たどる段数をノード数で抑える。
      while (current?.type === n.type && depth <= nodes.length) {
        depth++;
        current = current.parent === null ? undefined : byId.get(current.parent);
      }
      if (depth > def.maxDepth) {
        d09.push({
          code: "D09",
          severity: "error",
          message: `型 ${n.type} の入れ子が maxDepth（${def.maxDepth}）を超えています（${depth} 段目）`,
          at: nodeAt(n, part),
          detail: { reason: "maxDepthExceeded", maxDepth: def.maxDepth, depth },
        });
      }
    }
  }

  return [...d03, ...d04, ...d05, ...d06, ...d07, ...d08, ...d09];
}
