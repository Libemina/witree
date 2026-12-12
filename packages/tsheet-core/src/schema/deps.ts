// 計算の依存グラフと循環検出（本体仕様 §8.4、S08）。
//
// 頂点は「型.フィールド」（Root のフィールドを含む）。辺は「値を求めるのに必要なフィールド」へ向かい、
// インスタンス上でどのノードを指すかの向きを持つ：
//   down       必ず真の子孫（rollup の sourceField / weight、where の自ノード参照）
//   up         必ず真の祖先（inherit、formula の parent.x、Root 以外からの root.x）
//   same       同じノード（formula の自ノード参照、Root での root.x、depth: children の where の parent.x）
//   sameOrDown 同じノードか子孫（depth: descendants の where の parent.x）
//
// 判定：強連結成分の内側に up と down / sameOrDown の辺が両方あれば往復できるので循環とする（mixedDirection）。
// そうでなければ、same / sameOrDown の辺だけの部分グラフに循環がある場合だけ循環とする（sameNode）。
// 向きが一方向にそろった循環（自己集計、自己再帰型の inherit、parent.x の連鎖）はインスタンス上で閉じないので対象外。
//
// checks と titleTemplate はフィールドの値を作らないので辺を作らない。存在しないフィールドへの参照は
// S04 / S07 で報告済みなので辺にしない。頂点・成分の順序は宣言順にだけ依存する（決定性）。
import type { FieldId } from "../api.ts";
import { checkExpressionIn } from "../expr/check.ts";
import type { ContainerName, FieldDef, SchemaModel, TypeDef } from "./model.ts";

export type DependencyDirection = "same" | "down" | "up" | "sameOrDown";
export type DependencyVia = "rollupSource" | "rollupWeight" | "rollupWhere" | "inherit" | "formula";

export interface DependencyNode {
  readonly type: ContainerName;
  readonly field: FieldId;
}

export interface DependencyEdge {
  /** 依存する側（頂点の添字）。 */
  readonly from: number;
  /** 依存される側（頂点の添字）。 */
  readonly to: number;
  readonly direction: DependencyDirection;
  readonly via: DependencyVia;
}

export interface DependencyGraph {
  /** コンテナ（Root → types）とフィールドの宣言順。 */
  readonly nodes: readonly DependencyNode[];
  /** 依存する側の頂点の順、同じ頂点の中では作った順。重複は除く。 */
  readonly edges: readonly DependencyEdge[];
  indexOf(type: ContainerName, field: FieldId): number | undefined;
}

export interface DependencyCycle {
  readonly reason: "mixedDirection" | "sameNode";
  /** 循環に関わる頂点（宣言順）。 */
  readonly nodes: readonly DependencyNode[];
}

