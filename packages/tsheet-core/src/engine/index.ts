// エンジンの入口（エンジン API 仕様 §1・§4・§8・§9、X-13）。契約の `Engine` のうち、状態を変えないメソッドと `load` を実装する。
// 変更（preview / apply）・射影（project）・マージ（reconcile / resolve / diff）は、それぞれの Issue で足す。
//
//  - `load` の前に状態の要るメソッドを呼ぶと E13。`Result` を返すメソッドは `ok: false`、それ以外は EngineError で reject する。
//  - `load` が `ok: false`（D24）なら、前の状態を残す。
//  - 戻り値は状態と共有しない。
import type { Diagnostic, Engine, Host, PartMap, Result, Value } from "../api.ts";
import { evaluateExpression } from "../eval/evaluate.ts";
import { checkExpression } from "../expr/check.ts";
import { pack, unpack } from "../pack.ts";
import { contentHash, serializeWorkbook } from "../serialize/index.ts";
import { ENGINE_VERSION, FORMAT_VERSION } from "../version.ts";
import { ancestorsOf, nodeView, searchNodes } from "./query.ts";
import { createState, parseJson, type EngineState } from "./state.ts";

/** 実装済みのメソッドだけを持つエンジン。 */
export type ReadEngine = Pick<
  Engine,
  | "load"
  | "serialize"
  | "contentHash"
  | "getNode"
  | "getChildren"
  | "getAncestors"
  | "search"
  | "getSchema"
  | "getView"
  | "getParams"
  | "diagnostics"
  | "parseExpr"
  | "evaluate"
  | "pack"
  | "unpack"
  | "version"
>;

/** `load` されていない状態でのメソッド呼び出し（エンジン API 仕様 §13）。 */
export const NOT_LOADED_CODE = "E13";

const NOT_LOADED_MESSAGE = "ワークブックが読み込まれていません。先に load を呼んでください";

/** `Result` を返さないメソッドの失敗。`code` は E 系のコード。 */
export class EngineError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EngineError";
    this.code = code;
  }
}

/** JSON で表せる値の複製。 */
function copyJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v: unknown) => copyJson(v)) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]: [string, unknown]) => [k, copyJson(v)])) as T;
  }
  return value;
}

/** 同期の処理を Promise にする。例外は reject になる。 */
function run<T>(fn: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(fn());
  });
}

export function createEngine(host: Host): ReadEngine {
  let current: EngineState | undefined;

  /** 状態の要る処理。 */
  const query = <T>(fn: (state: EngineState) => T): Promise<T> =>
    run(() => {
      if (current === undefined) throw new EngineError(NOT_LOADED_CODE, NOT_LOADED_MESSAGE);
      return fn(current);
    });

  /** 状態の要る処理のうち、`Result` を返すもの。スキーマを読めていなければ E01。 */
  const queryModel = <T>(fn: (state: EngineState, evaluation: NonNullable<EngineState["evaluation"]>) => Result<T>): Promise<Result<T>> =>
    run(() => {
      if (current === undefined) return failure(NOT_LOADED_CODE, NOT_LOADED_MESSAGE, "notLoaded");
      if (current.evaluation === undefined) return failure("E01", "スキーマを読めないため、式を扱えません", "noSchema");
      return fn(current, current.evaluation);
    });

  return {
    load: (parts, opts) =>
      run(() => {
        // 呼び出し側があとで書き換えても影響を受けないよう、入力を複製しておく。
        const r = createState(host, { ...parts }, opts ?? {});
        if (!r.ok) return { ok: false, errors: copyJson(r.errors) };
        current = r.value;
        const { readOnly, readOnlyReason } = r.value.workbook;
        const diagnostics = copyJson([...r.value.diagnostics]);
        return { ok: true, value: { diagnostics, readOnly, ...(readOnlyReason === undefined ? {} : { readOnlyReason }) }, diagnostics: [...diagnostics] };
      }),
    serialize: () => query((s): PartMap => serializeWorkbook(s.workbook)),
    contentHash: () => query((s) => contentHash(serializeWorkbook(s.workbook), host)),

    getNode: (id) =>
      query((s) => {
        const node = s.instance.node(id);
        return node === undefined ? null : nodeView(s, node);
      }),
    getChildren: (id) =>
      query((s) => (id !== null && s.instance.node(id) === undefined ? [] : s.tree.children(id).map((n) => nodeView(s, n)))),
    getAncestors: (id) => query((s) => ancestorsOf(s, id).map((n) => nodeView(s, n))),
    search: (q) => query((s) => searchNodes(s, q)),

    getSchema: () =>
      query((s) => {
        const { schema, parts, manifest } = s.workbook;
        return schema === undefined ? null : parseJson(parts[manifest.schema] ?? "");
      }),
    getView: (view) =>
      query((s) => {
        const text = s.views.get(view);
        return text === undefined ? null : parseJson(text);
      }),
    getParams: () => query((s) => copyJson(s.workbook.manifest.params as Record<string, Value>)),
    diagnostics: (filter = {}) =>
      query((s) => {
        const { severity, codes, node } = filter;
        const matched = s.diagnostics.filter(
          (d) =>
            (severity === undefined || d.severity === severity) &&
            (codes === undefined || codes.includes(d.code)) &&
            (node === undefined || d.at?.node === node),
        );
        return copyJson(matched);
      }),

    parseExpr: (expr, ctx) => queryModel((_, { model }) => checkExpression(model, expr, ctx)),
    evaluate: (expr, at) =>
      queryModel((s, { model, evaluator }) =>
        evaluateExpression({ model, instance: s.instance, evaluator, tree: s.tree, clock: s.clock, fiscal: s.fiscal }, expr, at),
      ),

    pack: (parts) => run(() => pack(parts)),
    unpack: (single) => run(() => unpack(single)),
    version: () => run(() => ({ engine: ENGINE_VERSION, spec: FORMAT_VERSION })),
  };
}

function failure(code: string, message: string, reason: string): { ok: false; errors: Diagnostic[] } {
  return { ok: false, errors: [{ code, severity: "error", message, detail: { reason } }] };
}
