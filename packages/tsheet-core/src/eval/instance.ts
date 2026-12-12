// 実効値の評価器への入力（インスタンス）。
//
// データの読み込み（L-05）とは独立に、評価器が必要とする最小限の形だけを決める。
// 読み込み済みのワークブックや、トランザクション適用後の状態は、この形に合わせて評価器へ渡す。
// 構造の検証（D04 親の不在、D05 親子の循環など）は前提にしない。評価器はそれらがあっても止まる。
import type { FieldId, NodeId, TypeName, Value, Values } from "../api.ts";

/** 評価に使うノード。`values` は保存値（キー無し＝未設定、null＝明示的な空）。 */
export interface InstanceNode {
  readonly id: NodeId;
  readonly type: TypeName;
  readonly parent: NodeId | null;
  readonly values: Readonly<Values>;
}

export interface Instance {
  node(id: NodeId): InstanceNode | undefined;
  /** ルートのフィールドの保存値（workbook.json の `params`）。 */
  param(field: FieldId): Value | undefined;
}

/**
 * ノードの配列と params からインスタンスを作る。id が重複する場合（D02）は先に現れたものを使う。
 * 引きはプロトタイプのキーの事故を避けるため Map と Object.hasOwn で行う。
 */
export function createInstance(nodes: readonly InstanceNode[], params: Readonly<Values> = {}): Instance {
  const byId = new Map<NodeId, InstanceNode>();
  for (const n of nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  return {
    node: (id) => byId.get(id),
    param: (field) => (Object.hasOwn(params, field) ? params[field] : undefined),
  };
}

/** 保存値の引き。キーが無ければ undefined（未設定）。 */
export function storedValue(values: Readonly<Values>, field: FieldId): Value | undefined {
  return Object.hasOwn(values, field) ? values[field] : undefined;
}
