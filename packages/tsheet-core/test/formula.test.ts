import { describe, expect, test } from "vitest";
import type { Values } from "../src/api.ts";
import { hasSchemaError, loadSchema, type SchemaModel } from "../src/index.ts";
import { computedDiagnostics, createEvaluator, createInstance, type EvalLimits, type Evaluator, type EvaluatorOptions, type InstanceNode } from "../src/eval/index.ts";

// サンプルのワークブック。Node とブラウザの両方で動かすため、node:fs ではなく Vite の glob import で読む。
const exampleFiles = import.meta.glob<string>("../../../examples/*/*", { query: "?raw", import: "default", eager: true });

function examplePart(name: string, path: string): string {
  const text = exampleFiles[`../../../examples/${name}/${path}`];
  if (text === undefined) throw new Error(`サンプルにパートがない: ${name}/${path}`);
  return text;
}

function loadModel(schema: unknown): SchemaModel {
  const r = loadSchema(typeof schema === "string" ? schema : JSON.stringify(schema));
  if (r.model === undefined || hasSchemaError(r.diagnostics)) throw new Error(`スキーマが不正: ${JSON.stringify(r.diagnostics)}`);
  return r.model;
}

// 検査用のスキーマ。Item は自己再帰する（parent.x・inherit・rollup を試すため）。
const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: {
    fields: {
      fy: { type: "number" },
      label: { type: "string", formula: 'fy & "年度"' },
      total: { type: "number", rollup: { sourceType: "Item", sourceField: "n", fn: "sum", depth: "descendants" } },
      quarter: { type: "decimal", scale: 1, formula: "total / 4" },
      totalPlus: { type: "number", rollup: { sourceType: "Item", sourceField: "nPlus", fn: "sum", depth: "descendants" } },
      bigCount: { type: "number", rollup: { sourceType: "Item", fn: "count", depth: "descendants", where: "nPlus > 3" } },
      rootBad: { type: "number", formula: '"x"' },
      // Item の parent.x が最上位でルートから引くフィールド
      nPlus: { type: "number" },
      level: { type: "number" },
    },
    children: { Item: { cardinality: "many" } },
  },
  types: {
    Item: {
      fields: {
        n: { type: "number" },
        d: { type: "decimal", scale: 3 },
        s: { type: "string" },
        day: { type: "date" },
        flag: { type: "boolean" },
        // number
        nPlus: { type: "number", formula: "n + 1" },
        dAsNumber: { type: "number", formula: "d * 2" },
        limited: { type: "number", max: 10, formula: "n * 10" },
        // decimal
        nAsDecimal: { type: "decimal", scale: 2, formula: "n" },
        nThird: { type: "decimal", scale: 2, formula: "n / 3" },
        dRound: { type: "decimal", scale: 2, formula: "d" },
        dEighth: { type: "decimal", scale: 2, formula: "d / 8" },
        // string
        nText: { type: "string", formula: "n" },
        dText: { type: "string", formula: "d" },
        flagText: { type: "string", formula: "flag" },
        dayText: { type: "string", formula: "day" },
        emptyText: { type: "string", formula: '""' },
        host: { type: "string", format: "hostname", formula: "s" },
        ip: { type: "string", format: "ipv4", formula: '"010.000.000.001"' },
        // boolean・date・datetime
        big: { type: "boolean", formula: "n > 1" },
        dateFromText: { type: "date", formula: '"2026-" & "04-01"' },
        dateBad: { type: "date", formula: '"2026-13-01"' },
        dateFromNumber: { type: "date", formula: "n" },
        nextDay: { type: "date", formula: "day + 1" },
        created: { type: "datetime", formula: "CREATED()" },
        boolFromText: { type: "boolean", formula: "s" },
        // enum・ref・doc
        kind: { type: "enum", values: [{ value: "a" }, { value: "b" }], formula: 'IF(flag, "a", "z")' },
        self: { type: "ref", target: ["Item"], formula: "ID()" },
        // 参照
        chain: { type: "number", formula: "nPlus * 2" },
        fromParent: { type: "number", formula: "parent.nPlus" },
        fromRoot: { type: "string", formula: 'root.label & "/" & root.total' },
        inherited: { type: "number", inherit: { field: "nPlus" } },
        childSum: { type: "number", rollup: { sourceType: "Item", sourceField: "nPlus", fn: "sum" } },
        level: { type: "number", formula: "COALESCE(parent.level, 0) + 1" },
      },
      children: { Item: { cardinality: "many" } },
    },
  },
};

