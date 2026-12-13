// X-07：式の評価器（evaluateAst）と評価時の制限（E20。エンジン API 仕様 §9）。
import { describe, expect, test } from "vitest";
import type { Values } from "../src/api.ts";
import { DEFAULT_FISCAL } from "../src/date.ts";
import { parseDecimal } from "../src/decimal.ts";
import { checkExpressionIn } from "../src/expr/check.ts";
import { EXPR_LIMITS } from "../src/expr/limits.ts";
import { createStepMeter, evaluateAst, EVAL_LIMITS, type EvalLimits, type ExprEvalOutcome, type ExprRefs } from "../src/eval/expr-eval.ts";
import { dec, num, str, type RtValue } from "../src/eval/value.ts";
import { hasSchemaError, loadSchema, type SchemaModel } from "../src/index.ts";

const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: {
    fields: { title: { type: "string" } },
    children: { Item: { cardinality: "many" } },
  },
  types: {
    Item: {
      fields: {
        s: { type: "string" },
        p: { type: "string" },
        f: { type: "string" },
        n: { type: "number" },
        d: { type: "decimal", scale: 2 },
        b: { type: "boolean" },
      },
    },
  },
};

function loadModel(schema: unknown): SchemaModel {
  const r = loadSchema(JSON.stringify(schema));
  if (r.model === undefined || hasSchemaError(r.diagnostics)) throw new Error(`スキーマが不正: ${JSON.stringify(r.diagnostics)}`);
  return r.model;
}

const MODEL = loadModel(SCHEMA);

/** 自ノードの値を `values` から取る参照。decimal は保存形式の文字列で渡す。 */
function refsOf(values: Values): ExprRefs {
  const item = MODEL.typeIndex.get("Item");
  const get = (field: string): RtValue => {
    const v = values[field];
    if (v === undefined || v === null) return null;
    const def = item?.fieldIndex.get(field);
    if (def?.type === "decimal" && typeof v === "string") {
      const d = parseDecimal(v);
      return d === undefined ? null : dec(d);
    }
    if (typeof v === "number") return num(v);
    if (typeof v === "string") return str(v);
    if (typeof v === "boolean") return { type: "boolean", value: v };
    return null;
  };
  return { self: get, parent: () => null, root: () => str("ROOT") };
}

function run(expr: string, values: Values = {}, limits?: EvalLimits): ExprEvalOutcome {
  const container = MODEL.typeOrRoot("Item");
  const checked = checkExpressionIn(MODEL, expr, { type: "Item", purpose: "adhoc" }, container);
  if (checked.ast === undefined) throw new Error(`式が不正: ${expr} ${JSON.stringify(checked.problems)}`);
  return evaluateAst(checked.ast, {
    refs: refsOf(values),
    ...(checked.callTypes === undefined ? {} : { callTypes: checked.callTypes }),
    clock: { today: "2026-12-13", now: "2026-12-13T01:02:03Z" },
    fiscal: DEFAULT_FISCAL,
    ...(limits === undefined ? {} : { limits }),
  });
}

/** 値を比べやすい形にする。 */
function value(o: ExprEvalOutcome): unknown {
  if (!o.ok) return { limit: o.limit };
  const v = o.value;
  if (v === null) return null;
  if (v.type === "decimal") return { decimal: `${v.value.units.toString()}e-${String(v.value.scale)}` };
  return v.value;
}

