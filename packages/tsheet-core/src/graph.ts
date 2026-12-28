// 有向グラフの共通処理。計算の依存の循環（S08、schema/deps.ts）と ref の循環（D25、eval/ref-cycle.ts）が使う。

/** 強連結成分（Tarjan、反復版）。各成分の頂点は昇順、成分は最小の頂点の昇順。 */
export function stronglyConnected(vertices: readonly number[], adjacency: ReadonlyMap<number, readonly number[]>): number[][] {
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
