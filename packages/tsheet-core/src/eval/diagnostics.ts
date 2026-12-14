// rollup の評価で生じる診断（本体仕様 §8.1・§12.2 の D17、エンジン API 仕様 §9 の E20）。
// 全体の診断への組み込み（D 系の検証、`Engine.diagnostics`）は X-12・X-13 で行う。
//
//  - D17（info）：`whenNoSource: "input"` の入力値が、対象ノードがあるため無視されている。
//  - E20（error）：rollup の where の評価が制限を超えたため、集計結果を空にした。
// 順序はノードの id のコードポイント順 × 型のフィールドの宣言順、続いてルートのフィールドの宣言順。
import type { Diagnostic, NodeId } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import type { FieldDef, SchemaModel } from "../schema/model.ts";
import { limitDiagnostic } from "./evaluate.ts";
import type { Effective, Evaluator } from "./evaluator.ts";
import { EVAL_LIMITS, type EvalLimits } from "./expr-eval.ts";

/** D17 の診断コード。 */
export const IGNORED_INPUT_DIAGNOSTIC_CODE = "D17";

/**
 * rollup のフィールドの診断。`nodes` は対象のノードの id（順不同）。`limits` は評価器に渡したものと同じにする。
 */
export function rollupDiagnostics(
  model: SchemaModel,
  nodes: Iterable<{ readonly id: NodeId; readonly type: string }>,
  evaluator: Evaluator,
  limits: EvalLimits = EVAL_LIMITS,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const sorted = [...nodes].sort((a, b) => compareCodePoints(a.id, b.id));
  for (const node of sorted) {
    const type = model.typeIndex.get(node.type);
    if (type === undefined) continue;
    for (const def of rollupFields(type.fields)) {
      const r = evaluator.effective(node.id, def.id);
      if (r !== undefined) report(out, r, { node: node.id, type: node.type, field: def.id }, limits);
    }
  }
  for (const def of rollupFields(model.root.fields)) {
    const r = evaluator.param(def.id);
    if (r !== undefined) report(out, r, { type: "Root", field: def.id }, limits);
  }
  return out;
}

function rollupFields(fields: readonly FieldDef[]): FieldDef[] {
  return fields.filter((f) => f.computed?.kind === "rollup");
}

function report(out: Diagnostic[], r: Effective, at: NonNullable<Diagnostic["at"]>, limits: EvalLimits): void {
  if (r.ignoredInput === true) {
    out.push({
      code: IGNORED_INPUT_DIAGNOSTIC_CODE,
      severity: "info",
      message: "集計の対象があるため、入力値は無視されています",
      at,
      detail: { reason: "ignoredInput" },
    });
  }
  if (r.limit !== undefined) out.push(limitDiagnostic(r.limit, limits, at));
}