const MODEL = loadModel(SCHEMA);

const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";

const node = (id: string, parent: string | null, values: Values = {}, extra: Partial<InstanceNode> = {}): InstanceNode => ({ id, type: "Item", parent, values, ...extra });

function evaluatorOf(nodes: InstanceNode[], params: Values = {}, opts: EvaluatorOptions = {}, model: SchemaModel = MODEL): Evaluator {
  return createEvaluator(model, createInstance(nodes, params), opts);
}

/** 標準のノード 1 件の評価器。 */
function single(values: Values, extra: Partial<InstanceNode> = {}): Evaluator {
  return evaluatorOf([node(ID1, null, values, extra)], { fy: 2026 });
}

describe("formula：結果の型変換", () => {
  const ev = single({ n: 2.675, d: "1.005", s: "Core01", day: "2026-04-30", flag: true }, { created: "2026-01-02T03:04:05Z" });
  const eff = (field: string) => ev.effective(ID1, field);

  test.each([
    ["nPlus", 3.675],
    ["dAsNumber", 2.01],
    ["nAsDecimal", "2.68"], // number は最短表現の 10 進として丸める（2 進の誤差に左右されない）
    ["nThird", "0.89"],
    ["dRound", "1.01"], // half-up
    ["dEighth", "0.13"], // 保存先の scale（2）に 1 回だけ丸める（0.125625 → 0.13）
    ["nText", "2.675"],
    ["dText", "1.005"],
    ["flagText", "TRUE"],
    ["dayText", "2026-04-30"],
    ["host", "core01"], // format の正規化（小文字化）
    ["ip", "10.0.0.1"], // format の正規化（先頭ゼロの除去）
    ["big", true],
    ["dateFromText", "2026-04-01"], // 保存形式の string は date に入る
    ["nextDay", "2026-05-01"],
    ["created", "2026-01-02T03:04:05Z"],
    ["kind", "a"],
    ["self", ID1],
  ])("%s → %j（source は formula、invalid なし）", (field, value) => {
    expect(eff(field)).toEqual({ value, source: "formula" });
  });

  test("空の結果・空文字の結果は empty（D10 にしない）", () => {
    expect(eff("emptyText")).toEqual({ value: null, source: "empty" });
    const blank = single({});
    expect(blank.effective(ID1, "nPlus")).toEqual({ value: null, source: "empty" });
    expect(blank.effective(ID1, "nText")).toEqual({ value: null, source: "empty" });
    expect(blank.effective(ID1, "kind")).toEqual({ value: null, source: "empty" });
  });

  test("型が合わない結果は値を空にし、変換前の値を invalid に残す", () => {
    expect(eff("dateFromNumber")).toEqual({ value: null, source: "empty", invalid: { reason: "jsonType", value: 2.675 } });
    expect(eff("boolFromText")).toEqual({ value: null, source: "empty", invalid: { reason: "jsonType", value: "Core01" } });
  });

  test("制約・形式の違反は値を残して invalid にする", () => {
    expect(eff("limited")).toEqual({ value: 26.75, source: "formula", invalid: { reason: "max", value: 26.75 } });
    expect(eff("dateBad")).toEqual({ value: "2026-13-01", source: "formula", invalid: { reason: "dateFormat", value: "2026-13-01" } });
    const z = single({ flag: false });
    expect(z.effective(ID1, "kind")).toEqual({ value: "z", source: "formula", invalid: { reason: "enumValue", value: "z" } });
  });

  test("formula のフィールドの保存値は使わない", () => {
    const ev2 = single({ n: 1, nPlus: 100 });
    expect(ev2.effective(ID1, "nPlus")).toEqual({ value: 2, source: "formula" });
  });
});

