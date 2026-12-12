// 関数の型（本体仕様 §10.3・§10.4）。型検査（X-02）が使い、関数の実装（X-05）も同じ表を正とする。
//
// 表の読み方：
//  - 引数の型は「受け付ける型の集合」。`numeric` は number と decimal、`ordered` は大小を比べられる型、`any` は list 以外の型、`anyOrList` は全型。
//    どの位置にも BLANK（空値）を置ける（空は伝播する。§10.1「型」）。
//  - 結果型の `same` は、受け付けた引数の型を §10.1 の規則でまとめた型（number と decimal が混ざれば number）。
//  - `node: true` の関数はノードを文脈とする（labelExpr・ノードなしの文脈・ルートでは使えない）。

/** 式の値の型。`list` は multiple の enum / ref（ISBLANK・COALESCE の引数にだけ置ける）、`blank` は BLANK だけの式。 */
export type ExprType = "number" | "decimal" | "string" | "boolean" | "date" | "datetime" | "list" | "blank";

/** 引数が受け付ける型の集合。 */
export type ParamKind = "boolean" | "numeric" | "string" | "date" | "formatTarget" | "ordered" | "any" | "anyOrList";

export type ResultKind = Exclude<ExprType, "list" | "blank"> | "same";

export interface FunctionSignature {
  /** 位置の決まった引数（位置順）。先頭の `minArgs` 個が必須で、残りは省略できる（可変長でないとき）。 */
  readonly params: readonly ParamKind[];
  /** 可変長の残りの引数の型。undefined なら可変長ではない。 */
  readonly rest?: ParamKind;
  /** 引数の最小個数。 */
  readonly minArgs: number;
  readonly result: ResultKind;
  /** `same` で型をまとめる対象の引数の位置。undefined なら全引数。 */
  readonly sameOf?: readonly number[];
  /** ノードを文脈とする関数。 */
  readonly node: boolean;
}

function fixed(params: readonly ParamKind[], result: ResultKind, extra: Partial<Pick<FunctionSignature, "sameOf" | "node">> = {}): FunctionSignature {
  return { params, minArgs: params.length, result, node: extra.node ?? false, ...(extra.sameOf === undefined ? {} : { sameOf: extra.sameOf }) };
}

/** 末尾の `optionalCount` 個の引数を省略できる関数。 */
function optional(params: readonly ParamKind[], optionalCount: number, result: ResultKind): FunctionSignature {
  return { params, minArgs: params.length - optionalCount, result, node: false };
}

function variadic(rest: ParamKind, minArgs: number, result: ResultKind): FunctionSignature {
  return { params: [], rest, minArgs, result, node: false };
}

/** §10.3 の関数（35 個）。キーはコードポイント順。 */
export const FUNCTIONS: ReadonlyMap<string, FunctionSignature> = new Map<string, FunctionSignature>([
  ["ABS", fixed(["numeric"], "same")],
  ["AND", variadic("boolean", 1, "boolean")],
  ["CIDR_CONTAINS", fixed(["string", "string"], "boolean")],
  ["COALESCE", variadic("anyOrList", 2, "same")],
  ["CREATED", fixed([], "datetime", { node: true })],
  ["CREATED_BY", fixed([], "string", { node: true })],
  ["DATE", fixed(["numeric", "numeric", "numeric"], "date")],
  ["DAYS", fixed(["date", "date"], "number")],
  ["DEPTH", fixed([], "number", { node: true })],
  ["FISCAL_QUARTER", fixed(["date"], "number")],
  ["FISCAL_YEAR", fixed(["date"], "number")],
  ["FORMAT", fixed(["formatTarget", "string"], "string")],
  ["ID", fixed([], "string", { node: true })],
  ["IF", fixed(["boolean", "any", "any"], "same", { sameOf: [1, 2] })],
  ["ISBLANK", fixed(["anyOrList"], "boolean")],
  ["IS_IPV4", fixed(["string"], "boolean")],
  ["IS_IPV6", fixed(["string"], "boolean")],
  ["LEFT", fixed(["string", "numeric"], "string")],
  ["LEN", fixed(["string"], "number")],
  ["LOWER", fixed(["string"], "string")],
  ["MAX", variadic("ordered", 1, "same")],
  ["MIN", variadic("ordered", 1, "same")],
  ["MOD", fixed(["numeric", "numeric"], "same")],
  ["NOT", fixed(["boolean"], "boolean")],
  ["NOW", fixed([], "datetime")],
  ["OR", variadic("boolean", 1, "boolean")],
  ["OUTLINE", fixed([], "string", { node: true })],
  ["REGEXMATCH", optional(["string", "string", "string"], 1, "boolean")],
  ["RIGHT", fixed(["string", "numeric"], "string")],
  ["ROUND", fixed(["numeric", "numeric"], "same", { sameOf: [0] })],
  ["TODAY", fixed([], "date")],
  ["TRIM", fixed(["string"], "string")],
  ["UPDATED", fixed([], "datetime", { node: true })],
  ["UPDATED_BY", fixed([], "string", { node: true })],
  ["UPPER", fixed(["string"], "string")],
]);

/** 引数の位置 `index` が受け付ける型の集合。範囲外なら undefined。 */
export function paramAt(sig: FunctionSignature, index: number): ParamKind | undefined {
  if (index < sig.params.length) return sig.params[index];
  return sig.rest;
}

/** 型 `t`（blank 以外）が引数の型の集合 `kind` に入るか。 */
export function acceptsParam(kind: ParamKind, t: ExprType): boolean {
  switch (kind) {
    case "boolean":
      return t === "boolean";
    case "numeric":
      return t === "number" || t === "decimal";
    case "string":
      return t === "string";
    case "date":
      return t === "date";
    case "formatTarget":
      return t === "date" || t === "datetime" || t === "string";
    case "ordered":
      return t === "number" || t === "decimal" || t === "date" || t === "datetime";
    case "any":
      return t !== "list";
    case "anyOrList":
      return true;
  }
}
