// 実効値に対する値の検証（D10〜D14・D17・D25、本体仕様 §6〜§9・§12.2、X-12）。
// `Engine.load`・`Engine.diagnostics` への組み込みは engine/state.ts。
//
// 診断は次の順に並べる。それぞれの中は、ノードの id のコードポイント順 × 宣言順、続いてルートのフィールドの宣言順。
//  1. 計算フィールドの D10・D17・E20（eval/diagnostics.ts）
//  2. 継承した値の D10
//  3. D11  required の実効値が空
//  4. D12  unique 違反。重複したノードごとに 1 件
//  5. D13  checks 違反。評価の制限を超えたら E20
//  6. D14  ref の参照先がない・型が target に合わない
//  7. D25  ref の循環（eval/ref-cycle.ts）
//
// 保存値の D10（孤立サロゲートを含む）は読み込み時に検査する（value/validate.ts）ので、ここでは出さない。
//
// 継承した値の D10・D14 は、継承の経路のどこかで同じコードの違反があれば出さない（直すべき場所だけを示す）。
// 継承元では適合し、継承した側の定義（pattern・max・target など）にだけ違反する場合に、継承した側へ出す。
import type { Diagnostic, ExprContext, FieldId, NodeId, TypeName, Value } from "../api.ts";
import type { ClockSnapshot, FiscalSettings } from "../date.ts";
import { compareCodePoints } from "../compare.ts";
import { checkExpressionIn } from "../expr/check.ts";
import { isUuidV4 } from "../host/uuid.ts";
import type { CheckRule, FieldDef, SchemaModel, TypeDef, UniqueRule } from "../schema/model.ts";
import { normalizeValue, type ValueViolation } from "../value/normalize.ts";
import { VALUE_DIAGNOSTIC_CODE, VALUE_VIOLATION_MESSAGES } from "../value/validate.ts";
import { computedDiagnostics } from "./diagnostics.ts";
import { limitDiagnostic } from "./evaluate.ts";
import type { Effective, Evaluator } from "./evaluator.ts";
import { evaluateAst, EVAL_LIMITS, type EvalLimits } from "./expr-eval.ts";
import { findInheritSource } from "./inherit.ts";
import type { Instance, InstanceNode } from "./instance.ts";
import { createNodeTree, type NodeTree } from "./node-info.ts";
import { refCycleDiagnostics } from "./ref-cycle.ts";
import { createRefs, nodeContext } from "./refs.ts";
import { distinctKey, readableValue } from "./value.ts";

/** ここで検査する診断コード（D10・D17・D25・E20 は各モジュールの定数を使う）。 */
export const VALUE_VALIDATION_CODES = {
  /** `required` の実効値が空 */
  required: "D11",
  /** `unique` 違反 */
  unique: "D12",
  /** `checks` 違反 */
  check: "D13",
  /** `ref` の参照先がない、または `target` に含まれない型である */
  refTarget: "D14",
} as const;

/** D14 の `detail.reason`。 */
export type RefViolation = "refMissing" | "refType";

export interface ValidateValuesInput {
  readonly model: SchemaModel;
  /** 検証するノード（順不同、id は一意）。`instance` に含まれていること。 */
  readonly nodes: Iterable<InstanceNode>;
  readonly instance: Instance;
  /** `model` と `instance` から作った評価器。 */
  readonly evaluator: Evaluator;
  /** checks の `DEPTH()`・`OUTLINE()` の材料。無ければ `instance` から作る。 */
  readonly tree?: NodeTree;
  /** 評価器に渡したものと同じにする。 */
  readonly clock: ClockSnapshot;
  readonly fiscal: FiscalSettings;
  /** 評価器に渡したものと同じにする。既定は EVAL_LIMITS。 */
  readonly limits?: EvalLimits;
}

/** 検証の対象。`node` が無ければルート。 */
interface Target {
  readonly node?: InstanceNode;
  readonly type: TypeDef;
}

interface Context extends ValidateValuesInput {
  readonly tree: NodeTree;
  readonly limits: EvalLimits;
}