describe("formula：参照と他の計算との組み合わせ", () => {
  const nodes = [node(ID1, null, { n: 1 }), node(ID2, ID1, { n: 5 })];
  const ev = evaluatorOf(nodes, { fy: 2026 });

  test("formula が formula を参照する", () => {
    expect(ev.effective(ID2, "chain")).toEqual({ value: 12, source: "formula" });
  });

  test("parent.x は親の formula の実効値", () => {
    expect(ev.effective(ID2, "fromParent")).toEqual({ value: 2, source: "formula" });
    expect(ev.effective(ID1, "fromParent")).toEqual({ value: null, source: "empty" }); // 親がルートなら root.fields の nPlus（未設定）
  });

  test("root.x はルートの formula・rollup の実効値", () => {
    expect(ev.effective(ID1, "fromRoot")).toEqual({ value: "2026年度/6", source: "formula" });
  });

  test("parent.x の連鎖（自己再帰型）", () => {
    expect(ev.effective(ID1, "level")?.value).toBe(1);
    expect(ev.effective(ID2, "level")?.value).toBe(2);
  });

  test("formula の値を継承・集計できる", () => {
    expect(ev.effective(ID2, "inherited")).toEqual({ value: 2, source: "inherited", from: ID1 });
    expect(ev.effective(ID1, "childSum")).toEqual({ value: 6, source: "rollup" });
    expect(ev.param("totalPlus")).toEqual({ value: 8, source: "rollup" });
    expect(ev.param("bigCount")).toEqual({ value: 1, source: "rollup" }); // where で formula を参照する
  });

  test("親子が循環していても止まる（D05）", () => {
    const cyc = evaluatorOf([node(ID1, ID2, { n: 1 }), node(ID2, ID1, { n: 2 })]);
    expect(cyc.effective(ID1, "level")?.value).toEqual(expect.any(Number));
    expect(cyc.effective(ID2, "fromParent")).toEqual({ value: 2, source: "formula" });
  });

  test("型検査（S07）を通らない formula は空", () => {
    const r = loadSchema(JSON.stringify({ ...SCHEMA, types: { Item: { fields: { n: { type: "number" }, bad: { type: "number", formula: "nope + 1" } } } } }));
    if (r.model === undefined) throw new Error("スキーマを読めない");
    const bad = createEvaluator(r.model, createInstance([node(ID1, null, { n: 1 })]));
    expect(bad.effective(ID1, "bad")).toEqual({ value: null, source: "empty" });
  });
});

describe("formula：ルートのフィールド（root.fields）", () => {
  test("params を root.x として参照し、結果を変換する", () => {
    const ev = evaluatorOf([node(ID1, null, { n: 3 }), node(ID2, null, { n: 4 })], { fy: 2026 });
    expect(ev.param("label")).toEqual({ value: "2026年度", source: "formula" });
    expect(ev.param("quarter")).toEqual({ value: "1.8", source: "formula" }); // 7 / 4 = 1.75 → scale 1
  });

  test("params の値は使わない（formula は読み取り専用）", () => {
    const ev = evaluatorOf([], { fy: 2026, label: "上書き" });
    expect(ev.param("label")).toEqual({ value: "2026年度", source: "formula" });
  });

  test("型が合わなければ invalid", () => {
    const ev = evaluatorOf([], {});
    expect(ev.param("rootBad")).toEqual({ value: null, source: "empty", invalid: { reason: "jsonType", value: "x" } });
    expect(ev.param("label")).toEqual({ value: null, source: "empty" }); // fy が未設定なら結果は空
  });
});

describe("formula：評価時の制限（E20）", () => {
  test("制限を超えたら結果を空にして limit を付ける", () => {
    const limits: EvalLimits = { maxSteps: 2, maxStringLength: 100 };
    const ev = single({ n: 1 });
    const limited = evaluatorOf([node(ID1, null, { n: 1 })], {}, { limits });
    expect(ev.effective(ID1, "chain")?.value).toBe(4);
    expect(limited.effective(ID1, "chain")).toEqual({ value: null, source: "empty", limit: "steps" });
  });

  test("文字列の長さの上限", () => {
    const limits: EvalLimits = { maxSteps: 1000, maxStringLength: 3 };
    const ev = evaluatorOf([node(ID1, null, { n: 12345 })], {}, { limits });
    expect(ev.effective(ID1, "nText")).toEqual({ value: "12345", source: "formula" }); // 参照の値そのものは演算ではない
    expect(ev.param("label")).toEqual({ value: null, source: "empty" });
    const ev2 = evaluatorOf([], { fy: 2026 }, { limits });
    expect(ev2.param("label")).toEqual({ value: null, source: "empty", limit: "stringLength" });
  });
});

