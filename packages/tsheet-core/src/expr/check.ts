// 式の参照解決と型検査（本体仕様 §10.1・§10.4・S07、エンジン API 仕様 §9 の parseExpr、X-02）。
//
// 文脈（ExprContext）と参照の範囲：
//  - ノードを文脈とする式（purpose が labelExpr 以外で、type が "none" 以外）：
//    `x` は文脈の型、`parent.x` は親になりうるすべてのコンテナ（Root を含む）、`root.x` は root.fields から引く。
//    親になりうるコンテナが複数あれば、すべてに同じ ID・同じ型（type と multiple）のフィールドが必要。
//    文脈が Root のときは `parent.x` もノード関数（ID() など）も使えない。
//  - ノードを文脈としない式（labelExpr、type "none"）：`root.x` と、ノードを文脈としない関数だけを使える（View 仕様 V15）。
//  - rollupWhere は呼び出し側が type に sourceType を渡す。filter・rule・column は View の型ごとに呼ぶ。
//    計算列の型をまたぐ判定（V02・評価されない行）、doc 参照の V08 は View の検証（O-07 / O-11）が行う。
//
// 型の規則（§10.1「型」）：
//  - enum・ref は単一なら string（enum は value、ref は id）。multiple は list で、ISBLANK・COALESCE の引数にだけ置ける。
//    doc は参照できない。
//  - BLANK はどの型とも組み合わせられる。number と decimal が混ざれば number。
//  - `+`：数値どうし、date + 数値、数値 + date。`-`：数値どうし、date − 数値。`*`・`/`・単項 `-`：数値だけ。
//  - `&`：list 以外の型を文字列として連結する。
//  - `=`・`<>`：同じ型どうし（数値は number と decimal を混ぜてよい）。`<` などはそれに加えて boolean を除く。
//    date と datetime の混在は S07。
//  - 論理の文脈（IF の条件、AND・OR・NOT の引数）は boolean だけ。check・rollupWhere・filter・rule の式は
//    結果が boolean（または BLANK）でなければならない。formula の結果型とフィールドの型の適合は実行時（D10）に任せる。
//
// 正規表現（X-06）：REGEXMATCH のパターンと flags が文字列リテラルなら、正規表現の制約（§10.2）を検査して
// reason "regex" とする（`detail.regex` に regex.ts の理由）。リテラルでなければ評価時に検査する。
//
// 連鎖抑止：誤りを出した部分式は型 "error" になり、それを含む演算・関数ではそれ以上の誤りを出さない。
import type { Diagnostic, ExprContext, ExprInfo, FieldId, Result } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import { checkRegex, checkRegexFlags } from "../regex.ts";
import type { FieldDef, SchemaModel, TypeDef } from "../schema/model.ts";
import type { BinaryNode, CallNode, ExprNode, ParseErrorReason, RefNode, Span } from "./ast.ts";
import { acceptsParam, FUNCTIONS, paramAt, type ExprType, type ParamKind } from "./functions.ts";
import { parseExpression } from "./parser.ts";

/** S07 の `detail.reason`。 */
export type ExprCheckReason =
  | "syntax"
  | "unknownField"
  | "docReference"
  | "noNodeContext"
  | "noParent"
  | "parentFieldMissing"
  | "parentTypeMismatch"
  | "unknownFunction"
  | "nodeFunctionNotAllowed"
  | "arity"
  | "argumentType"
  | "inconsistentTypes"
  | "operandType"
  | "mixedDateDatetime"
  | "listNotAllowed"
  | "resultNotBoolean"
  | "regex";