/** 実効値を検証して診断を返す。スキーマにない型のノード（D03）は対象外。 */
export function validateEffectiveValues(input: ValidateValuesInput): Diagnostic[] {
  const { model, evaluator } = input;
  const ctx: Context = { ...input, tree: input.tree ?? createNodeTree(input.instance), limits: input.limits ?? EVAL_LIMITS };

  const targets: Target[] = [];
  for (const node of [...input.nodes].sort((a, b) => compareCodePoints(a.id, b.id))) {
    const type = model.typeIndex.get(node.type);
    if (type !== undefined) targets.push({ node, type });
  }
  const nodes = targets.flatMap((t) => (t.node === undefined ? [] : [t.node]));
  targets.push({ type: model.root });

  return [
    ...computedDiagnostics(model, nodes, evaluator, ctx.limits),
    ...targets.flatMap((t) => inheritedValueDiagnostics(ctx, t)),
    ...targets.flatMap((t) => requiredDiagnostics(ctx, t)),
    ...uniqueDiagnostics(ctx, nodes),
    ...checkDiagnostics(ctx, nodes),
    ...targets.flatMap((t) => refTargetDiagnostics(ctx, t)),
    ...refCycleDiagnostics(model, nodes, evaluator),
  ];
}

function effectiveOf(ctx: Context, node: InstanceNode | undefined, field: FieldId): Effective | undefined {
  return node === undefined ? ctx.evaluator.param(field) : ctx.evaluator.effective(node.id, field);
}

function atField(target: Target, field: FieldId): NonNullable<Diagnostic["at"]> {
  return target.node === undefined ? { type: "Root", field } : { node: target.node.id, type: target.node.type, field };
}

/**
 * 継承した値の経路をさかのぼり、`violates` を満たす継承元があるか。
 * 継承していない（保存値・計算結果の）フィールドに着いたら、そこを調べて終わる。
 */
function violatedUpstream(ctx: Context, node: InstanceNode, def: FieldDef, violates: (def: FieldDef, effective: Effective) => boolean): boolean {
  const visited = new Set<NodeId>([node.id]);
  let current = node;
  let field = def;
  while (field.computed?.kind === "inherit") {
    const source = findInheritSource(ctx.model, ctx.instance, current, field, field.computed);
    if (source === undefined) return false;
    const next = source.node === undefined ? undefined : ctx.instance.node(source.node);
    const container = next === undefined ? ctx.model.root : ctx.model.typeIndex.get(next.type);
    const nextDef = container?.fieldIndex.get(source.field);
    const effective = effectiveOf(ctx, next, source.field);
    if (nextDef === undefined || effective === undefined) return false;
    if (violates(nextDef, effective)) return true;
    if (next === undefined || effective.source !== "inherited" || visited.has(next.id)) return false;
    visited.add(next.id);
    current = next;
    field = nextDef;
  }
  return false;
}

// ---------------------------------------------------------------------------
// D10（継承した値）

function violationOf(def: FieldDef, effective: Effective): ValueViolation | undefined {
  if (effective.invalid !== undefined) return effective.invalid.reason;
  const r = normalizeValue(def, effective.value);
  return r.ok ? undefined : r.violation;
}