/** スキーマから依存グラフを作る。 */
export function buildDependencyGraph(model: SchemaModel): DependencyGraph {
  const containers: readonly TypeDef[] = [model.root, ...model.types];
  const nodes: DependencyNode[] = [];
  const index = new Map<ContainerName, Map<FieldId, number>>();
  for (const c of containers) {
    const m = new Map<FieldId, number>();
    for (const f of c.fields) {
      m.set(f.id, nodes.length);
      nodes.push({ type: c.name, field: f.id });
    }
    index.set(c.name, m);
  }
  const indexOf = (type: ContainerName, field: FieldId): number | undefined => index.get(type)?.get(field);

  const edges: DependencyEdge[] = [];
  const seen = new Set<string>();
  const add = (from: number, type: ContainerName, field: FieldId, direction: DependencyDirection, via: DependencyVia): void => {
    const to = indexOf(type, field);
    if (to === undefined) return;
    const key = `${String(from)}:${String(to)}:${direction}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to, direction, via });
  };
  /** 式中の参照から辺を作る。`container` は式の文脈。 */
  const addReferences = (
    from: number,
    text: string,
    purpose: "formula" | "rollupWhere",
    container: TypeDef,
    dirs: { self: DependencyDirection; parent: DependencyDirection; root: DependencyDirection },
    via: DependencyVia,
    parentAllowed: (parent: ContainerName) => boolean = () => true,
  ): void => {
    const refs = checkExpressionIn(model, text, { type: container.name, purpose }, container).references;
    for (const x of refs.self) add(from, container.name, x, dirs.self, via);
    if (!container.isRoot) {
      for (const x of refs.parent) {
        for (const p of model.parentTypes(container.name)) if (parentAllowed(p)) add(from, p, x, dirs.parent, via);
      }
    }
    for (const x of refs.root) add(from, "Root", x, dirs.root, via);
  };

  for (const c of containers) {
    for (const f of c.fields) {
      const from = indexOf(c.name, f.id);
      if (from === undefined) continue;
      addFieldEdges(model, containers, c, f, from, add, addReferences);
    }
  }
  return { nodes, edges, indexOf };
}

function addFieldEdges(
  model: SchemaModel,
  containers: readonly TypeDef[],
  owner: TypeDef,
  field: FieldDef,
  from: number,
  add: (from: number, type: ContainerName, field: FieldId, direction: DependencyDirection, via: DependencyVia) => void,
  addReferences: (
    from: number,
    text: string,
    purpose: "formula" | "rollupWhere",
    container: TypeDef,
    dirs: { self: DependencyDirection; parent: DependencyDirection; root: DependencyDirection },
    via: DependencyVia,
    parentAllowed?: (parent: ContainerName) => boolean,
  ) => void,
): void {
  const computed = field.computed;
  if (computed === undefined) return;
  // Root から見た root.x は同じノード、それ以外からは真の祖先。
  const rootDir: DependencyDirection = owner.isRoot ? "same" : "up";
  switch (computed.kind) {
    case "rollup": {
      const source = model.typeIndex.get(computed.sourceType);
      if (source === undefined) return; // S01
      if (computed.sourceField !== undefined) add(from, source.name, computed.sourceField, "down", "rollupSource");
      if (computed.weight !== undefined) add(from, source.name, computed.weight, "down", "rollupWeight");
      if (computed.where !== undefined) {
        // where は対象ノード（子孫）を文脈とする。その親は、children なら集計するノード自身、descendants なら自身か子孫。
        // parent.x の行き先も、集計するノード自身か子孫になりうる型に限る。
        const children = computed.depth === "children";
        addReferences(
          from,
          computed.where.text,
          "rollupWhere",
          source,
          { self: "down", parent: children ? "same" : "sameOrDown", root: rootDir },
          "rollupWhere",
          (p) => p === owner.name || (!children && model.canContain(owner.name, p, "descendants")),
        );
      }
      return;
    }
    case "inherit": {
      if (owner.isRoot) return; // S13
      const name = owner.name;
      const candidates =
        computed.fromType === undefined
          ? containers.filter((t) => !t.isRoot && t.fieldIndex.has(computed.field) && model.canContain(t.name, name, "descendants"))
          : [model.typeOrRoot(computed.fromType)].filter(
              (t): t is TypeDef => t !== undefined && !t.isRoot && t.fieldIndex.has(computed.field) && model.canContain(t.name, name, "descendants"),
            );
      for (const t of candidates) add(from, t.name, computed.field, "up", "inherit");
      // 祖先に候補がない場合の root.fields へのフォールバック（§8.2）。
      add(from, "Root", computed.field, "up", "inherit");
      return;
    }
    case "formula":
      addReferences(from, computed.expr.text, "formula", owner, { self: "same", parent: "up", root: rootDir }, "formula");
      return;
  }
}

/** 強連結成分（Tarjan、反復版）。各成分の頂点は昇順、成分は最小の頂点の昇順。 */
function stronglyConnected(vertices: readonly number[], adjacency: ReadonlyMap<number, readonly number[]>): number[][] {
  const order = new Map<number, number>();
  const low = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const out: number[][] = [];
  let counter = 0;
  for (const start of vertices) {
    if (order.has(start)) continue;
    const work: { v: number; i: number }[] = [{ v: start, i: 0 }];
    order.set(start, counter);
    low.set(start, counter);
    counter++;
    stack.push(start);
    onStack.add(start);
    while (work.length > 0) {
      const top = work[work.length - 1];
      if (top === undefined) break;
      const next = adjacency.get(top.v) ?? [];
      const w = next[top.i];
      if (w !== undefined) {
        top.i++;
        if (!order.has(w)) {
          order.set(w, counter);
          low.set(w, counter);
          counter++;
          stack.push(w);
          onStack.add(w);
          work.push({ v: w, i: 0 });
        } else if (onStack.has(w)) {
          low.set(top.v, Math.min(low.get(top.v) ?? 0, order.get(w) ?? 0));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent !== undefined) low.set(parent.v, Math.min(low.get(parent.v) ?? 0, low.get(top.v) ?? 0));
      if (low.get(top.v) === order.get(top.v)) {
        const component: number[] = [];
        for (;;) {
          const x = stack.pop();
          if (x === undefined) break;
          onStack.delete(x);
          component.push(x);
          if (x === top.v) break;
        }
        out.push(component.sort((a, b) => a - b));
      }
    }
  }
  return out.sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
}

function adjacencyOf(edges: readonly DependencyEdge[]): Map<number, number[]> {
  const adj = new Map<number, number[]>();
  for (const e of edges) {
    const list = adj.get(e.from);
    if (list === undefined) adj.set(e.from, [e.to]);
    else if (!list.includes(e.to)) list.push(e.to);
  }
  return adj;
}

/** インスタンス上で循環しうる成分を返す（S08）。成分は最初の頂点の宣言順。 */
export function findDependencyCycles(graph: DependencyGraph): DependencyCycle[] {
  const all = graph.nodes.map((_, i) => i);
  const out: { first: number; cycle: DependencyCycle }[] = [];
  const toCycle = (reason: DependencyCycle["reason"], members: readonly number[]): DependencyCycle => ({
    reason,
    nodes: members.map((i) => graph.nodes[i]).filter((n): n is DependencyNode => n !== undefined),
  });
  for (const component of stronglyConnected(all, adjacencyOf(graph.edges))) {
    const members = new Set(component);
    const internal = graph.edges.filter((e) => members.has(e.from) && members.has(e.to));
    if (internal.length === 0) continue;
    const hasUp = internal.some((e) => e.direction === "up");
    const hasDown = internal.some((e) => e.direction === "down" || e.direction === "sameOrDown");
    if (hasUp && hasDown) {
      out.push({ first: component[0] ?? 0, cycle: toCycle("mixedDirection", component) });
      continue;
    }
    const zero = internal.filter((e) => e.direction === "same" || e.direction === "sameOrDown");
    for (const sub of stronglyConnected(component, adjacencyOf(zero))) {
      const inner = new Set(sub);
      if (!zero.some((e) => inner.has(e.from) && inner.has(e.to))) continue;
      out.push({ first: sub[0] ?? 0, cycle: toCycle("sameNode", sub) });
    }
  }
  return out.sort((a, b) => a.first - b.first).map((x) => x.cycle);
}