/** 式の誤り。位置は原文上の UTF-16 コード単位（`end` は排他的）。 */
export interface ExprProblem {
  readonly reason: ExprCheckReason;
  readonly message: string;
  readonly span: Span;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface ExprCheckResult {
  /** 誤りがなければ ExprInfo。 */
  readonly info?: ExprInfo;
  readonly problems: readonly ExprProblem[];
  /** 解決できた参照（誤りがあっても返す。構文エラーでは空）。依存グラフ（S08、schema/deps.ts）が使う。 */
  readonly references: ExprInfo["references"];
  /** 構文木。誤りがなければある（評価器 eval/expr-eval.ts が使う）。 */
  readonly ast?: ExprNode;
  /**
   * 関数呼び出しごとの静的な結果型。誤りがなければある。IF・COALESCE で number と decimal が混ざる場合に
   * 評価器が結果を number にそろえるために使う。
   */
  readonly callTypes?: ReadonlyMap<CallNode, ExprType>;
}

/** S07 の診断コード。 */
export const EXPR_DIAGNOSTIC_CODE = "S07";

/** 結果が boolean でなければならない目的。 */
const BOOLEAN_PURPOSES: ReadonlySet<ExprContext["purpose"]> = new Set(["check", "rollupWhere", "filter", "rule"]);

type T = ExprType | "error";

const LABEL: Readonly<Record<ExprType, string>> = {
  number: "number",
  decimal: "decimal",
  string: "string",
  boolean: "boolean",
  date: "date",
  datetime: "datetime",
  list: "複数値（multiple の enum / ref）",
  blank: "BLANK",
};

const PARAM_LABEL: Readonly<Record<ParamKind, string>> = {
  boolean: "boolean",
  numeric: "number または decimal",
  string: "string",
  date: "date",
  formatTarget: "date・datetime・string",
  ordered: "number・decimal・date・datetime",
  any: "複数値以外",
  anyOrList: "任意",
};

function isNumeric(t: T): boolean {
  return t === "number" || t === "decimal";
}

/** §10.1 の規則で 2 つの型をまとめる。まとめられなければ undefined。 */
function unify(a: T, b: T): T | undefined {
  if (a === "error" || b === "error") return "error";
  if (a === "blank") return b;
  if (b === "blank") return a;
  if (a === b) return a;
  if (isNumeric(a) && isNumeric(b)) return "number";
  return undefined;
}

/** フィールド型を式の型に写す。doc は undefined。 */
function exprTypeOf(field: FieldDef): ExprType | undefined {
  switch (field.type) {
    case "enum":
    case "ref":
      return field.multiple ? "list" : "string";
    case "doc":
      return undefined;
    default:
      return field.type;
  }
}

function sameFieldShape(a: FieldDef, b: FieldDef): boolean {
  if (a.type !== b.type) return false;
  const ma = a.type === "enum" || a.type === "ref" ? a.multiple : false;
  const mb = b.type === "enum" || b.type === "ref" ? b.multiple : false;
  return ma === mb;
}

class Checker {
  readonly problems: ExprProblem[] = [];
  private readonly self = new Set<FieldId>();
  private readonly parent = new Set<FieldId>();
  private readonly root = new Set<FieldId>();
  private readonly functions = new Set<string>();
  /** 誤りの無い関数呼び出しの結果型。 */
  readonly callTypes = new Map<CallNode, ExprType>();

  private readonly schema: SchemaModel;
  /** ノードを文脈とする場合のコンテナ。undefined はノードなし（labelExpr・"none"）。 */
  private readonly container: TypeDef | undefined;

  constructor(schema: SchemaModel, container: TypeDef | undefined) {
    this.schema = schema;
    this.container = container;
  }

  private report(reason: ExprCheckReason, message: string, span: Span, detail: Record<string, unknown> = {}): "error" {
    this.problems.push({ reason, message, span, detail });
    return "error";
  }

  references(): ExprInfo["references"] {
    const sorted = (s: ReadonlySet<string>): string[] => [...s].sort(compareCodePoints);
    return { self: sorted(this.self), parent: sorted(this.parent), root: sorted(this.root) };
  }

  info(resultType: ExprType): ExprInfo {
    return { resultType, references: this.references(), functions: [...this.functions].sort(compareCodePoints) };
  }

  check(node: ExprNode): T {
    switch (node.kind) {
      case "number":
        return "number";
      case "string":
        return "string";
      case "boolean":
        return "boolean";
      case "blank":
        return "blank";
      case "paren":
        return this.check(node.inner);
      case "ref":
        return this.ref(node);
      case "neg": {
        const t = this.check(node.operand);
        if (t === "error" || t === "blank" || isNumeric(t)) return t;
        return this.operand(node.span, "-", t);
      }
      case "binary":
        return this.binary(node);
      case "call": {
        const t = this.call(node);
        if (t !== "error") this.callTypes.set(node, t);
        return t;
      }
    }
  }

  private fieldType(field: FieldDef, span: Span, name: string): T {
    const t = exprTypeOf(field);
    if (t === undefined) return this.report("docReference", `doc 型のフィールド "${name}" は式から参照できません`, span, { field: field.id });
    return t;
  }

