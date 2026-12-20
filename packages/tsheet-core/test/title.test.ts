import { describe, expect, test } from "vitest";
import type { Values } from "../src/api.ts";
import { hasSchemaError, loadSchema, type SchemaModel } from "../src/index.ts";
import { createEvaluator, createInstance, createTitler, parseTitleTemplate, type InstanceNode } from "../src/eval/index.ts";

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

const ID = "413a04d8-4dd6-48d6-8291-37623d5745a3";
const PARENT = "11111111-1111-4111-8111-111111111111";

function titleOf(types: Record<string, unknown>, type: string, values: Values, opts: { params?: Values; fiscal?: { start: number; label: "start" | "end" } } = {}): string | undefined {
  const model = loadModel({
    specVersion: "0.1",
    schemaVersion: 1,
    root: { fields: { region: { type: "string" } }, children: Object.fromEntries(Object.keys(types).map((t) => [t, { cardinality: "many" }])) },
    types,
  });
  const nodes: InstanceNode[] = [{ id: ID, type, parent: null, values }];
  const instance = createInstance(nodes, opts.params ?? {});
  const titler = createTitler(model, instance, createEvaluator(model, instance), opts.fiscal === undefined ? {} : { fiscal: opts.fiscal });
  return titler(ID);
}

describe("parseTitleTemplate", () => {
  test("{fieldId} と {fieldId:pattern} を部品に分ける", () => {
    expect(parseTitleTemplate("{code} {name}")).toEqual([
      { kind: "field", field: "code" },
      { kind: "text", text: " " },
      { kind: "field", field: "name" },
    ]);
    expect(parseTitleTemplate("{period:M月}分")).toEqual([
      { kind: "field", field: "period", pattern: "M月" },
      { kind: "text", text: "分" },
    ]);
    expect(parseTitleTemplate("{d:}")).toEqual([{ kind: "field", field: "d", pattern: "" }]);
  });

  test("フィールド ID の形でない {…} と閉じていない { は文字のまま", () => {
    expect(parseTitleTemplate("{Name} {1x} { a} {a")).toEqual([{ kind: "text", text: "{Name} {1x} { a} {a" }]);
    expect(parseTitleTemplate("{{a}}")).toEqual([
      { kind: "text", text: "{" },
      { kind: "field", field: "a" },
      { kind: "text", text: "}" },
    ]);
    expect(parseTitleTemplate("")).toEqual([]);
  });
});

describe("titleTemplate：置換", () => {
  const FIELDS = {
    code: { type: "string" },
    name: { type: "string" },
    n: { type: "number" },
    d: { type: "decimal", scale: 2 },
    b: { type: "boolean" },
    day: { type: "date" },
    dt: { type: "datetime" },
    ym: { type: "string" },
    kind: { type: "enum", values: [{ value: "access", label: "アクセス" }] },
    tags: { type: "enum", multiple: true, values: [{ value: "x" }, { value: "y" }] },
    link: { type: "ref", target: ["T"] },
    links: { type: "ref", target: ["T"], multiple: true },
    upper: { type: "string", formula: "UPPER(code)" },
    region: { type: "string", inherit: {} },
  };
  const title = (template: string, values: Values, opts: Parameters<typeof titleOf>[3] = {}) =>
    titleOf({ T: { titleTemplate: template, fields: FIELDS } }, "T", values, opts);

  test("値の種類ごとの文字列", () => {
    const values: Values = {
      code: "A1",
      n: 1e21,
      d: "1.50",
      b: false,
      day: "2026-04-01",
      dt: "2026-04-01T23:30:00+09:00",
      kind: "access",
      tags: ["x", "y"],
      link: PARENT,
      links: [PARENT, ID],
    };
    expect(title("{code}|{n}|{d}|{b}|{day}|{dt}", values)).toBe("A1|1e+21|1.50|FALSE|2026-04-01|2026-04-01T23:30:00+09:00");
    expect(title("{kind}|{tags}|{link}|{links}", values)).toBe(`access|x, y|${PARENT}|${PARENT}, ${ID}`);
  });

  test("計算フィールド・継承値の実効値で置き換える", () => {
    expect(title("{upper}/{region}", { code: "ab" }, { params: { region: "関東" } })).toBe("AB/関東");
  });

  test("空値・未設定・型に無いフィールドは空文字", () => {
    expect(title("[{name}][{n}][{nope}]", { name: null })).toBe("[][][]");
    expect(title("{nope}", {})).toBe(""); // 全体が空でも既定のタイトルにしない
  });

  test("{fieldId:pattern} は FORMAT と同じ書式", () => {
    const values: Values = { day: "2026-04-01", dt: "2026-04-01T23:30:00+09:00", ym: "2026-07", n: 1, code: "x" };
    expect(title("{day:YYYY年M月D日}", values)).toBe("2026年4月1日");
    expect(title("{dt:DD HH:mm}", values)).toBe("01 23:30");
    expect(title("{ym:M月}", values)).toBe("7月");
    expect(title("{day:FYQ}", values, { fiscal: { start: 4, label: "start" } })).toBe("2026Q1");
  });

  test("書式化できない値は空文字", () => {
    const values: Values = { day: "2026-04-01", n: 1, code: "x", ym: "2026-13" };
    expect(title("[{n:YYYY}]", values)).toBe("[]"); // number は対象外
    expect(title("[{code:M}]", values)).toBe("[]"); // YYYY-MM でない string
    expect(title("[{ym:M}]", values)).toBe("[]"); // 月が範囲外
    expect(title("[{day:HH}]", values)).toBe("[]"); // date に HH は使えない
    expect(title("[{name:M}]", values)).toBe("[]"); // 未設定
  });
});

