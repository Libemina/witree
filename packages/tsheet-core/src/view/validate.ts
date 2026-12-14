// View 定義と marks の意味検証（View 仕様 §9 の手順 2、V01〜V15、O-07）。
//
// 入力はメタスキーマの構造検証（V16、structure.ts）より前のテキストで、ここで V16 も併せて判定する。V16 がある View は
// 意味検証をせず開けないものとし、V16 がある marks は無視する。V 系の error が 1 件でもある View は開けない
// （`ViewStatus.openable` が false）。warning（V05・V09・V11）では閉じない。ワークブック全体の診断である V10・V12 は、
// どの View も閉じない。
//
// 型の範囲：
//  - View の型は `tree.types`（省略時はスキーマの全型。Root は行にならないので含めない）。
//  - 型を限定しない列（`fieldId`）は View の型だけで束縛先を決める。どの型にもなければ V01、フィールド型（type と
//    multiple）が型によって異なれば V02。treePanel の `panel.types.<T>.columns` は型 T だけを文脈とする。
//  - `tree.types`・`filter.types`・`rules.types`・`crosstab.sourceType`・`panel.types` の存在しない型も V01。
//
// 式（filter・rules・計算列）は対象の型ごとに本体仕様 S07 と同じ検査（expr/check.ts）を行う：
//  - 対象の型は、filter が `filter.types`（省略時は View の型）、rules が `rules.types`（省略時は View の型。
//    crosstab では `sourceType` も含む）、計算列が View の型（panel の表ではその型）。
//  - 型を明示した場合（`filter.types`・`rules.types`）は、どの型の誤りも V06。省略した場合は、式が参照するフィールド
//    （`parent.` の参照先を含む）を 1 つでも持たない型は「評価しない型」として飛ばし（その型での他の誤りも問わない）、
//    残りの型の誤りを V06 とする。評価する型が 1 つも残らなければ V06（crosstab の計算列は V14）。
//  - 対象の型が 1 つもない場合（指定した型がすべて存在しないなど。V01 で報告済み）は式を検査しない。
//  - doc 型フィールドの参照は V06 ではなく V08。構文エラーは型ごとではなく 1 件だけ出す。同じ誤りが複数の型で
//    出た場合は 1 件にまとめ、`detail.types` に型を並べる。
//  - 計算列の結果型が評価される型によって異なれば V02（number と decimal も区別する。BLANK だけの型は除く）。
//  - labelExpr はノードを文脈としない式として検査し、ノードのフィールド・`parent.`・ノード関数は V15、
//    それ以外の誤り（構文・未知の root フィールド・型）は V06 とする。
//
// 診断の `at` は `{ part, view }`（型ごとの式の誤りは `type` も）、`detail` は `reason` と View 定義の中の位置
// `path`（JSON Pointer）を持つ。
import type { Diagnostic, ExprContext, FieldId, NodeId, PartPath, TypeName, ViewName } from "../api.ts";
import { checkExpressionIn, type ExprProblem } from "../expr/check.ts";
import type { ExprType } from "../expr/functions.ts";
import { parseExpression } from "../expr/parser.ts";
import type { FieldDef, FieldType, SchemaModel, TypeDef } from "../schema/model.ts";
import { isValidDate } from "../datetime.ts";
import { validateMarksJson, validateViewJson } from "../structure.ts";
import { VIEW_DIAGNOSTIC_CODES as CODES, type MarksDef, type ViewColumn, type ViewDef, type ViewFormat } from "./model.ts";

/** View 定義または marks のパートとテキスト。 */
export interface ViewSource {
  part: PartPath;
  text: string;
}

export interface ValidateViewsInput {
  /** workbook.json の `views` の順。 */
  views: readonly ViewSource[];
  /** workbook.json の `marks` の順。 */
  marks?: readonly ViewSource[];
  /** レコード ID → 型名。V11 の検査に使う。省略時は V11 を検査しない。 */
  records?: ReadonlyMap<NodeId, TypeName>;
}