  private ref(node: RefNode): T {
    const { field, span } = node;
    if (node.scope === "root") {
      const def = this.schema.root.fieldIndex.get(field);
      if (def === undefined) return this.report("unknownField", `root.fields にフィールド "${field}" がありません`, span, { scope: "root", field });
      this.root.add(field);
      return this.fieldType(def, span, `root.${field}`);
    }

    const container = this.container;
    if (container === undefined) {
      const written = node.scope === "parent" ? `parent.${field}` : field;
      return this.report("noNodeContext", `この式はノードを文脈としないので "${written}" は参照できません（root.フィールド だけを使えます）`, span, { scope: node.scope, field });
    }

    if (node.scope === "self") {
      const def = container.fieldIndex.get(field);
      if (def === undefined) {
        const where = container.isRoot ? "root.fields" : `型 "${container.name}"`;
        return this.report("unknownField", `${where}にフィールド "${field}" がありません`, span, { scope: "self", type: container.name, field });
      }
      this.self.add(field);
      return this.fieldType(def, span, field);
    }

    // parent
    const parents = container.isRoot ? [] : this.schema.parentTypes(container.name);
    if (parents.length === 0) {
      const why = container.isRoot ? "ルートノードには親がありません" : `型 "${container.name}" を子に持つ型がありません`;
      return this.report("noParent", `${why}（parent.${field}）`, span, { scope: "parent", type: container.name, field });
    }
    const defs: { parentType: string; def: FieldDef }[] = [];
    const missing: string[] = [];
    for (const name of parents) {
      const def = this.schema.typeOrRoot(name)?.fieldIndex.get(field);
      if (def === undefined) missing.push(name);
      else defs.push({ parentType: name, def });
    }
    if (missing.length > 0) {
      return this.report("parentFieldMissing", `親になりうる型 ${missing.map((m) => `"${m}"`).join("・")} にフィールド "${field}" がありません`, span, {
        scope: "parent",
        type: container.name,
        field,
        parentTypes: missing,
      });
    }
    const first = defs[0];
    if (first === undefined) return "error"; // parents が空でないので到達しない
    if (defs.some(({ def }) => !sameFieldShape(def, first.def))) {
      return this.report("parentTypeMismatch", `親になりうる型ごとに "${field}" の型が異なります`, span, {
        scope: "parent",
        type: container.name,
        field,
        candidates: defs.map(({ parentType, def }) => ({ type: parentType, fieldType: def.type })),
      });
    }
    this.parent.add(field);
    return this.fieldType(first.def, span, `parent.${field}`);
  }

  private operand(span: Span, op: string, ...types: T[]): "error" {
    const shown = types.filter((t): t is ExprType => t !== "error").map((t) => LABEL[t]);
    if (types.includes("list")) {
      return this.report("listNotAllowed", `複数値（multiple の enum / ref）は演算子 "${op}" に使えません（ISBLANK・COALESCE の引数にだけ置けます）`, span, { op });
    }
    return this.report("operandType", `演算子 "${op}" は ${shown.join(" と ")} に使えません`, span, { op, types: shown });
  }

  private binary(node: BinaryNode): T {
    const l = this.check(node.left);
    const r = this.check(node.right);
    if (l === "error" || r === "error") return "error";
    const { op, span } = node;
    switch (op) {
      case "&":
        if (l === "list" || r === "list") return this.operand(span, op, l, r);
        return "string";
      case "*":
      case "/":
        if ((isNumeric(l) || l === "blank") && (isNumeric(r) || r === "blank")) return unify(l, r) ?? "error";
        return this.operand(span, op, l, r);
      case "+":
      case "-": {
        const numL = isNumeric(l) || l === "blank";
        const numR = isNumeric(r) || r === "blank";
        if (numL && numR) return unify(l, r) ?? "error";
        // date ± 数値（§10.1）。`+` は数値 + date も許す。
        if (l === "date" && numR) return "date";
        if (op === "+" && numL && r === "date") return "date";
        return this.operand(span, op, l, r);
      }
      default:
        return this.compare(node, l, r);
    }
  }

