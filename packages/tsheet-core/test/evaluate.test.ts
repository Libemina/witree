// X-07：任意の式の評価（エンジン API 仕様 §9 の evaluate の本体）と E20。
import { describe, expect, test } from "vitest";
import type { Values } from "../src/api.ts";
import { DEFAULT_FISCAL } from "../src/date.ts";
import { createEvaluator, createInstance, evaluateExpression, EVAL_LIMITS, type EvaluateInput, type InstanceNode } from "../src/eval/index.ts";
import { hasSchemaError, loadSchema, type SchemaModel } from "../src/index.ts";

const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: {
    fields: {
      title: { type: "string" },
      rate: { type: "decimal", scale: 2 },
    },
    children: { Site: { cardinality: "many" } },
  },
  types: {
    Site: {
      fields: {
        name: { type: "string" },
        pattern: { type: "string" },
        deviceCount: { type: "number", rollup: { sourceType: "Device", fn: "count" } },
      },
      children: { Device: { cardinality: "many" } },
    },
    Device: {
      fields: {
        hostname: { type: "string" },
        price: { type: "decimal", scale: 2 },
        qty: { type: "number" },
        site: { type: "string", inherit: { fromType: "Site", field: "name" } },
        fqdn: { type: "string", formula: 'hostname & ".example.jp"' },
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

const node = (id: string, type: string, parent: string | null, values: Values = {}, extra: Partial<InstanceNode> = {}): InstanceNode => ({
  id,
  type,
  parent,
  values,
  ...extra,
});

function inputOf(nodes: InstanceNode[], params: Values = {}): EvaluateInput {
  const instance = createInstance(nodes, params);
  return {
    model: MODEL,
    instance,
    evaluator: createEvaluator(MODEL, instance),
    clock: { today: "2026-12-13", now: "2026-12-13T01:02:03Z" },
    fiscal: DEFAULT_FISCAL,
  };
}

const NODES: InstanceNode[] = [
  node("s1", "Site", null, { name: "Tokyo", pattern: "(a+)+" }, { order: "a" }),
  node("s2", "Site", null, { name: "Osaka", pattern: "^tky" }, { order: "b" }),
  node("d1", "Device", "s1", { hostname: "tky01", price: "10.25", qty: 3 }, { order: "a", created: "2026-01-02T03:04:05Z", createdBy: "alice" }),
  node("d2", "Device", "s2", { hostname: "osk01" }, { order: "a" }),
  node("orphan", "Device", "missing", { hostname: "x" }),
];
const PARAMS: Values = { title: "Plan", rate: "1.50" };

describe("evaluateExpression：評価", () => {
  const input = inputOf(NODES, PARAMS);

  test("自ノード・親・ルートの参照", () => {
    expect(evaluateExpression(input, 'hostname & "@" & parent.name & "/" & root.title', { node: "d1" })).toEqual({
      ok: true,
      value: { value: "tky01@Tokyo/Plan", type: "string" },
      diagnostics: [],
    });
  });

  test("親がルートなら parent.x は params の値", () => {
    const r = evaluateExpression(input, "parent.title", { node: "s1" });
    expect(r.ok && r.value).toEqual({ value: "Plan", type: "string" });
  });

  test("親が見つからない（D04）なら parent.x は空", () => {
    const r = evaluateExpression(input, "ISBLANK(parent.name)", { node: "orphan" });
    expect(r.ok && r.value.value).toBe(true);
  });

  test("継承した実効値を参照する", () => {
    const r = evaluateExpression(input, "site", { node: "d1" });
    expect(r.ok && r.value).toEqual({ value: "Tokyo", type: "string" });
  });

  test("rollup / formula は X-09・X-11 までは空", () => {
    expect(evaluateExpression(input, "ISBLANK(deviceCount)", { node: "s1" })).toMatchObject({ ok: true, value: { value: true } });
    expect(evaluateExpression(input, "ISBLANK(fqdn)", { node: "d1" })).toMatchObject({ ok: true, value: { value: true } });
  });

  test("ルートを文脈とする式は params を自ノードとして参照する", () => {
    expect(evaluateExpression(input, 'title & "!"', { root: true })).toEqual({ ok: true, value: { value: "Plan!", type: "string" }, diagnostics: [] });
  });

  test("decimal は名目の scale の文字列で返す", () => {
    expect(evaluateExpression(input, "price * root.rate", { node: "d1" })).toMatchObject({ ok: true, value: { value: "15.3750", type: "decimal" } });
    expect(evaluateExpression(input, "price / 3", { node: "d1" })).toMatchObject({ ok: true, value: { type: "number" } });
  });

  test("type は静的な結果型", () => {
    expect(evaluateExpression(input, "BLANK", { node: "d1" })).toEqual({ ok: true, value: { value: null, type: "blank" }, diagnostics: [] });
    expect(evaluateExpression(input, "qty * 2", { node: "d2" })).toEqual({ ok: true, value: { value: null, type: "number" }, diagnostics: [] });
  });

  test("ノード関数とシステム項目", () => {
    const r = evaluateExpression(input, 'ID() & " " & DEPTH() & " " & OUTLINE() & " " & CREATED_BY() & " " & FORMAT(TODAY(), "YYYY")', { node: "d1" });
    expect(r.ok && r.value.value).toBe("d1 2 1.1 alice 2026");
    const c = evaluateExpression(input, "CREATED()", { node: "d1" });
    expect(c.ok && c.value).toEqual({ value: "2026-01-02T03:04:05Z", type: "datetime" });
    expect(evaluateExpression(input, "OUTLINE()", { node: "d2" })).toMatchObject({ ok: true, value: { value: "2.1" } });
  });
});

describe("evaluateExpression：誤り", () => {
  const input = inputOf(NODES, PARAMS);

  test("型検査の誤りは S07（ok: false）", () => {
    const r = evaluateExpression(input, "hostname + 1", { node: "d1" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ code: "S07", at: { node: "d1", type: "Device" }, detail: { reason: "operandType", purpose: "adhoc" } });
  });

  test("ルートの文脈ではノード関数は使えない（S07）", () => {
    const r = evaluateExpression(input, "ID()", { root: true });
    expect(!r.ok && r.errors[0]).toMatchObject({ code: "S07", at: { type: "Root" }, detail: { reason: "nodeFunctionNotAllowed" } });
  });

  test("存在しないノードは E08", () => {
    const r = evaluateExpression(input, "1", { node: "nope" });
    expect(!r.ok && r.errors[0]).toMatchObject({ code: "E08", at: { node: "nope" } });
  });

  test("ノードの型がスキーマに無ければ E01", () => {
    const r = evaluateExpression(inputOf([node("u", "Unknown", null)]), "1", { node: "u" });
    expect(!r.ok && r.errors[0]).toMatchObject({ code: "E01", at: { node: "u", type: "Unknown" } });
  });
});

describe("evaluateExpression：E20", () => {
  const input = inputOf(NODES, PARAMS);

  test("制限内なら E20 は無い", () => {
    const r = evaluateExpression(input, "REGEXMATCH(hostname, parent.pattern)", { node: "d2" });
    expect(r).toEqual({ ok: true, value: { value: false, type: "boolean" }, diagnostics: [] });
  });

  test("リテラルでない正規表現の違反は、結果を空として E20", () => {
    const r = evaluateExpression(input, "REGEXMATCH(hostname, parent.pattern)", { node: "d1" });
    expect(r).toEqual({
      ok: true,
      value: { value: null, type: "boolean" },
      diagnostics: [{ code: "E20", severity: "error", message: expect.any(String) as string, at: { node: "d1", type: "Device" }, detail: { reason: "regex" } }],
    });
  });

  test("演算ステップ数の上限を超えたら、結果を空として E20", () => {
    const limits = { ...EVAL_LIMITS, maxSteps: 3 };
    expect(evaluateExpression(input, "qty + 1", { node: "d1" }, { limits })).toEqual({ ok: true, value: { value: 4, type: "number" }, diagnostics: [] });
    const r = evaluateExpression(input, "qty + 1 + 1", { node: "d1" }, { limits });
    expect(r).toMatchObject({ ok: true, value: { value: null, type: "number" }, diagnostics: [{ code: "E20", detail: { reason: "steps", limit: 3 } }] });
  });

  test("文字列の結果長の上限を超えたら、結果を空として E20（既定の 65,536）", () => {
    const long = "a".repeat(32768);
    const big = inputOf([node("d", "Device", null, { hostname: long })], { title: long });
    expect(evaluateExpression(big, "hostname & root.title", { node: "d" })).toMatchObject({ ok: true, diagnostics: [] });
    const r = evaluateExpression(big, 'hostname & root.title & "!"', { node: "d" });
    expect(r).toMatchObject({ ok: true, value: { value: null, type: "string" }, diagnostics: [{ code: "E20", detail: { reason: "stringLength", limit: 65536 } }] });
  });
});

describe("evaluateExpression：状態を変えない", () => {
  test("インスタンスを変えず、繰り返し評価しても同じ結果", () => {
    const nodes = structuredClone(NODES);
    const params = structuredClone(PARAMS);
    const input = inputOf(nodes, params);
    const before = input.evaluator.effective("d1", "site");
    const exprs = ['site & hostname', "REGEXMATCH(hostname, parent.pattern)", "price * root.rate", "OUTLINE()"];
    const first = exprs.map((e) => evaluateExpression(input, e, { node: "d1" }));
    const second = exprs.map((e) => evaluateExpression(input, e, { node: "d1" }));
    expect(second).toEqual(first);
    expect(nodes).toEqual(NODES);
    expect(params).toEqual(PARAMS);
    expect(input.instance.node("d1")).toEqual(NODES[2]);
    expect(input.evaluator.effective("d1", "site")).toEqual(before);
  });
});