export interface ViewStatus {
  part: PartPath;
  /** JSON として読めた場合の `name`。 */
  name?: ViewName;
  /** 構造検証（V16）を通った定義。 */
  def?: ViewDef;
  /** V 系の error がない（開ける）。 */
  openable: boolean;
}

export interface ValidateViewsResult {
  /** View の入力順に各 View の診断 → marks の入力順に各 marks の診断 → V12。 */
  diagnostics: Diagnostic[];
  views: ViewStatus[];
}

const WARNINGS: ReadonlySet<string> = new Set([CODES.formatMismatch, CODES.pinnedOrder, CODES.marksStale]);

const BOM = "﻿";

function stripBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text;
}

/** JSON として読めて、文字列の `key` を持てばその値。 */
function peekString(text: string, key: string): string | undefined {
  try {
    const v = JSON.parse(stripBom(text)) as unknown;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      const s = (v as Record<string, unknown>)[key];
      if (typeof s === "string") return s;
    }
  } catch {
    // V16 として報告済み
  }
  return undefined;
}

/** 特殊列（§6.1）と、その値の種類（format の判定用）。 */
const SPECIAL_COLUMNS: ReadonlyMap<string, ValueKind> = new Map<string, ValueKind>([
  ["$title", "string"],
  ["$type", "string"],
  ["$outline", "string"],
  ["$id", "string"],
  ["$createdBy", "string"],
  ["$updatedBy", "string"],
  ["$created", "datetime"],
  ["$updated", "datetime"],
]);

/** sort の field に指定できるシステム項目の特殊列（§7.1）。 */
const SYSTEM_COLUMNS: ReadonlySet<string> = new Set(["$created", "$updated", "$createdBy", "$updatedBy"]);

const EXPR_PREFIX = "$expr:";

/** 列の値の種類。フィールド型、または計算列の結果型。 */
type ValueKind = FieldType | ExprType;

const NUMERIC_FORMAT = ["decimals", "thousands", "unit", "percent"] as const;

/** 値の種類ごとに意味を持つ format のキー（§6.3）。 */
function formatKeysFor(kind: ValueKind, computed: boolean): ReadonlySet<string> {
  switch (kind) {
    case "number":
    case "decimal":
      // 計算列にはスキーマの unit がないので unit は意味を持たない（§6.3）。
      return new Set(computed ? NUMERIC_FORMAT.filter((k) => k !== "unit") : NUMERIC_FORMAT);
    case "date":
      return new Set(["date"]);
    case "datetime":
      return new Set(["datetime"]);
    case "boolean":
      return new Set(["boolean"]);
    case "enum":
      return new Set(["enum"]);
    case "ref":
      return new Set(["ref"]);
    case "doc":
      return new Set(["doc"]);
    default:
      return new Set();
  }
}

function multipleOf(f: FieldDef): boolean {
  return f.type === "enum" || f.type === "ref" ? f.multiple : false;
}

function sameShape(a: FieldDef, b: FieldDef): boolean {
  return a.type === b.type && multipleOf(a) === multipleOf(b);
}

/** 参照するフィールドを持たないことだけが理由の誤り（§6.4「評価されない行」、§8.1）。 */
function isMissingReference(p: ExprProblem): boolean {
  if (p.reason === "unknownField") return p.detail["scope"] !== "root";
  return p.reason === "parentFieldMissing" || p.reason === "noParent";
}

const YEAR_MONTH = /^([0-9]{4})-(0[1-9]|1[0-2])$/;

class ViewChecker {
  readonly out: Diagnostic[] = [];
  private errors = 0;
  private readonly schema: SchemaModel;
  private readonly def: ViewDef;
  private readonly part: PartPath;
  /** View の型（tree.types のうち存在するもの、または全型）。 */
  private readonly viewTypes: readonly TypeDef[];
  private readonly viewTypeNames: ReadonlySet<TypeName>;
  /** View 内の計算列の `$expr:<id>`（columns と panel の表の両方）。 */
  private readonly computedIds = new Set<string>();