  private compare(node: BinaryNode, l: ExprType, r: ExprType): T {
    const { op, span } = node;
    if (l === "list" || r === "list") return this.operand(span, op, l, r);
    if ((l === "date" && r === "datetime") || (l === "datetime" && r === "date")) {
      return this.report("mixedDateDatetime", `date と datetime は比較できません（演算子 "${op}"）`, span, { op });
    }
    const t = unify(l, r);
    if (t === undefined) return this.operand(span, op, l, r);
    if (op !== "=" && op !== "<>" && t === "boolean") return this.operand(span, op, l, r);
    return "boolean";
  }

  private call(node: CallNode): T {
    const { name, args, span } = node;
    const types = args.map((a) => this.check(a));
    const sig = FUNCTIONS.get(name);
    if (sig === undefined) return this.report("unknownFunction", `関数 "${name}" はありません`, span, { name });
    this.functions.add(name);

    if (sig.node) {
      if (this.container === undefined) {
        return this.report("nodeFunctionNotAllowed", `この式はノードを文脈としないので ${name}() は使えません`, span, { name });
      }
      if (this.container.isRoot) {
        return this.report("nodeFunctionNotAllowed", `ルートノードの式では ${name}() は使えません`, span, { name });
      }
    }

    const maxArgs = sig.rest === undefined ? sig.params.length : Infinity;
    if (args.length < sig.minArgs || args.length > maxArgs) {
      const expected =
        sig.minArgs === maxArgs ? `${String(maxArgs)} 個` : maxArgs === Infinity ? `${String(sig.minArgs)} 個以上` : `${String(sig.minArgs)}〜${String(maxArgs)} 個`;
      return this.report("arity", `${name} の引数は ${expected}です（${String(args.length)} 個あります）`, span, {
        name,
        count: args.length,
        ...(sig.minArgs === maxArgs ? { expected: maxArgs } : maxArgs === Infinity ? { min: sig.minArgs } : { min: sig.minArgs, max: maxArgs }),
      });
    }

    let failed = false;
    for (const [i, t] of types.entries()) {
      const kind = paramAt(sig, i);
      const arg = args[i];
      if (kind === undefined || arg === undefined) continue;
      if (t === "error") {
        failed = true;
        continue;
      }
      if (t === "blank" || acceptsParam(kind, t)) continue;
      failed = true;
      if (t === "list") {
        this.report("listNotAllowed", `複数値（multiple の enum / ref）は ${name} の引数に使えません（ISBLANK・COALESCE の引数にだけ置けます）`, arg.span, { name, index: i });
      } else {
        this.report("argumentType", `${name} の ${String(i + 1)} 番目の引数は ${PARAM_LABEL[kind]} でなければなりません（${LABEL[t]} です）`, arg.span, {
          name,
          index: i,
          expected: kind,
          actual: t,
        });
      }
    }
    if (failed) return "error";
    if (name === "REGEXMATCH" && !this.regexLiteral(args)) return "error";

    if (sig.result !== "same") return sig.result;
    const indexes = sig.sameOf ?? types.map((_, i) => i);
    let acc: T = "blank";
    for (const i of indexes) {
      const t = types[i];
      if (t === undefined) continue;
      const next = unify(acc, t);
      if (next === undefined) {
        const shown = indexes.map((j) => types[j]).filter((x): x is ExprType => x !== undefined && x !== "error" && x !== "blank");
        return this.report("inconsistentTypes", `${name} の引数の型がそろっていません（${[...new Set(shown.map((x) => LABEL[x]))].join("・")}）`, span, {
          name,
          types: shown,
        });
      }
      acc = next;
    }
    return acc;
  }

