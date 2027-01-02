// 問い合わせ（エンジン API 仕様 §7.1・§8）：ノードの表示用の情報、祖先、検索。
//
// 戻り値は状態と共有しない（呼び出し側が書き換えても、エンジンの状態は変わらない）。
import type { Engine, ExprContext, FieldId, NodeId, NodeView, TypeName, Value } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import { simpleLower } from "../eval/casemap.ts";
import { evaluateAst, EVAL_LIMITS } from "../eval/expr-eval.ts";
import type { InstanceNode } from "../eval/instance.ts";
import { createRefs, nodeContext } from "../eval/refs.ts";
import { checkExpressionIn } from "../expr/check.ts";
import type { EngineState } from "./state.ts";

export type SearchQuery = Parameters<Engine["search"]>[0];

function copyValue(value: Value): Value {
  return Array.isArray(value) ? [...value] : value;
}

function titleOf(state: EngineState, node: InstanceNode): string {
  // スキーマを読めないときは、スキーマにない型（D03）と同じ形にする（eval/title.ts）。
  return state.evaluation?.title(node.id) ?? `${node.type} ${Array.from(node.id).slice(0, 8).join("")}`;
}

/** 型の全フィールドの実効値（宣言順）。評価の付帯情報（limit など）は含めない。 */
function effectiveOf(state: EngineState, node: InstanceNode): NodeView["effective"] {
  const entries: [FieldId, NodeView["effective"][string]][] = [];
  for (const def of state.evaluation?.model.typeIndex.get(node.type)?.fields ?? []) {
    const r = state.evaluation?.evaluator.effective(node.id, def.id);
    if (r === undefined) continue;
    entries.push([def.id, { value: copyValue(r.value), source: r.source, ...(r.from === undefined ? {} : { from: r.from }) }]);
  }
  return Object.fromEntries(entries);
}

export function nodeView(state: EngineState, node: InstanceNode): NodeView {
  return {
    id: node.id,
    type: node.type,
    parent: node.parent,
    order: node.order ?? "",
    // 位置が決まらないノード（D04・D05）は 0 と空文字。
    depth: state.tree.depth(node.id) ?? 0,
    outline: state.tree.outline(node.id) ?? "",
    title: titleOf(state, node),
    stored: Object.fromEntries(Object.entries(node.values).map(([field, value]) => [field, copyValue(value)])),
    effective: effectiveOf(state, node),
    hasChildren: state.instance.children(node.id).length > 0,
  };
}

/** 祖先（ルートに近い順、自身は含まない）。親の不在（D04）と循環（D05）では、たどれたところまで。 */
export function ancestorsOf(state: EngineState, id: NodeId): InstanceNode[] {
  const out: InstanceNode[] = [];
  const visited = new Set<NodeId>([id]);
  let parent = state.instance.node(id)?.parent ?? null;
  while (parent !== null && !visited.has(parent)) {
    visited.add(parent);
    const node = state.instance.node(parent);
    if (node === undefined) break;
    out.push(node);
    parent = node.parent;
  }
  return out.reverse();
}

/** すべてのノード。ツリーの行きがけ順、続いてルートからたどれないノード（D04・D05 とその子孫）の id 順。 */
function nodesInTreeOrder(state: EngineState): InstanceNode[] {
  const out: InstanceNode[] = [];
  const visited = new Set<NodeId>();
  const stack = [...state.tree.children(null)].reverse();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    visited.add(node.id);
    out.push(node);
    for (const child of [...state.tree.children(node.id)].reverse()) stack.push(child);
  }
  const rest = state.workbook.nodes.filter((n) => !visited.has(n.id)).sort((a, b) => compareCodePoints(a.id, b.id));
  return [...out, ...rest];
}

type Predicate = (node: InstanceNode) => boolean;

/** タイトルと string フィールドの実効値の部分一致。大文字と小文字は区別しない（`LOWER` と同じ変換）。 */
function textPredicate(state: EngineState, text: string): Predicate {
  const needle = simpleLower(text);
  const matches = (s: string): boolean => simpleLower(s).includes(needle);
  return (node) => {
    if (matches(titleOf(state, node))) return true;
    const fields = state.evaluation?.model.typeIndex.get(node.type)?.fields ?? [];
    return fields.some((def) => {
      if (def.type !== "string") return false;
      const value = state.evaluation?.evaluator.effective(node.id, def.id)?.value;
      return typeof value === "string" && matches(value);
    });
  };
}

/** 式が TRUE になるか。式に誤りがある型、空の結果、評価の制限の超過（E20）は一致しない。 */
function exprPredicate(state: EngineState, expr: string): Predicate {
  const { evaluation } = state;
  if (evaluation === undefined) return () => false;
  const { model, evaluator } = evaluation;
  const compiled = new Map<TypeName, ReturnType<typeof checkExpressionIn> | undefined>();
  const compile = (typeName: TypeName): ReturnType<typeof checkExpressionIn> | undefined => {
    if (compiled.has(typeName)) return compiled.get(typeName);
    const type = model.typeIndex.get(typeName);
    const ctx: ExprContext = { type: typeName, purpose: "filter" };
    const result = type === undefined ? undefined : checkExpressionIn(model, expr, ctx, type);
    compiled.set(typeName, result);
    return result;
  };
  return (node) => {
    const checked = compile(node.type);
    if (checked?.ast === undefined || checked.info === undefined) return false;
    const outcome = evaluateAst(checked.ast, {
      refs: createRefs(model, state.instance, evaluator, node),
      ...(checked.callTypes === undefined ? {} : { callTypes: checked.callTypes }),
      limits: EVAL_LIMITS,
      clock: state.clock,
      fiscal: state.fiscal,
      node: nodeContext(node, state.tree),
    });
    return outcome.ok && outcome.value?.type === "boolean" && outcome.value.value;
  };
}

/** 簡易検索。指定した条件をすべて満たすノードの id を、ツリーの順に返す。 */
export function searchNodes(state: EngineState, q: SearchQuery): NodeId[] {
  const predicates: Predicate[] = [];
  if (q.types !== undefined) {
    const types = new Set(q.types);
    predicates.push((node) => types.has(node.type));
  }
  if (q.text !== undefined && q.text !== "") predicates.push(textPredicate(state, q.text));
  if (q.expr !== undefined) predicates.push(exprPredicate(state, q.expr));

  const limit = q.limit ?? Infinity;
  const out: NodeId[] = [];
  for (const node of nodesInTreeOrder(state)) {
    if (out.length >= limit) break;
    if (predicates.every((p) => p(node))) out.push(node.id);
  }
  return out;
}