  constructor(schema: SchemaModel, def: ViewDef, part: PartPath) {
    this.schema = schema;
    this.def = def;
    this.part = part;
    const listed = def.tree?.types;
    this.viewTypes = listed === undefined ? schema.types : this.resolveTypes(listed, "/tree/types");
    this.viewTypeNames = new Set(this.viewTypes.map((t) => t.name));
    const collect = (cols: readonly ViewColumn[] | undefined): void => {
      for (const c of cols ?? []) if (c.field.startsWith(EXPR_PREFIX)) this.computedIds.add(c.field);
    };
    collect(def.columns);
    for (const p of Object.values(def.panel?.types ?? {})) collect(p.columns);
  }

  get openable(): boolean {
    return this.errors === 0;
  }

  private report(code: string, message: string, path: string, reason: string, detail: Record<string, unknown> = {}, type?: TypeName): void {
    const severity = WARNINGS.has(code) ? "warning" : "error";
    if (severity === "error") this.errors++;
    const at: NonNullable<Diagnostic["at"]> = { part: this.part, view: this.def.name };
    if (type !== undefined) at.type = type;
    this.out.push({ code, severity, message, at, detail: { reason, path, ...detail } });
  }

  /** 型名の配列を解決する。存在しない型は V01。 */
  private resolveTypes(names: readonly string[], path: string): TypeDef[] {
    const out: TypeDef[] = [];
    for (const [i, name] of names.entries()) {
      const t = this.schema.typeIndex.get(name);
      if (t === undefined) this.report(CODES.unknownReference, `型 "${name}" はスキーマにありません`, `${path}/${String(i)}`, "unknownType", { typeName: name });
      else out.push(t);
    }
    return out;
  }

  run(): void {
    const def = this.def;
    if (def.mode === "treeGrid") this.titleColumn();
    this.columns(def.columns, "/columns", this.viewTypes, undefined);
    if (def.panel?.types !== undefined) {
      for (const [name, p] of Object.entries(def.panel.types)) {
        const path = `/panel/types/${name}`;
        const t = this.schema.typeIndex.get(name);
        if (t === undefined) {
          this.report(CODES.unknownReference, `型 "${name}" はスキーマにありません`, path, "unknownType", { typeName: name });
          continue;
        }
        if (p.columns !== undefined) this.columns(p.columns, `${path}/columns`, [t], t);
      }
    }
    this.sort();
    this.filter();
    const sourceType = def.crosstab === undefined ? undefined : this.schema.typeIndex.get(def.crosstab.sourceType);
    this.rules(sourceType);
    this.crosstab();
  }

  // ---- 列（§6） ----

  private titleColumn(): void {
    const i = this.def.columns.findIndex((c) => c.field === "$title");
    if (i < 0) this.report(CODES.titleColumn, "treeGrid には $title 列が必要です", "/columns", "missing");
    else if (i !== 0) this.report(CODES.titleColumn, "$title 列は最初の列に置きます", `/columns/${String(i)}/field`, "notFirst", { index: i });
  }

  /** 列の配列を検査する。`panelType` は treePanel の右パネルの表の型。 */
  private columns(cols: readonly ViewColumn[], basePath: string, types: readonly TypeDef[], panelType: TypeDef | undefined): void {
    const seen = new Map<string, number>();
    let unpinnedSeen = false;
    for (const [i, col] of cols.entries()) {
      const path = `${basePath}/${String(i)}`;
      const first = seen.get(col.field);
      if (first !== undefined) {
        this.report(CODES.duplicateColumn, `列 "${col.field}" が重複しています`, `${path}/field`, "duplicateField", { field: col.field, first });
      } else {
        seen.set(col.field, i);
      }
      if (col.pinned === true) {
        if (unpinnedSeen) this.report(CODES.pinnedOrder, `固定列 "${col.field}" が非固定列より後ろにあります（前に並べ替えて表示します）`, `${path}/pinned`, "pinnedAfterUnpinned", { field: col.field });
      } else {
        unpinnedSeen = true;
      }
      if (col.labelExpr !== undefined) this.labelExpr(col.labelExpr, `${path}/labelExpr`);
      const kind = this.column(col, path, types, panelType);
      if (kind !== undefined && col.format !== undefined) this.format(col.format, kind, col.field.startsWith(EXPR_PREFIX), `${path}/format`);
    }
  }