describe("evaluateAst：評価", () => {
  test("リテラル・括弧・単項マイナス・演算子", () => {
    expect(value(run("1 + 2 * 3"))).toBe(7);
    expect(value(run("-(1 + 2)"))).toBe(-3);
    expect(value(run('"a" & "b" & 1'))).toBe("ab1");
    expect(value(run("1 < 2"))).toBe(true);
    expect(value(run("TRUE"))).toBe(true);
    expect(value(run("BLANK"))).toBe(null);
  });

  test("参照：self・root", () => {
    expect(value(run("n * 2", { n: 21 }))).toBe(42);
    expect(value(run("n * 2"))).toBe(null);
    expect(value(run("root.title"))).toBe("ROOT");
  });

  test("関数呼び出し", () => {
    expect(value(run('UPPER(s) & LEN(s)', { s: "abc" }))).toBe("ABC3");
    expect(value(run("ROUND(d, 0)", { d: "2.50" }))).toEqual({ decimal: "3e-0" });
  });

  test("IF・COALESCE は静的な結果型が number なら decimal を number にそろえる", () => {
    const r = run("IF(b, d, n)", { b: true, d: "1.25", n: 3 });
    expect(r.ok && r.value).toEqual({ type: "number", value: 1.25 });
    const c = run("COALESCE(BLANK, d, n)", { d: "1.25", n: 3 });
    expect(c.ok && c.value).toEqual({ type: "number", value: 1.25 });
    // 型がそろっていれば decimal のまま
    const k = run("COALESCE(BLANK, d)", { d: "1.25" });
    expect(k.ok && k.value?.type).toBe("decimal");
  });

  test("IF：条件が空なら空、選ばれた側だけを評価する", () => {
    expect(value(run("IF(b, 1, 2)", { b: false }))).toBe(2);
    expect(value(run("IF(b, 1, 2)"))).toBe(null);
  });

  test("AND / OR：決定的な値は空より優先する", () => {
    expect(value(run("AND(b, FALSE)"))).toBe(false);
    expect(value(run("AND(b, TRUE)"))).toBe(null);
    expect(value(run("OR(b, TRUE)"))).toBe(true);
    expect(value(run("OR(b, FALSE)"))).toBe(null);
    expect(value(run("AND(TRUE, TRUE)"))).toBe(true);
    expect(value(run("OR(FALSE, FALSE)"))).toBe(false);
  });

  test("COALESCE：最初の空でない値", () => {
    expect(value(run("COALESCE(s, p, \"x\")", { p: "P" }))).toBe("P");
    expect(value(run("COALESCE(s, p)"))).toBe(null);
  });
});

describe("evaluateAst：E20（演算ステップ数）", () => {
  // "1 + 2 * 3" は 5 ノード（binary・1・binary・2・3）
  test("上限ちょうどなら評価できる", () => {
    expect(value(run("1 + 2 * 3", {}, { ...EVAL_LIMITS, maxSteps: 5 }))).toBe(7);
  });

  test("上限を超えたら打ち切る", () => {
    expect(value(run("1 + 2 * 3", {}, { ...EVAL_LIMITS, maxSteps: 4 }))).toEqual({ limit: "steps" });
  });

  test("括弧・参照・関数呼び出しもそれぞれ 1 ステップ", () => {
    // LEN（1）・paren（1）・s（1） = 3
    expect(value(run("LEN((s))", { s: "ab" }, { ...EVAL_LIMITS, maxSteps: 3 }))).toBe(2);
    expect(value(run("LEN((s))", { s: "ab" }, { ...EVAL_LIMITS, maxSteps: 2 }))).toEqual({ limit: "steps" });
  });

  test("評価しなかった引数は数えない", () => {
    // IF（1）・b（1）・1（1） = 3。偽の側の 2 + 3 は評価しない
    expect(value(run("IF(b, 1, 2 + 3)", { b: true }, { ...EVAL_LIMITS, maxSteps: 3 }))).toBe(1);
    // OR（1）・TRUE（1） = 2
    expect(value(run("OR(TRUE, b, b, b)", {}, { ...EVAL_LIMITS, maxSteps: 2 }))).toBe(true);
    // COALESCE（1）・"x"（1） = 2
    expect(value(run('COALESCE("x", s, s)', {}, { ...EVAL_LIMITS, maxSteps: 2 }))).toBe("x");
  });

  test("既定の上限は 100,000", () => {
    expect(EVAL_LIMITS).toEqual({ maxSteps: EXPR_LIMITS.maxSteps, maxStringLength: EXPR_LIMITS.maxStringLength });
    expect(EVAL_LIMITS.maxSteps).toBe(100000);
  });

  test("計量器を渡せば複数の評価で合算する", () => {
    const meter = createStepMeter(8);
    const container = MODEL.typeOrRoot("Item");
    const checked = checkExpressionIn(MODEL, "1 + 2 * 3", { type: "Item", purpose: "adhoc" }, container);
    const ast = checked.ast;
    if (ast === undefined) throw new Error("式が不正");
    const env = { refs: refsOf({}), clock: { today: null, now: null }, fiscal: DEFAULT_FISCAL, meter };
    expect(evaluateAst(ast, env).ok).toBe(true);
    expect(meter.used).toBe(5);
    expect(evaluateAst(ast, env)).toEqual({ ok: false, limit: "steps" });
  });
});

