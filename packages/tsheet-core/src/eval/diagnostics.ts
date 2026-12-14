// 計算フィールド（rollup・formula）の評価で生じる診断（本体仕様 §8.1・§8.3・§12.2、エンジン API 仕様 §9）。
// 全体の診断への組み込み（D 系の検証、`Engine.diagnostics`）は X-12・X-13 で行う。
//
//  - D10（error）：formula の結果をフィールドの型に変換できない、または制約・format に違反している。
//  - D17（info）：rollup の `whenNoSource: "input"` の入力値が、対象ノードがあるため無視されている。
//  - E20（error）：rollup の where・formula の評価が制限を超えたため、結果を空にした。
// 順序はノードの id のコードポイント順 × 型のフィールドの宣言順、続いてルートのフィールドの宣言順。
// 1 つのフィールドでは D10 → D17 → E20 の順。
import type { Diagnostic, NodeId } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import type { FieldDef, SchemaModel } from "../schema/model.ts";
import { VALUE_DIAGNOSTIC_CODE, VALUE_VIOLATION_MESSAGES } from "../value/validate.ts";
import { limitDiagnostic } from "./evaluate.ts";
import type { Effective, Evaluator } from "./evaluator.ts";
import { EVAL_LIMITS, type EvalLimits } from "./expr-eval.ts";

/** D17 の診断コード。 */
export const IGNORED_INPUT_DIAGNOSTIC_CODE = "D17";

/**
 * 計算フィールド（rollup・formula）の診断。`nodes` は対象のノードの id（順不同）。`limits` は評価器に渡したものと同じにする。
 */
export function computedDiagnostics(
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
    for (const def of computedFields(type.fields)) {
      const r = evaluator.effective(node.id, def.id);
      if (r !== undefined) report(out, r, { node: node.id, type: node.type, field: def.id }, limits);
    }
  }
  for (const def of computedFields(model.root.fields)) {
    const r = evaluator.param(def.id);
    if (r !== undefined) report(out, r, { type: "Root", field: def.id }, limits);
  }
  return out;
}

function computedFields(fields: readonly FieldDef[]): FieldDef[] {
  return fields.filter((f) => f.computed?.kind === "rollup" || f.computed?.kind === "formula");
}

function report(out: Diagnostic[], r: Effective, at: NonNullable<Diagnostic["at"]>, limits: EvalLimits): void {
  if (r.invalid !== undefined) {
    out.push({
      code: VALUE_DIAGNOSTIC_CODE,
      severity: "error",
      message: `${at.field ?? ""}（formula の結果）：${VALUE_VIOLATION_MESSAGES[r.invalid.reason]}`,
      at,
      detail: { reason: r.invalid.reason, value: r.invalid.value, computed: "formula" },
    });
  }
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