  /** 列の束縛を検査し、値の種類を返す（誤りがあれば undefined）。 */
  private column(col: ViewColumn, path: string, types: readonly TypeDef[], panelType: TypeDef | undefined): ValueKind | undefined {
    const field = col.field;
    const fieldPath = `${path}/field`;
    const special = SPECIAL_COLUMNS.get(field);
    if (special !== undefined) return special;

    const crosstabMain = this.def.mode === "crosstab" && panelType === undefined;

    if (field.startsWith(EXPR_PREFIX)) {
      const allSkipped = crosstabMain
        ? (): void => {
            this.report(CODES.crosstabColumn, `計算列 "${field}" の式が参照するフィールドを、tree.types のどの型も持っていません`, `${path}/expr`, "exprOutsideTreeTypes", { field });
          }
        : undefined;
      const results = this.expr(col.expr ?? "", "column", types, false, `${path}/expr`, allSkipped);
      if (results === undefined) return undefined;
      const typed = results.filter((r) => r.resultType !== "blank");
      const kinds = [...new Set(typed.map((r) => r.resultType))];
      if (kinds.length > 1) {
        this.report(CODES.inconsistentBinding, `計算列 "${field}" の結果型が型によって異なります（${kinds.join("・")}）`, `${path}/expr`, "resultTypeMismatch", {
          field,
          candidates: typed.map((r) => ({ type: r.type, resultType: r.resultType })),
        });
        return undefined;
      }
      return kinds[0] ?? "blank";
    }

    const dot = field.indexOf(".");
    if (dot >= 0) {
      const typeName = field.slice(0, dot);
      const id = field.slice(dot + 1);
      const t = this.schema.typeIndex.get(typeName);
      if (t === undefined) {
        this.report(CODES.unknownReference, `型 "${typeName}" はスキーマにありません（列 "${field}"）`, fieldPath, "unknownType", { field, typeName });
        return undefined;
      }
      const def = t.fieldIndex.get(id);
      if (def === undefined) {
        this.report(CODES.unknownReference, `型 "${typeName}" にフィールド "${id}" がありません`, fieldPath, "unknownField", { field, typeName, fieldId: id });
        return undefined;
      }
      if (crosstabMain && !this.viewTypeNames.has(typeName)) {
        this.report(CODES.crosstabColumn, `crosstab の列には tree.types の型のフィールドだけを置けます（列 "${field}"）`, fieldPath, "outsideTreeTypes", { field, typeName });
        return undefined;
      }
      if (panelType !== undefined && typeName !== panelType.name) {
        this.report(CODES.unknownReference, `型 "${panelType.name}" の表に型 "${typeName}" のフィールドは置けません（列 "${field}"）`, fieldPath, "outsidePanelType", { field, typeName, panelType: panelType.name });
        return undefined;
      }
      return def.type;
    }

    const bindings = types.flatMap((t) => {
      const def = t.fieldIndex.get(field);
      return def === undefined ? [] : [{ type: t.name, def }];
    });
    const firstBinding = bindings[0];
    if (firstBinding === undefined) {
      if (crosstabMain && this.schema.types.some((t) => t.fieldIndex.has(field))) {
        this.report(CODES.crosstabColumn, `crosstab の列には tree.types の型のフィールドだけを置けます（列 "${field}"）`, fieldPath, "outsideTreeTypes", { field });
      } else {
        this.report(CODES.unknownReference, `フィールド "${field}" を持つ型が View にありません`, fieldPath, "unknownField", { field, types: types.map((t) => t.name) });
      }
      return undefined;
    }
    if (bindings.some((b) => !sameShape(b.def, firstBinding.def))) {
      this.report(CODES.inconsistentBinding, `列 "${field}" のフィールド型が型によって異なります`, fieldPath, "fieldTypeMismatch", {
        field,
        candidates: bindings.map((b) => ({ type: b.type, fieldType: b.def.type, multiple: multipleOf(b.def) })),
      });
      return undefined;
    }
    return firstBinding.def.type;
  }

