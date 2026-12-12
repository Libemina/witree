// 実効値の評価器への入力（インスタンス）。
//
// データの読み込み（L-05）とは独立に、評価器が必要とする最小限の形だけを決める。
// 読み込み済みのワークブックや、トランザクション適用後の状態は、この形に合わせて評価器へ渡す。
// 構造の検証（D04 親の不在、D05 親子の循環など）は前提にしない。評価器はそれらがあっても止まる。
import type { FieldId, NodeId, Order, TypeName, Value, Values } from "../api.ts";

/** 評価に使うノード。`values` は保存値（キー無し＝未設定、null＝明示的な空）。 */
export interface InstanceNode {
  readonly id: NodeId;
  readonly type: TypeName;
  readonly parent: NodeId | null;
  readonly values: Readonly<Values>;
  /** 兄弟間の並び順（`OUTLINE()` が使う）。無ければ空文字として並べる。 */
  readonly order?: Order;
  /** システム項目（本体仕様 §11.2。`CREATED()` などが使う）。未記録なら無い。 */
  readonly created?: string;
  readonly updated?: string;
  readonly createdBy?: string;
  readonly updatedBy?: string;
}

export interface Instance {
  node(id: NodeId): InstanceNode | undefined;
  /** ルートのフィールドの保存値（workbook.json の `params`）。 */
  param(field: FieldId): Value | undefined;
  /** 親が `parent` のノード（ルート直下は null）。並びは入力の順で、order による整列はしない。 */
  children(parent: NodeId | null): readonly InstanceNode[];
}

/**
 * ノードの配列と params からインスタンスを作る。id が重複する場合（D02）は先に現れたものを使う。
 * 引きはプロトタイプのキーの事故を避けるため Map と Object.hasOwn で行う。
 */
export function createInstance(nodes: readonly InstanceNode[], params: Readonly<Values> = {}): Instance {
  const byId = new Map<NodeId, InstanceNode>();
  const byParent = new Map<NodeId | null, InstanceNode[]>();
  for (const n of nodes) {
    if (byId.has(n.id)) continue;
    byId.set(n.id, n);
    const siblings = byParent.get(n.parent);
    if (siblings === undefined) byParent.set(n.parent, [n]);
    else siblings.push(n);
  }
  return {
    node: (id) => byId.get(id),
    param: (field) => (Object.hasOwn(params, field) ? params[field] : undefined),
    children: (parent) => byParent.get(parent) ?? [],
  };
}

/** 保存値の引き。キーが無ければ undefined（未設定）。 */
export function storedValue(values: Readonly<Values>, field: FieldId): Value | undefined {
  return Object.hasOwn(values, field) ? values[field] : undefined;
}