describe("titleTemplate：省略時の既定", () => {
  test("最初の string フィールドの実効値（計算フィールドを含む宣言順）", () => {
    const types = { T: { fields: { n: { type: "number" }, label: { type: "string", formula: 'n & "番"' }, name: { type: "string" } } } };
    expect(titleOf(types, "T", { n: 3, name: "名前" })).toBe("3番");
  });

  test("最初の string フィールドが空なら、型の表示名＋ID の先頭 8 文字", () => {
    const types = { T: { label: "機器", fields: { name: { type: "string" }, other: { type: "string" } } } };
    expect(titleOf(types, "T", { other: "x" })).toBe("機器 413a04d8");
    expect(titleOf(types, "T", { name: "" })).toBe("機器 413a04d8");
  });

  test("string フィールドが無ければ、型名（label が無いとき）＋ID の先頭 8 文字", () => {
    expect(titleOf({ Device: { fields: { n: { type: "number" } } } }, "Device", { n: 1 })).toBe("Device 413a04d8");
  });

  test("ノードが無ければ undefined、スキーマに無い型は型名＋ID", () => {
    const model = loadModel({ specVersion: "0.1", schemaVersion: 1, root: { children: { T: { cardinality: "many" } } }, types: { T: { fields: {} } } });
    const instance = createInstance([{ id: ID, type: "Gone", parent: null, values: {} }]);
    const titler = createTitler(model, instance, createEvaluator(model, instance));
    expect(titler("nope")).toBeUndefined();
    expect(titler(ID)).toBe("Gone 413a04d8");
  });
});

describe("titleTemplate：サンプル", () => {
  function titlesOf(name: string, type: string): string[] {
    const model = loadModel(examplePart(name, "schema.json"));
    const workbook = JSON.parse(examplePart(name, "workbook.json")) as { params?: Values };
    const records = examplePart(name, "data.jsonl")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as InstanceNode);
    const instance = createInstance(records, workbook.params ?? {});
    const titler = createTitler(model, instance, createEvaluator(model, instance));
    return records.filter((r) => r.type === type).map((r) => titler(r.id) ?? "");
  }

  test("wbs：Task は「WBS 番号（formula）＋名前」", () => {
    expect(titlesOf("wbs", "Task")).toContain("1 要件定義");
  });

  test("param-sheet：Device は hostname", () => {
    expect(titlesOf("param-sheet", "Device")).toContain("tky01-core01");
  });

  test("どのサンプルのタイトルも空でない", () => {
    for (const [name, type] of [
      ["param-sheet", "Site"],
      ["param-sheet", "Device"],
      ["param-sheet", "System"],
      ["param-sheet", "Interface"],
      ["param-sheet", "Vlan"],
      ["budget", "Category"],
      ["budget", "Account"],
      ["budget", "Entry"],
      ["wbs", "Task"],
    ] as const) {
      const titles = titlesOf(name, type);
      expect(titles.length, `${name} ${type}`).toBeGreaterThan(0);
      for (const t of titles) expect(t.trim(), `${name} ${type}`).not.toBe("");
    }
  });
});