  private format(format: ViewFormat, kind: ValueKind, computed: boolean, path: string): void {
    const allowed = formatKeysFor(kind, computed);
    for (const key of Object.keys(format)) {
      if (allowed.has(key)) continue;
      this.report(CODES.formatMismatch, `format の "${key}" は ${computed ? "結果型" : "フィールド型"} ${kind} の列では意味を持ちません（無視します）`, `${path}/${key}`, "formatKey", { key, valueType: kind, computed });
    }
  }

  // ---- 式 ----

  /**
   * 式を対象の型ごとに検査する。誤りを報告したら undefined、そうでなければ評価される型と結果型。
   * `onAllSkipped` は評価される型が 1 つも残らないときの報告（省略時は V06）。
   */
  private expr(
    text: string,
    purpose: ExprContext["purpose"],
    types: readonly TypeDef[],
    explicit: boolean,
    path: string,
    onAllSkipped?: () => void,
  ): { type: TypeName; resultType: ExprType }[] | undefined {
    if (types.length === 0) return undefined;
    const parsed = parseExpression(text);
    if (!parsed.ok) {
      this.report(CODES.expression, `構文エラー：${parsed.error.message}`, path, "syntax", { syntax: parsed.error.reason, position: parsed.error.position, end: parsed.error.position });
      return undefined;
    }
    const evaluated: { type: TypeName; resultType: ExprType }[] = [];
    const reported = new Map<string, { code: string; problem: ExprProblem; types: TypeName[] }>();
    let firstSkipped: { type: TypeName; problems: readonly ExprProblem[] } | undefined;
    for (const t of types) {
      const r = checkExpressionIn(this.schema, text, { type: t.name, view: this.def.name, purpose }, t);
      if (r.info !== undefined) {
        evaluated.push({ type: t.name, resultType: r.info.resultType as ExprType });
        continue;
      }
      if (!explicit && r.problems.some(isMissingReference)) {
        firstSkipped ??= { type: t.name, problems: r.problems };
        continue;
      }
      for (const p of r.problems) {
        const code = p.reason === "docReference" ? CODES.docReference : CODES.expression;
        const key = `${code}\u0000${p.reason}\u0000${String(p.span.start)}\u0000${String(p.span.end)}\u0000${p.message}`;
        const hit = reported.get(key);
        if (hit !== undefined) hit.types.push(t.name);
        else reported.set(key, { code, problem: p, types: [t.name] });
      }
    }
    for (const { code, problem: p, types: ts } of reported.values()) {
      this.report(code, `${p.message}（型 ${ts.map((x) => `"${x}"`).join("・")}）`, path, p.reason, { purpose, position: p.span.start, end: p.span.end, ...p.detail, contextTypes: ts }, ts[0]);
    }
    if (reported.size > 0) return undefined;
    if (evaluated.length === 0) {
      if (onAllSkipped !== undefined) onAllSkipped();
      else {
        this.report(CODES.expression, "式が参照するフィールドをすべて持つ型が、対象の型にありません", path, "noEvaluableType", {
          purpose,
          contextTypes: types.map((t) => t.name),
          ...(firstSkipped === undefined ? {} : { example: { type: firstSkipped.type, problems: firstSkipped.problems.map((p) => p.message) } }),
        });
      }
      return undefined;
    }
    return evaluated;
  }

  private labelExpr(text: string, path: string): void {
    const r = checkExpressionIn(this.schema, text, { type: "none", view: this.def.name, purpose: "labelExpr" }, undefined);
    for (const p of r.problems) {
      const node = p.reason === "noNodeContext" || p.reason === "nodeFunctionNotAllowed";
      this.report(node ? CODES.labelExprNode : CODES.expression, p.message, path, p.reason, { purpose: "labelExpr", position: p.span.start, end: p.span.end, ...p.detail });
    }
  }

  // ---- ソート・フィルタ（§7） ----

