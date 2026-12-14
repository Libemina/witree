// 任意の式の評価（エンジン API 仕様 §9 の `evaluate` の本体、X-07）。Engine への組み込みは X-13 で行う。
//
//  - 式は `adhoc` 目的として、文脈のノードの型（ルートなら "Root"）で型検査する。誤りは S07（ok: false）。
//  - 文脈のノードが無ければ E08、その型がスキーマに無ければ E01（ok: false）。
//  - 評価時の制限（§9）を超えたら、結果を空（null）として E20 を diagnostics に入れる（ok: true）。
//  - 結果は保存せず、状態を変えない。インスタンスには書き込まず、評価器のメモ（実効値の決定的なキャッシュ）を使うだけ。
//
// 参照の値は評価器の実効値から取る：
//   `x`         文脈のノードの実効値（ルートが文脈なら params）
//   `parent.x`  親の実効値。親がルートなら params、親が見つからない（D04）なら空
//   `root.x`    params の実効値
// formula の実効値は X-11 までは求まらないので空として扱う（eval/refs.ts）。
import type { Diagnostic, ExprContext, NodeId, Result, Value } from "../api.ts";
import type { ClockSnapshot, FiscalSettings } from "../date.ts";
import { formatDecimal } from "../decimal.ts";
import { checkExpressionIn, problemToDiagnostic } from "../expr/check.ts";
import type { SchemaModel } from "../schema/model.ts";
import type { Evaluator } from "./evaluator.ts";
import { evaluateAst, EVAL_LIMITS, type EvalLimits, type LimitReason } from "./expr-eval.ts";
import type { Instance, InstanceNode } from "./instance.ts";
import { createNodeTree, type NodeTree } from "./node-info.ts";
import { createRefs, nodeContext } from "./refs.ts";
import { roundDecimalValue, type RtValue } from "./value.ts";

/** E20 の診断コード。 */
export const LIMIT_DIAGNOSTIC_CODE = "E20";

export interface EvaluateInput {
  readonly model: SchemaModel;
  readonly instance: Instance;
  /** `model` と `instance` から作った評価器。 */
  readonly evaluator: Evaluator;
  /** `DEPTH()`・`OUTLINE()` の材料。無ければ `instance` から作る。 */
  readonly tree?: NodeTree;
  /** 全体再計算の開始時に読んだ今日と現在時刻。 */
  readonly clock: ClockSnapshot;
  readonly fiscal: FiscalSettings;
}

export interface EvaluateOptions {
  /** 既定は EVAL_LIMITS（エンジン API 仕様 §9）。 */
  readonly limits?: EvalLimits;
}

export type EvaluateTarget = { readonly node: NodeId } | { readonly root: true };

const LIMIT_MESSAGE: Readonly<Record<LimitReason, string>> = {
  steps: "式の評価が演算ステップ数の上限を超えたため、結果を空にしました",
  stringLength: "文字列演算の結果が長さの上限を超えたため、結果を空にしました",
  regex: "正規表現のパターンまたはフラグが制約に違反したため、結果を空にしました",
};

/** 式を評価する（`Engine.evaluate` の本体）。 */
export function evaluateExpression(
  input: EvaluateInput,
  expr: string,
  at: EvaluateTarget,
  opts: EvaluateOptions = {},
): Result<{ value: Value; type: string }> {
  const { model, instance, evaluator } = input;
  let node: InstanceNode | undefined;
  if ("node" in at) {
    node = instance.node(at.node);
    if (node === undefined) {
      return {
        ok: false,
        errors: [{ code: "E08", severity: "error", message: `ノード "${at.node}" はありません`, at: { node: at.node }, detail: { reason: "unknownNode" } }],
      };
    }
  }
  const typeName = node === undefined ? "Root" : node.type;
  const where: Diagnostic["at"] = node === undefined ? { type: "Root" } : { node: node.id, type: node.type };
  const container = model.typeOrRoot(typeName);
  if (container === undefined) {
    return {
      ok: false,
      errors: [{ code: "E01", severity: "error", message: `型 "${typeName}" はスキーマにありません`, at: where, detail: { reason: "unknownContextType" } }],
    };
  }

  const ctx: ExprContext = { type: typeName, purpose: "adhoc" };
  const checked = checkExpressionIn(model, expr, ctx, container);
  if (checked.info === undefined || checked.ast === undefined) {
    return { ok: false, errors: checked.problems.map((p) => problemToDiagnostic(p, ctx, where)) };
  }

  const limits = opts.limits ?? EVAL_LIMITS;
  const outcome = evaluateAst(checked.ast, {
    refs: createRefs(model, instance, evaluator, node),
    ...(checked.callTypes === undefined ? {} : { callTypes: checked.callTypes }),
    limits,
    clock: input.clock,
    fiscal: input.fiscal,
    ...(node === undefined ? {} : { node: nodeContext(node, input.tree ?? createNodeTree(instance)) }),
  });
  const type = checked.info.resultType;
  if (outcome.ok) return { ok: true, value: { value: toValue(outcome.value), type }, diagnostics: [] };
  const diagnostic = limitDiagnostic(outcome.limit, limits, where);
  return { ok: true, value: { value: null, type }, diagnostics: [diagnostic] };
}

/** 評価時の制限を超えたことの診断（E20）。 */
export function limitDiagnostic(reason: LimitReason, limits: EvalLimits, at: Diagnostic["at"]): Diagnostic {
  const limit = reason === "steps" ? limits.maxSteps : reason === "stringLength" ? limits.maxStringLength : undefined;
  return {
    code: LIMIT_DIAGNOSTIC_CODE,
    severity: "error",
    message: LIMIT_MESSAGE[reason],
    ...(at === undefined ? {} : { at }),
    detail: { reason, ...(limit === undefined ? {} : { limit }) },
  };
}

/** 式の値を保存形式の値にする。decimal は名目の scale に丸めた文字列。 */
function toValue(v: RtValue): Value {
  if (v === null) return null;
  switch (v.type) {
    case "decimal":
      return formatDecimal(roundDecimalValue(v, v.nominal), v.nominal);
    case "list":
      return [...v.value];
    default:
      return v.value;
  }
}