describe("evaluateAst：E20（文字列の結果長）", () => {
  const max = EVAL_LIMITS.maxStringLength;
  const half = "a".repeat(max / 2);

  test("既定の上限は 65,536", () => {
    expect(max).toBe(65536);
  });

  test("& の結果が上限ちょうどなら評価できる", () => {
    const r = run("s & p", { s: half, p: half });
    expect(r.ok && r.value?.type === "string" && r.value.value.length).toBe(max);
  });

  test("& の結果が上限を超えたら打ち切る", () => {
    expect(value(run('s & p & "a"', { s: half, p: half }))).toEqual({ limit: "stringLength" });
  });

  test("長さは UTF-16 コード単位で数える", () => {
    // "😀" は 2 コード単位
    expect(value(run("s & p", { s: "😀", p: "a" }, { ...EVAL_LIMITS, maxStringLength: 3 }))).toBe("😀a");
    expect(value(run("s & p", { s: "😀", p: "ab" }, { ...EVAL_LIMITS, maxStringLength: 3 }))).toEqual({ limit: "stringLength" });
  });

  test("文字列を返す関数の結果も対象", () => {
    expect(value(run("UPPER(s)", { s: "abcd" }, { ...EVAL_LIMITS, maxStringLength: 4 }))).toBe("ABCD");
    expect(value(run("UPPER(s)", { s: "abcde" }, { ...EVAL_LIMITS, maxStringLength: 4 }))).toEqual({ limit: "stringLength" });
  });

  test("参照した値やリテラルは対象外", () => {
    expect(value(run("s", { s: "abcde" }, { ...EVAL_LIMITS, maxStringLength: 4 }))).toBe("abcde");
    expect(value(run('"abcde"', {}, { ...EVAL_LIMITS, maxStringLength: 4 }))).toBe("abcde");
    expect(value(run("LEN(s)", { s: "abcde" }, { ...EVAL_LIMITS, maxStringLength: 4 }))).toBe(5);
  });
});

describe("evaluateAst：E20（リテラルでない正規表現）", () => {
  test("制約を満たすパターンなら評価できる", () => {
    expect(value(run("REGEXMATCH(s, p)", { s: "abc", p: "b+" }))).toBe(true);
    expect(value(run("REGEXMATCH(s, p, f)", { s: "ABC", p: "b", f: "i" }))).toBe(true);
  });

  test("ネストした量指定子は打ち切る", () => {
    expect(value(run("REGEXMATCH(s, p)", { s: "aaa", p: "(a+)+" }))).toEqual({ limit: "regex" });
  });

  test("許されないフラグは打ち切る", () => {
    expect(value(run("REGEXMATCH(s, p, f)", { s: "a", p: "a", f: "g" }))).toEqual({ limit: "regex" });
  });

  test("評価しなかった分岐の違反は打ち切らない", () => {
    expect(value(run('IF(b, REGEXMATCH(s, p), FALSE)', { b: false, s: "a", p: "(a+)+" }))).toBe(false);
  });
});