  private sort(): void {
    for (const [i, s] of (this.def.sort ?? []).entries()) {
      const path = `/sort/${String(i)}/field`;
      const field = s.field;
      if (SYSTEM_COLUMNS.has(field)) continue;
      if (field.startsWith(EXPR_PREFIX)) {
        if (!this.computedIds.has(field)) this.report(CODES.unknownReference, `計算列 "${field}" が columns にありません`, path, "unknownComputedColumn", { field });
        continue;
      }
      const defs = this.lookup(field, this.viewTypes, path);
      if (defs === undefined) continue;
      if (defs.some((d) => d.type === "doc")) this.report(CODES.docReference, `doc 型のフィールド "${field}" ではソートできません`, path, "docReference", { field });
    }
  }

  /**
   * `fieldId` または `Type.fieldId` を引く。`Type.fieldId` はスキーマの型、`fieldId` は `types` から引く。
   * 見つからなければ V01 を報告して undefined。
   */
  private lookup(field: string, types: readonly TypeDef[], path: string): FieldDef[] | undefined {
    const dot = field.indexOf(".");
    if (dot >= 0) {
      const typeName = field.slice(0, dot);
      const id = field.slice(dot + 1);
      const t = this.schema.typeIndex.get(typeName);
      if (t === undefined) {
        this.report(CODES.unknownReference, `型 "${typeName}" はスキーマにありません（"${field}"）`, path, "unknownType", { field, typeName });
        return undefined;
      }
      const def = t.fieldIndex.get(id);
      if (def === undefined) {
        this.report(CODES.unknownReference, `型 "${typeName}" にフィールド "${id}" がありません`, path, "unknownField", { field, typeName, fieldId: id });
        return undefined;
      }
      return [def];
    }
    const defs = types.flatMap((t) => {
      const def = t.fieldIndex.get(field);
      return def === undefined ? [] : [def];
    });
    if (defs.length === 0) {
      this.report(CODES.unknownReference, `フィールド "${field}" を持つ型が対象の型にありません`, path, "unknownField", { field, types: types.map((t) => t.name) });
      return undefined;
    }
    return defs;
  }

  private filter(): void {
    const f = this.def.filter;
    if (f === undefined) return;
    const explicit = f.types !== undefined;
    const types = f.types === undefined ? this.viewTypes : this.resolveTypes(f.types, "/filter/types");
    if (f.expr !== undefined) this.expr(f.expr, "filter", types, explicit, "/filter/expr");
  }

  // ---- 条件付き書式（§8.1） ----

  private rules(sourceType: TypeDef | undefined): void {
    const ids = new Map<string, number>();
    const defaults = sourceType !== undefined && !this.viewTypeNames.has(sourceType.name) ? [...this.viewTypes, sourceType] : this.viewTypes;
    for (const [i, rule] of (this.def.rules ?? []).entries()) {
      const path = `/rules/${String(i)}`;
      const first = ids.get(rule.id);
      if (first !== undefined) this.report(CODES.duplicateRuleId, `rules の id "${rule.id}" が重複しています`, `${path}/id`, "duplicateRuleId", { id: rule.id, first });
      else ids.set(rule.id, i);
      const explicit = rule.types !== undefined;
      const types = rule.types === undefined ? defaults : this.resolveTypes(rule.types, `${path}/types`);
      this.expr(rule.when, "rule", types, explicit, `${path}/when`);
      for (const [j, field] of (rule.fields ?? []).entries()) {
        const fpath = `${path}/fields/${String(j)}`;
        if (field.startsWith(EXPR_PREFIX)) {
          if (!this.computedIds.has(field)) this.report(CODES.unknownReference, `計算列 "${field}" が columns にありません`, fpath, "unknownComputedColumn", { field });
          continue;
        }
        this.lookup(field, types, fpath);
      }
    }
  }

  // ---- crosstab（§5A） ----