  /**
   * REGEXMATCH のパターンと flags がリテラルなら正規表現の制約（本体仕様 §10.2）を検査する。違反があれば false。
   * flags がリテラルでなければフラグなしとして検査する（u なしの構文が最も緩い）。リテラルでない部分は評価時に検査する（E20）。
   */
  private regexLiteral(args: readonly ExprNode[]): boolean {
    const flagsArg = args[2];
    const flags = flagsArg === undefined ? { value: "", span: undefined } : stringLiteral(flagsArg);
    if (flags?.span !== undefined) {
      const p = checkRegexFlags(flags.value);
      if (p !== undefined) {
        this.report("regex", p.message, flags.span, { name: "REGEXMATCH", index: 2, regex: p.reason });
        return false;
      }
    }
    const pattern = stringLiteral(args[1]);
    if (pattern === undefined) return true;
    const p = checkRegex(pattern.value, flags?.value ?? "");
    if (p === undefined) return true;
    this.report("regex", p.message, pattern.span, {
      name: "REGEXMATCH",
      index: 1,
      regex: p.reason,
      ...(p.position === undefined ? {} : { patternPosition: p.position, patternEnd: p.end }),
    });
    return false;
  }
}

/** 括弧を外した文字列リテラルの値。リテラルでなければ undefined。 */
function stringLiteral(node: ExprNode | undefined): { value: string; span: Span } | undefined {
  let n = node;
  while (n?.kind === "paren") n = n.inner;
  return n?.kind === "string" ? { value: n.value, span: n.span } : undefined;
}

function syntaxProblem(reason: ParseErrorReason, position: number, message: string): ExprProblem {
  return { reason: "syntax", message: `構文エラー：${message}`, span: { start: position, end: position }, detail: { syntax: reason } };
}

/**
 * 式のテキストを構文解析から検査する（スキーマの S07 と checkExpression の共通部分）。
 * `container` は `ctx.type` のコンテナで、呼び出し側が解決して渡す。ノードを文脈としない式（labelExpr・"none"）では使わない。
 */
export function checkExpressionIn(schema: SchemaModel, text: string, ctx: ExprContext, container: TypeDef | undefined): ExprCheckResult {
  const parsed = parseExpression(text);
  if (!parsed.ok) return { problems: [syntaxProblem(parsed.error.reason, parsed.error.position, parsed.error.message)], references: { self: [], parent: [], root: [] } };
  const nodeContext = ctx.type !== "none" && ctx.purpose !== "labelExpr";
  const checker = new Checker(schema, nodeContext ? container : undefined);
  const t = checker.check(parsed.ast);
  if (t === "list") {
    checker.problems.push({
      reason: "listNotAllowed",
      message: "式の結果を複数値（multiple の enum / ref）にはできません（ISBLANK・COALESCE の引数にだけ置けます）",
      span: { start: 0, end: text.length },
      detail: {},
    });
  } else if (t !== "error" && BOOLEAN_PURPOSES.has(ctx.purpose) && t !== "boolean" && t !== "blank") {
    checker.problems.push({
      reason: "resultNotBoolean",
      message: `この式の結果は boolean でなければなりません（${LABEL[t]} です）`,
      span: { start: 0, end: text.length },
      detail: { purpose: ctx.purpose, actual: t },
    });
  }
  if (checker.problems.length > 0 || t === "error") return { problems: checker.problems, references: checker.references() };
  return { info: checker.info(t), problems: [], references: checker.references(), ast: parsed.ast, callTypes: checker.callTypes };
}

/**
 * 式の構文・参照・型を検査して ExprInfo を返す（エンジン API 仕様 §9 の parseExpr の本体）。
 * 誤りは S07 の診断（`detail.reason` と原文上の位置 `detail.position` / `detail.end`）として返す。
 * 文脈の型がスキーマにない場合は E01。
 */
export function checkExpression(schema: SchemaModel, text: string, ctx: ExprContext): Result<ExprInfo> {
  let container: TypeDef | undefined;
  if (ctx.type !== "none") {
    container = schema.typeOrRoot(ctx.type);
    if (container === undefined) {
      return {
        ok: false,
        errors: [{ code: "E01", severity: "error", message: `型 "${ctx.type}" はスキーマにありません`, at: { type: ctx.type }, detail: { reason: "unknownContextType" } }],
      };
    }
  }
  const result = checkExpressionIn(schema, text, ctx, container);
  if (result.info !== undefined) return { ok: true, value: result.info, diagnostics: [] };
  return { ok: false, errors: result.problems.map((p) => problemToDiagnostic(p, ctx)) };
}

/** 式の誤りを S07 の診断にする。`at` は呼び出し側が補う。 */
export function problemToDiagnostic(p: ExprProblem, ctx: ExprContext, at?: Diagnostic["at"]): Diagnostic {
  const d: Diagnostic = {
    code: EXPR_DIAGNOSTIC_CODE,
    severity: "error",
    message: p.message,
    detail: { reason: p.reason, purpose: ctx.purpose, position: p.span.start, end: p.span.end, ...p.detail },
  };
  if (at !== undefined) d.at = at;
  else if (ctx.type !== "none") d.at = { type: ctx.type };
  return d;
}