describe("computedDiagnostics：formula の D10・E20", () => {
  test("変換できない結果・制約違反は D10（ノード id × 宣言順、続いてルート）", () => {
    const nodes = [node(ID2, null, { n: 2.675, s: "x", flag: false }), node(ID1, null, { n: 1, s: "ok", flag: true })];
    const ev = evaluatorOf(nodes, { fy: 2026 });
    const ds = computedDiagnostics(MODEL, nodes, ev).filter((d) => d.code === "D10");
    expect(ds.map((d) => [d.at?.node ?? "Root", d.at?.field, d.detail?.["reason"]])).toEqual([
      [ID1, "dateBad", "dateFormat"],
      [ID1, "dateFromNumber", "jsonType"],
      [ID1, "boolFromText", "jsonType"],
      [ID2, "limited", "max"],
      [ID2, "dateBad", "dateFormat"],
      [ID2, "dateFromNumber", "jsonType"],
      [ID2, "boolFromText", "jsonType"],
      [ID2, "kind", "enumValue"],
      ["Root", "rootBad", "jsonType"],
    ]);
    expect(ds.at(-1)).toEqual({
      code: "D10",
      severity: "error",
      message: "rootBad（formula の結果）：値の型がフィールドの型と一致しません",
      at: { type: "Root", field: "rootBad" },
      detail: { reason: "jsonType", value: "x", computed: "formula" },
    });
    expect(ds[0]).toMatchObject({ at: { node: ID1, type: "Item", field: "dateBad" }, detail: { value: "2026-13-01", computed: "formula" } });
  });

  test("適合する結果・空の結果では D10 にならない", () => {
    const schema = { ...SCHEMA, root: { ...SCHEMA.root, fields: Object.fromEntries(Object.entries(SCHEMA.root.fields).filter(([k]) => k !== "rootBad")) } };
    const fields = Object.fromEntries(Object.entries(SCHEMA.types.Item.fields).filter(([k]) => !["limited", "dateBad", "dateFromNumber", "boolFromText", "kind"].includes(k)));
    const model = loadModel({ ...schema, types: { Item: { ...SCHEMA.types.Item, fields } } });
    const nodes = [node(ID1, null, { n: 2, d: "1.000", s: "Host", day: "2026-01-01", flag: true }), node(ID2, ID1, {})];
    const ev = evaluatorOf(nodes, { fy: 2026 }, {}, model);
    expect(computedDiagnostics(model, nodes, ev)).toEqual([]);
  });

  test("制限を超えたら E20", () => {
    const limits: EvalLimits = { maxSteps: 2, maxStringLength: 100 };
    const nodes = [node(ID1, null, { n: 1 })];
    const ev = evaluatorOf(nodes, {}, { limits });
    const e20 = computedDiagnostics(MODEL, nodes, ev, limits).filter((d) => d.code === "E20");
    expect(e20.map((d) => d.at?.field)).toContain("chain");
    expect(e20.find((d) => d.at?.field === "chain")).toEqual({
      code: "E20",
      severity: "error",
      message: "式の評価が演算ステップ数の上限を超えたため、結果を空にしました",
      at: { node: ID1, type: "Item", field: "chain" },
      detail: { reason: "steps", limit: 2 },
    });
  });
});

describe("formula：サンプル", () => {
  function loadExample(name: string) {
    const model = loadModel(examplePart(name, "schema.json"));
    const workbook = JSON.parse(examplePart(name, "workbook.json")) as { params?: Values };
    const records = examplePart(name, "data.jsonl")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as InstanceNode);
    const ev = createEvaluator(model, createInstance(records, workbook.params ?? {}));
    const find = (type: string, field: string, v: unknown): InstanceNode => {
      const found = records.find((r) => r.type === type && r.values[field] === v);
      if (found === undefined) throw new Error(`ノードがない: ${type}.${field} = ${String(v)}`);
      return found;
    };
    return { ev, find };
  }

  test("param-sheet：Device.fqdn は hostname と継承した domain から作る（本体仕様 §14.1）", () => {
    const { ev, find } = loadExample("param-sheet");
    expect(ev.effective(find("Device", "hostname", "tky01-core01").id, "fqdn")).toEqual({ value: "tky01-core01.example.co.jp", source: "formula" });
  });

  test("wbs：Task.wbs は OUTLINE()、Task.days は DAYS(end, start) + 1", () => {
    const { ev, find } = loadExample("wbs");
    const task = find("Task", "name", "要件定義");
    expect(ev.effective(task.id, "wbs")).toEqual({ value: "1", source: "formula" });
    expect(ev.effective(task.id, "days")).toEqual({ value: 21, source: "formula" }); // 2026-10-01〜2026-10-21
  });
});