  private crosstab(): void {
    const c = this.def.crosstab;
    if (c === undefined) return;
    const source = this.schema.typeIndex.get(c.sourceType);
    if (source === undefined) {
      this.report(CODES.unknownReference, `型 "${c.sourceType}" はスキーマにありません`, "/crosstab/sourceType", "unknownType", { typeName: c.sourceType });
      return;
    }
    if (!this.viewTypes.some((t) => t.childIndex.has(source.name))) {
      this.report(CODES.crosstab, `tree.types のどの型も "${source.name}" を子に持ちません`, "/crosstab/sourceType", "noParentRowType", {
        sourceType: source.name,
        types: this.viewTypes.map((t) => t.name),
      });
    }

    const key = source.fieldIndex.get(c.key);
    if (key === undefined) {
      this.report(CODES.crosstab, `型 "${source.name}" にフィールド "${c.key}" がありません`, "/crosstab/key", "keyMissing", { field: c.key });
    } else if (!(key.type === "string" || key.type === "date" || (key.type === "enum" && !key.multiple))) {
      this.report(CODES.crosstab, `key は string・enum（単一）・date のフィールドでなければなりません（"${c.key}" は ${key.type}${multipleOf(key) ? "（multiple）" : ""}）`, "/crosstab/key", "keyType", {
        field: c.key,
        fieldType: key.type,
        multiple: multipleOf(key),
      });
    } else if (c.keys !== undefined && c.keys !== "fromData") {
      this.keys(c.keys, key);
    }

    const value = source.fieldIndex.get(c.value);
    if (value === undefined) {
      this.report(CODES.crosstab, `型 "${source.name}" にフィールド "${c.value}" がありません`, "/crosstab/value", "valueMissing", { field: c.value });
    } else if (value.type !== "number" && value.type !== "decimal") {
      // fn（sum / count / min / max / avg）はいずれも number・decimal の value に適用できるので、
      // 「fn と value の型が合わない」は value の型の要件に帰着する。
      this.report(CODES.crosstab, `value は number・decimal のフィールドでなければなりません（"${c.value}" は ${value.type}）`, "/crosstab/value", "valueType", {
        field: c.value,
        fieldType: value.type,
        fn: c.fn,
      });
    } else if (c.format !== undefined) {
      this.format(c.format, value.type, false, "/crosstab/format");
    }
  }

  private keys(keys: string[] | { from: string; to: string; step: "day" | "month" | "quarter" | "year" }, key: FieldDef): void {
    if (Array.isArray(keys)) {
      for (const [i, k] of keys.entries()) {
        const path = `/crosstab/keys/${String(i)}`;
        if (key.type === "enum") {
          if (key.values !== undefined && !key.values.some((v) => v.value === k)) {
            this.report(CODES.crosstab, `"${k}" は key "${key.id}" の列挙値にありません`, path, "keyValue", { value: k, field: key.id });
          }
        } else if (key.type === "date" && !isValidDate(k)) {
          this.report(CODES.crosstab, `"${k}" は日付（YYYY-MM-DD）ではありません`, path, "keyValue", { value: k, field: key.id });
        }
      }
      return;
    }
    if (key.type !== "date" && key.type !== "string") {
      this.report(CODES.crosstab, `範囲指定の keys は key が date または YYYY-MM 形式の string のときだけ使えます（"${key.id}" は ${key.type}）`, "/crosstab/keys", "rangeKeyType", { field: key.id, fieldType: key.type });
      return;
    }
    if (keys.step === "day") {
      if (key.type !== "date") {
        this.report(CODES.crosstab, `step "day" は key が date のときだけ使えます（"${key.id}" は ${key.type}）`, "/crosstab/keys/step", "stepKeyType", { field: key.id, fieldType: key.type, step: keys.step });
        return;
      }
    }
    const valid = keys.step === "day" ? isValidDate : (s: string): boolean => YEAR_MONTH.test(s);
    const shape = keys.step === "day" ? "YYYY-MM-DD" : "YYYY-MM";
    let ok = true;
    for (const end of ["from", "to"] as const) {
      if (!valid(keys[end])) {
        ok = false;
        this.report(CODES.crosstab, `keys.${end} "${keys[end]}" は step "${keys.step}" の形式（${shape}）ではありません`, `/crosstab/keys/${end}`, "rangeFormat", { value: keys[end], step: keys.step });
      }
    }
    // 同じ形式の日付・年月は文字列の順序が時間の順序と一致する。
    if (ok && keys.from > keys.to) {
      this.report(CODES.crosstab, `keys.from "${keys.from}" が keys.to "${keys.to}" より後です`, "/crosstab/keys", "rangeOrder", { from: keys.from, to: keys.to });
    }
  }
}