function inheritedValueDiagnostics(ctx: Context, target: Target): Diagnostic[] {
  const { node, type } = target;
  if (node === undefined) return []; // ルートのフィールドは継承しない（S13）
  const out: Diagnostic[] = [];
  for (const def of type.fields) {
    if (def.computed?.kind !== "inherit") continue;
    const effective = effectiveOf(ctx, node, def.id);
    if (effective?.source !== "inherited") continue;
    const violation = violationOf(def, effective);
    if (violation === undefined || violatedUpstream(ctx, node, def, (d, e) => violationOf(d, e) !== undefined)) continue;
    out.push({
      code: VALUE_DIAGNOSTIC_CODE,
      severity: "error",
      message: `${def.id}（継承した値）：${VALUE_VIOLATION_MESSAGES[violation]}`,
      at: atField(target, def.id),
      detail: { reason: violation, value: effective.value, computed: "inherit", ...(effective.from === undefined ? {} : { from: effective.from }) },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// D11

/** 空の実効値か。保存値は正規化されていないことがあるので、`""` も空とみなす（§7）。空配列も空（§10.3）。 */
function isEmptyValue(value: Value | undefined): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

function requiredDiagnostics(ctx: Context, target: Target): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const def of target.type.fields) {
    if (!def.required) continue;
    if (def.computed?.kind === "rollup" && def.computed.whenNoSource !== "input") continue; // S11 で報告済み
    if (!isEmptyValue(effectiveOf(ctx, target.node, def.id)?.value)) continue;
    out.push({
      code: VALUE_VALIDATION_CODES.required,
      severity: "error",
      message: `${def.id}：必須の値が空です`,
      at: atField(target, def.id),
      detail: { reason: "required" },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// D12

function uniqueDiagnostics(ctx: Context, nodes: readonly InstanceNode[]): Diagnostic[] {
  const byType = new Map<TypeName, InstanceNode[]>();
  for (const node of nodes) {
    const list = byType.get(node.type);
    if (list === undefined) byType.set(node.type, [node]);
    else list.push(node);
  }

  const found: { readonly node: NodeId; readonly diagnostic: Diagnostic }[] = [];
  for (const type of ctx.model.types) {
    const members = byType.get(type.name) ?? [];
    for (const rule of type.unique) {
      const defs = rule.fields.map((id) => type.fieldIndex.get(id)).filter((d): d is FieldDef => d !== undefined);
      if (defs.length !== rule.fields.length) continue; // S10
      const groups = new Map<string, NodeId[]>();
      for (const node of members) {
        const key = uniqueKey(ctx, rule, defs, node);
        if (key === undefined) continue;
        const ids = groups.get(key);
        if (ids === undefined) groups.set(key, [node.id]);
        else ids.push(node.id);
      }
      for (const ids of groups.values()) {
        if (ids.length < 2) continue;
        for (const node of ids) found.push({ node, diagnostic: uniqueDiagnostic(type, rule, node, ids) });
      }
    }
  }
  // 安定ソートなので、同じノードの中では規則の宣言順が保たれる。
  return found.sort((a, b) => compareCodePoints(a.node, b.node)).map((f) => f.diagnostic);
}

function uniqueDiagnostic(type: TypeDef, rule: UniqueRule, node: NodeId, nodes: readonly NodeId[]): Diagnostic {
  const single = rule.fields.length === 1 ? rule.fields[0] : undefined;
  return {
    code: VALUE_VALIDATION_CODES.unique,
    severity: "error",
    message: rule.message ?? `${rule.fields.join("・")}：値が重複しています（${nodes.length} 件）`,
    at: { node, type: type.name, ...(single === undefined ? {} : { field: single }) },
    detail: { reason: "duplicate", index: rule.index, fields: [...rule.fields], nodes: [...nodes] },
  };
}

/** 範囲と値の組のキー。範囲が決まらない、または空値を含む組なら undefined（判定の対象外）。 */
function uniqueKey(ctx: Context, rule: UniqueRule, defs: readonly FieldDef[], node: InstanceNode): string | undefined {
  const scope = scopeKey(ctx, rule, node);
  if (scope === undefined) return undefined;
  const parts: string[] = [scope];
  for (const def of defs) {
    const key = valueKey(def, effectiveOf(ctx, node, def.id)?.value);
    if (key === undefined) return undefined;
    parts.push(key);
  }
  return JSON.stringify(parts);
}

function scopeKey(ctx: Context, rule: UniqueRule, node: InstanceNode): string | undefined {
  if (rule.scope === "workbook") return "";
  if (rule.scope === "parent") return node.parent ?? "";
  const visited = new Set<NodeId>([node.id]);
  let parent = node.parent;
  while (parent !== null && !visited.has(parent)) {
    visited.add(parent);
    const ancestor = ctx.instance.node(parent);
    if (ancestor === undefined) return undefined; // D04
    if (ancestor.type === rule.scope.ancestorType) return ancestor.id;
    parent = ancestor.parent;
  }
  return undefined;
}

/** 正規化した値の、比較演算子 `=` で等しければ同じになるキー。空・読めない値は undefined。 */
function valueKey(def: FieldDef, value: Value | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = normalizeValue(def, value).value as Value;
  // doc は式の値にならない（fromFieldValue が空にする）ので、パスの文字列で比べる。
  if (def.type === "doc") return typeof normalized === "string" && normalized !== "" ? `s:${normalized}` : undefined;
  const v = readableValue(def, normalized);
  return v === null ? undefined : distinctKey(v);
}

// ---------------------------------------------------------------------------
// D13

function checkDiagnostics(ctx: Context, nodes: readonly InstanceNode[]): Diagnostic[] {
  const compiled = new Map<CheckRule, ReturnType<typeof checkExpressionIn>>();
  const compile = (type: TypeDef, rule: CheckRule): ReturnType<typeof checkExpressionIn> => {
    let c = compiled.get(rule);
    if (c === undefined) {
      const exprCtx: ExprContext = { type: type.name, purpose: "check" };
      c = checkExpressionIn(ctx.model, rule.expr.text, exprCtx, type);
      compiled.set(rule, c);
    }
    return c;
  };

  const out: Diagnostic[] = [];
  for (const node of nodes) {
    const type = ctx.model.typeIndex.get(node.type);
    if (type === undefined) continue;
    for (const rule of type.checks) {
      const { ast, callTypes } = compile(type, rule);
      if (ast === undefined) continue; // S07
      const outcome = evaluateAst(ast, {
        refs: createRefs(ctx.model, ctx.instance, ctx.evaluator, node),
        ...(callTypes === undefined ? {} : { callTypes }),
        limits: ctx.limits,
        clock: ctx.clock,
        fiscal: ctx.fiscal,
        node: nodeContext(node, ctx.tree),
      });
      const at = { node: node.id, type: node.type };
      if (!outcome.ok) {
        const d = limitDiagnostic(outcome.limit, ctx.limits, at);
        out.push({ ...d, detail: { ...d.detail, check: rule.id } });
      } else if (outcome.value?.type === "boolean" && !outcome.value.value) {
        out.push({
          code: VALUE_VALIDATION_CODES.check,
          severity: rule.severity,
          message: rule.message,
          at,
          detail: { reason: "check", check: rule.id },
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// D14

type RefField = Extract<FieldDef, { type: "ref" }>;

const REF_MESSAGES: Readonly<Record<RefViolation, string>> = {
  refMissing: "参照先のノードがありません",
  refType: "参照先の型が target に含まれていません",
};

/** 参照の違反。UUID の形式でない値は D10（refFormat）なので調べない。 */
function refViolations(ctx: Context, def: RefField, value: Value): Map<RefViolation, NodeId[]> {
  const found = new Map<RefViolation, NodeId[]>();
  const refs = new Set(Array.isArray(value) ? value : [value]);
  for (const ref of [...refs].filter((r): r is string => typeof r === "string" && isUuidV4(r)).sort(compareCodePoints)) {
    const to = ctx.instance.node(ref);
    const reason: RefViolation | undefined = to === undefined ? "refMissing" : def.target.includes(to.type) ? undefined : "refType";
    if (reason === undefined) continue;
    const ids = found.get(reason);
    if (ids === undefined) found.set(reason, [ref]);
    else ids.push(ref);
  }
  return found;
}

function refTargetDiagnostics(ctx: Context, target: Target): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const def of target.type.fields) {
    if (def.type !== "ref") continue;
    const effective = effectiveOf(ctx, target.node, def.id);
    if (effective === undefined) continue;
    const violations = refViolations(ctx, def, effective.value);
    if (violations.size === 0) continue;
    if (
      target.node !== undefined &&
      effective.source === "inherited" &&
      violatedUpstream(ctx, target.node, def, (d, e) => d.type === "ref" && refViolations(ctx, d, e.value).size > 0)
    ) {
      continue;
    }
    for (const reason of ["refMissing", "refType"] as const) {
      const refs = violations.get(reason);
      if (refs === undefined) continue;
      out.push({
        code: VALUE_VALIDATION_CODES.refTarget,
        severity: "error",
        message: `${def.id}：${REF_MESSAGES[reason]}`,
        at: atField(target, def.id),
        detail: { reason, refs },
      });
    }
  }
  return out;
}