/**
 * View 定義と marks を検証する（View 仕様 §9 の手順 1・2）。構造検証（V16）と意味検証（V01〜V15）を行い、
 * 診断と各 View を開けるかどうかを返す。`schema` は構造検証を通ったスキーマ（S 系の error があってもよい）。
 */
export function validateViews(schema: SchemaModel, input: ValidateViewsInput): ValidateViewsResult {
  const diagnostics: Diagnostic[] = [];
  const views: ViewStatus[] = [];
  const names = new Set<string>();

  for (const { part, text } of input.views) {
    const name = peekString(text, "name");
    if (name !== undefined) names.add(name);
    const structural = validateViewJson(text, part);
    if (structural.length > 0) {
      diagnostics.push(...structural);
      views.push(name === undefined ? { part, openable: false } : { part, name, openable: false });
      continue;
    }
    const def = JSON.parse(stripBom(text)) as ViewDef;
    const checker = new ViewChecker(schema, def, part);
    checker.run();
    diagnostics.push(...checker.out);
    views.push({ part, name: def.name, def, openable: checker.openable });
  }

  for (const { part, text } of input.marks ?? []) {
    const structural = validateMarksJson(text, part);
    if (structural.length > 0) {
      diagnostics.push(...structural);
      continue;
    }
    const marks = JSON.parse(stripBom(text)) as MarksDef;
    if (!names.has(marks.view)) {
      diagnostics.push({
        code: CODES.marksWithoutView,
        severity: "error",
        message: `marks の view "${marks.view}" に対応する View がありません`,
        at: { part },
        detail: { reason: "unknownView", path: "/view", view: marks.view },
      });
      continue;
    }
    if (input.records !== undefined) diagnostics.push(...staleMarks(schema, marks, part, input.records));
  }

  if (input.views.length > 0 && !names.has("default")) {
    diagnostics.push({
      code: CODES.noDefaultView,
      severity: "error",
      message: 'workbook.json の views に name が "default" の View がありません',
      at: { part: "workbook.json" },
      detail: { reason: "noDefaultView", path: "/views", views: [...names] },
    });
  }

  return { diagnostics, views };
}

/**
 * marks の項目が存在しないレコード・フィールドを参照しているか（V11。§8.2）。`field` を省くとレコード単位の判定。
 * serialize（保存時の削除）と共有する。
 */
export function isStaleMark(schema: SchemaModel, records: ReadonlyMap<NodeId, TypeName>, id: NodeId, field?: FieldId): boolean {
  const type = records.get(id);
  if (type === undefined) return true;
  if (field === undefined) return false;
  return schema.typeIndex.get(type)?.fieldIndex.has(field) !== true;
}

/** V11：存在しないレコードと、レコードの型にないフィールドの cells（§8.2。保存時に削除する）。 */
function staleMarks(schema: SchemaModel, marks: MarksDef, part: PartPath, records: ReadonlyMap<NodeId, TypeName>): Diagnostic[] {
  const out: Diagnostic[] = [];
  const at = { part, view: marks.view };
  for (const [id, mark] of Object.entries(marks.records)) {
    const type = records.get(id);
    if (type === undefined) {
      out.push({ code: CODES.marksStale, severity: "warning", message: `marks のレコード "${id}" は存在しません（保存時に削除します）`, at: { ...at, node: id }, detail: { reason: "unknownRecord", path: `/records/${id}` } });
      continue;
    }
    for (const field of Object.keys(mark.cells ?? {})) {
      if (!isStaleMark(schema, records, id, field)) continue;
      out.push({
        code: CODES.marksStale,
        severity: "warning",
        message: `marks のレコード "${id}"（型 "${type}"）にフィールド "${field}" はありません（保存時に削除します）`,
        at: { ...at, node: id, type, field },
        detail: { reason: "unknownField", path: `/records/${id}/cells/${field}` },
      });
    }
  }
  return out;
}
