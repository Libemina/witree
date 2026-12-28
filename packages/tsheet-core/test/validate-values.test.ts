import { describe, expect, test } from "vitest";
import type { Diagnostic, Values } from "../src/api.ts";
import { DEFAULT_FISCAL } from "../src/date.ts";
import { createEvaluator, createInstance, EVAL_LIMITS, validateEffectiveValues, type EvalLimits, type InstanceNode } from "../src/eval/index.ts";
import { hasSchemaError, loadSchema, loadWorkbook, type SchemaModel } from "../src/index.ts";

// サンプルのワークブック。Node とブラウザの両方で動かすため、node:fs ではなく Vite の glob import で読む。
const exampleFiles = import.meta.glob<string>("../../../examples/*/**/*.{json,jsonl}", { query: "?raw", import: "default", eager: true });

const CLOCK = { today: null, now: null };
const many = (...types: string[]): object => Object.fromEntries(types.map((t) => [t, { cardinality: "many" }]));

/** 型 → 型定義からスキーマを作る。すべての型を、ルートとすべての型の下に置けるようにする。 */
function modelOf(types: Record<string, object>, rootFields: object = {}): SchemaModel {
  const children = many(...Object.keys(types));
  const schema = {
    specVersion: "0.1",
    schemaVersion: 1,
    root: { fields: rootFields, children },
    types: Object.fromEntries(Object.entries(types).map(([name, def]) => [name, { children, ...def }])),
  };
  const r = loadSchema(JSON.stringify(schema));
  if (r.model === undefined || hasSchemaError(r.diagnostics)) throw new Error(`スキーマが不正: ${JSON.stringify(r.diagnostics)}`);
  return r.model;
}

const node = (id: string, type: string, values: Values = {}, parent: string | null = null): InstanceNode => ({ id, type, parent, values });

function validate(model: SchemaModel, nodes: readonly InstanceNode[], params: Values = {}, limits: EvalLimits = EVAL_LIMITS): Diagnostic[] {
  const instance = createInstance(nodes, params);
  const evaluator = createEvaluator(model, instance, { limits });
  return validateEffectiveValues({ model, nodes, instance, evaluator, clock: CLOCK, fiscal: DEFAULT_FISCAL, limits });
}

/** [コード, ノード, フィールド, reason] の列。 */
const brief = (ds: readonly Diagnostic[]) => ds.map((d) => [d.code, d.at?.node ?? d.at?.type, d.at?.field, d.detail?.["reason"]]);

describe("D10：rollup の結果", () => {
  const model = modelOf({
    Group: {
      fields: {
        total: { type: "number", max: 100, rollup: { sourceType: "Item", sourceField: "n", fn: "sum" } },
        mean: { type: "number", integer: true, rollup: { sourceType: "Item", sourceField: "n", fn: "avg" } },
        entered: { type: "number", max: 100, rollup: { sourceType: "Item", sourceField: "n", fn: "sum", whenNoSource: "input" } },
      },
    },
    Item: { fields: { n: { type: "number" } } },
  });

  test("制約に違反すると値を残して D10", () => {
    const ds = validate(model, [node("g", "Group"), node("a", "Item", { n: 60 }, "g"), node("b", "Item", { n: 61 }, "g")]);
    expect(brief(ds)).toEqual([
      ["D10", "g", "total", "max"],
      ["D10", "g", "mean", "integer"],
      ["D10", "g", "entered", "max"],
    ]);
    expect(ds[0]?.detail).toEqual({ reason: "max", value: 121, computed: "rollup" });
  });

  test("境界の値・空・入力値（保存値の検査の対象）には出さない", () => {
    expect(validate(model, [node("g", "Group"), node("a", "Item", { n: 40 }, "g"), node("b", "Item", { n: 60 }, "g")])).toEqual([]);
    expect(validate(model, [node("g", "Group", { entered: 500 })])).toEqual([]);
  });

  test("無視された入力値は D17", () => {
    expect(brief(validate(model, [node("g", "Group", { entered: 5 }), node("a", "Item", { n: 1 }, "g")]))).toEqual([["D17", "g", "entered", "ignoredInput"]]);
  });
});

describe("D10：継承した値", () => {
  const model = modelOf(
    {
      Site: { fields: { code: { type: "string", maxLength: 5 } } },
      Device: { fields: { code: { type: "string", maxLength: 3, inherit: true } } },
      Port: { fields: { code: { type: "string", maxLength: 3, inherit: { fromType: "Device" } } } },
      Loose: { fields: { code: { type: "string", inherit: { fromType: "Site" } } } },
      Deep: { fields: { code: { type: "string", maxLength: 3, inherit: { fromType: "Loose" } } } },
      Conf: { fields: { limit: { type: "number", max: 10, inherit: true } } },
    },
    { limit: { type: "number", max: 100 } },
  );

  test("継承した側の定義にだけ違反すると、最初に違反したノードにだけ出す", () => {
    const ds = validate(model, [node("s", "Site", { code: "abcd" }), node("d", "Device", {}, "s"), node("p", "Port", {}, "d")]);
    expect(ds).toEqual([
      {
        code: "D10",
        severity: "error",
        message: "code（継承した値）：文字数が maxLength を超えています",
        at: { node: "d", type: "Device", field: "code" },
        detail: { reason: "maxLength", value: "abcd", computed: "inherit", from: "s" },
      },
    ]);
  });

  test("出どころで違反していれば、継承した側には出さない（間に適合するノードがあっても）", () => {
    const nodes = [node("s", "Site", { code: "abcdef" }), node("d", "Device", {}, "s"), node("l", "Loose", {}, "s"), node("x", "Deep", {}, "l")];
    expect(validate(model, nodes)).toEqual([]);
  });

  test("ルートから継承した値も検査する", () => {
    expect(brief(validate(model, [node("c", "Conf")], { limit: 50 }))).toEqual([["D10", "c", "limit", "max"]]);
    expect(validate(model, [node("c", "Conf")], { limit: 10 })).toEqual([]);
    expect(validate(model, [node("c", "Conf")], { limit: 500 })).toEqual([]);
  });

  test("自ノードの保存値と、継承の遮断（null）には出さない", () => {
    expect(validate(model, [node("s", "Site", { code: "abcd" }), node("d", "Device", { code: "abcd" }, "s"), node("e", "Device", { code: null }, "s")])).toEqual([]);
  });

  test("継承元の formula の結果が違反していれば、継承した側には出さない", () => {
    const m = modelOf({
      A: { fields: { v: { type: "number", max: 1, formula: "1 + 1" } } },
      B: { fields: { v: { type: "number", max: 1, inherit: { fromType: "A" } } } },
    });
    expect(brief(validate(m, [node("a", "A"), node("b", "B", {}, "a")]))).toEqual([["D10", "a", "v", "max"]]);
  });
});

describe("D11", () => {
  const model = modelOf(
    {
      Site: { fields: { ntp: { type: "string" } } },
      Device: {
        fields: {
          name: { type: "string", required: true },
          ntp: { type: "string", required: true, inherit: true },
          tags: { type: "enum", multiple: true, required: true, values: [{ value: "a" }] },
          flag: { type: "boolean", required: true },
          count: { type: "number", required: true, rollup: { sourceType: "Item", sourceField: "n", fn: "sum", whenNoSource: "input" } },
          memo: { type: "string" },
        },
      },
      Item: { fields: { n: { type: "number" } } },
    },
    { year: { type: "number", required: true } },
  );
  const full = { name: "x", ntp: "n", tags: ["a"], flag: false, count: 0 };

  test("未設定・null・空文字・空配列で発生する", () => {
    const ds = validate(model, [node("a", "Device"), node("b", "Device", { name: "", ntp: null, tags: [], flag: null, count: null })], { year: 1 });
    const fields = ["name", "ntp", "tags", "flag", "count"];
    expect(brief(ds)).toEqual(["a", "b"].flatMap((id) => fields.map((f) => ["D11", id, f, "required"])));
    expect(ds[0]).toEqual({
      code: "D11",
      severity: "error",
      message: "name：必須の値が空です",
      at: { node: "a", type: "Device", field: "name" },
      detail: { reason: "required" },
    });
  });

  test("false・0 は空ではない", () => {
    expect(validate(model, [node("a", "Device", full)], { year: 0 })).toEqual([]);
  });

  test("継承した後の実効値で判定する。null の遮断は違反", () => {
    const rest = { name: "x", tags: ["a"], flag: false, count: 0 };
    const site = node("s", "Site", { ntp: "ntp1" });
    expect(validate(model, [site, node("a", "Device", rest, "s")], { year: 1 })).toEqual([]);
    expect(brief(validate(model, [site, node("a", "Device", { ...rest, ntp: null }, "s")], { year: 1 }))).toEqual([["D11", "a", "ntp", "required"]]);
  });

  test("集計の結果が空なら、入力値があっても違反", () => {
    const ds = validate(model, [node("a", "Device", { ...full, count: 5 }), node("i", "Item", {}, "a")], { year: 1 });
    expect(brief(ds)).toEqual([
      ["D17", "a", "count", "ignoredInput"],
      ["D11", "a", "count", "required"],
    ]);
  });

  test("ルートのフィールド", () => {
    expect(brief(validate(model, []))).toEqual([["D11", "Root", "year", "required"]]);
  });
});

describe("D12", () => {
  const unique = (fields: string[], scope: unknown, more: object = {}): object => ({ unique: [{ fields, scope, ...more }] });
  const F = { a: { type: "string" }, b: { type: "string" } };
  const dup = (ds: readonly Diagnostic[]) => ds.map((d) => [d.code, d.at?.node, (d.detail?.["nodes"] as string[]).join("")]);

  test("workbook：親が違っても重複とし、ノードごとに 1 件出す", () => {
    const model = modelOf({ T: { fields: F, ...unique(["a"], "workbook", { message: "重複" }) }, P: { fields: {} } });
    const nodes = [node("p", "P"), node("3", "T", { a: "x" }), node("1", "T", { a: "x" }, "p"), node("2", "T", { a: "y" })];
    const expected = ["1", "3"].map((id) => ({
      code: "D12",
      severity: "error",
      message: "重複",
      at: { node: id, type: "T", field: "a" },
      detail: { reason: "duplicate", index: 0, fields: ["a"], nodes: ["1", "3"] },
    }));
    expect(validate(model, nodes)).toEqual(expected);
    expect(validate(model, [...nodes].reverse())).toEqual(expected);
  });

  test("parent：同じ親の下だけを比べる。ルート直下も 1 つの範囲", () => {
    const model = modelOf({ T: { fields: F, ...unique(["a"], "parent") }, P: { fields: {} } });
    const nodes = [node("p", "P"), node("q", "P"), node("1", "T", { a: "x" }, "p"), node("2", "T", { a: "x" }, "q"), node("3", "T", { a: "x" })];
    expect(validate(model, nodes)).toEqual([]);
    expect(dup(validate(model, [...nodes, node("4", "T", { a: "x" }, "p"), node("5", "T", { a: "x" })]))).toEqual([
      ["D12", "1", "14"],
      ["D12", "3", "35"],
      ["D12", "4", "14"],
      ["D12", "5", "35"],
    ]);
  });

  test("ancestorType：最も近い祖先の下で比べ、祖先がないノードは対象外", () => {
    const model = modelOf({ T: { fields: F, ...unique(["a"], { ancestorType: "S" }) }, S: { fields: {} }, P: { fields: {} } });
    const nodes = [
      node("s", "S"),
      node("u", "S", {}, "s"),
      node("p", "P", {}, "s"),
      node("1", "T", { a: "x" }, "s"),
      node("2", "T", { a: "x" }, "p"),
      node("3", "T", { a: "x" }, "u"),
      node("4", "T", { a: "x" }),
      node("5", "T", { a: "x" }),
    ];
    expect(dup(validate(model, nodes))).toEqual([
      ["D12", "1", "12"],
      ["D12", "2", "12"],
    ]);
  });

  test("ancestorType が自分の型なら、自分は範囲にしない", () => {
    const model = modelOf({ T: { fields: F, ...unique(["a"], { ancestorType: "T" }) } });
    expect(dup(validate(model, [node("1", "T", { a: "x" }), node("2", "T", { a: "x" }, "1"), node("3", "T", { a: "x" }, "1")]))).toEqual([
      ["D12", "2", "23"],
      ["D12", "3", "23"],
    ]);
  });

  test("複数のフィールドの組。空値を含む組は対象外", () => {
    const model = modelOf({ T: { fields: F, ...unique(["a", "b"], "workbook") } });
    const ds = validate(model, [node("1", "T", { a: "x", b: "y" }), node("2", "T", { a: "x", b: "y" }), node("3", "T", { a: "x", b: "z" })]);
    expect(dup(ds)).toEqual([
      ["D12", "1", "12"],
      ["D12", "2", "12"],
    ]);
    expect(ds[0]?.at).toEqual({ node: "1", type: "T" });
    expect(ds[0]?.message).toBe("a・b：値が重複しています（2 件）");
    expect(validate(model, [node("1", "T", { a: "x" }), node("2", "T", { a: "x" }), node("3", "T", { a: "x", b: null }), node("4", "T", { a: "x", b: "" })])).toEqual([]);
    // 区切りの位置だけが違う組は別の値
    expect(validate(model, [node("1", "T", { a: "xy", b: "z" }), node("2", "T", { a: "x", b: "yz" })])).toEqual([]);
  });

  test("型の違うノードとは比べない", () => {
    const model = modelOf({ T: { fields: F, ...unique(["a"], "workbook") }, U: { fields: F } });
    expect(validate(model, [node("1", "T", { a: "x" }), node("2", "U", { a: "x" })])).toEqual([]);
  });

  test("継承・計算した実効値で比べる", () => {
    const model = modelOf({
      P: { fields: { a: { type: "string" } } },
      T: { fields: { a: { type: "string", inherit: true }, up: { type: "string", formula: "UPPER(a)" } }, unique: [{ fields: ["a"], scope: "parent" }, { fields: ["up"], scope: "workbook" }] },
    });
    const ds = validate(model, [node("p", "P", { a: "x" }), node("1", "T", {}, "p"), node("2", "T", { a: "x" }, "p"), node("3", "T", { a: "X" })]);
    expect(ds.map((d) => [d.at?.node, d.at?.field, (d.detail?.["nodes"] as string[]).join("")])).toEqual([
      ["1", "a", "12"],
      ["1", "up", "123"],
      ["2", "a", "12"],
      ["2", "up", "123"],
      ["3", "up", "123"],
    ]);
  });

  test.each<[string, object, Values[string], Values[string], boolean]>([
    ["decimal の桁", { type: "decimal", scale: 2 }, "1.0", "1.00", true],
    ["datetime の同時刻", { type: "datetime" }, "2026-09-16T10:00:00+09:00", "2026-09-16T01:00:00.0Z", true],
    ["format の表記", { type: "string", format: "mac" }, "AA-BB-CC-DD-EE-FF", "aa:bb:cc:dd:ee:ff", true],
    ["複数値の順序", { type: "enum", multiple: true, values: [{ value: "a" }, { value: "b" }] }, ["a", "b"], ["b", "a"], true],
    ["大文字と小文字", { type: "string" }, "a", "A", false],
    ["制約に違反した値（D10）どうし", { type: "number", max: 1 }, 5, 5, true],
    ["型が合わない値（D10）どうし", { type: "number" }, "x", "x", false],
    ["実在しない日付（D10）どうし", { type: "date" }, "2026-02-30", "2026-02-30", false],
    ["空配列どうし", { type: "enum", multiple: true, values: [{ value: "a" }] }, [], [], false],
    ["doc のパス", { type: "doc" }, "docs/a.md", "docs/a.md", true],
  ])("値の比較：%s", (_name, field, a, b, duplicated) => {
    const model = modelOf({ T: { fields: { v: field }, ...unique(["v"], "workbook") } });
    const ds = validate(model, [node("1", "T", { v: a }), node("2", "T", { v: b })]);
    expect(ds.map((d) => d.code)).toEqual(duplicated ? ["D12", "D12"] : []);
  });
});

describe("D13", () => {
  const model = modelOf(
    {
      T: {
        fields: { n: { type: "number" } },
        checks: [
          { id: "small", expr: "n <= root.max", message: "大きすぎます" },
          { id: "even", expr: "MOD(n, 2) = 0", severity: "warning", message: "奇数です" },
        ],
      },
    },
    { max: { type: "number" } },
  );

  test("FALSE なら定義の severity と message で出す", () => {
    expect(validate(model, [node("t", "T", { n: 3 })], { max: 2 })).toEqual([
      { code: "D13", severity: "error", message: "大きすぎます", at: { node: "t", type: "T" }, detail: { reason: "check", check: "small" } },
      { code: "D13", severity: "warning", message: "奇数です", at: { node: "t", type: "T" }, detail: { reason: "check", check: "even" } },
    ]);
  });

  test("TRUE と空では出さない", () => {
    expect(validate(model, [node("t", "T", { n: 2 }), node("u", "T")], { max: 2 })).toEqual([]);
    expect(validate(model, [node("v", "T", { n: 4 })])).toEqual([]);
  });

  test("評価の制限を超えたら E20 とし、D13 にしない", () => {
    const ds = validate(model, [node("t", "T", { n: 3 })], {}, { ...EVAL_LIMITS, maxSteps: 3 });
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatchObject({ code: "E20", at: { node: "t", type: "T" }, detail: { reason: "steps", limit: 3, check: "even" } });
  });
});

describe("D14", () => {
  const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const ref = (target: string[], more: object = {}): object => ({ type: "ref", target, ...more });
  const model = modelOf(
    {
      A: { fields: { one: ref(["A"]), many: ref(["A"], { multiple: true }) } },
      B: { fields: { one: ref(["B"], { inherit: { fromType: "A" } }) } },
      C: { fields: { one: ref(["A", "B"], { inherit: { fromType: "A" } }) } },
    },
    { top: ref(["A"]) },
  );

  test("参照先がない・型が合わない", () => {
    const ds = validate(model, [node(id(1), "A", { one: id(9), many: [id(1), id(8), id(2), id(7)] }), node(id(2), "C")], { top: id(2) });
    expect(ds).toEqual([
      { code: "D14", severity: "error", message: "one：参照先のノードがありません", at: { node: id(1), type: "A", field: "one" }, detail: { reason: "refMissing", refs: [id(9)] } },
      { code: "D14", severity: "error", message: "many：参照先のノードがありません", at: { node: id(1), type: "A", field: "many" }, detail: { reason: "refMissing", refs: [id(7), id(8)] } },
      { code: "D14", severity: "error", message: "many：参照先の型が target に含まれていません", at: { node: id(1), type: "A", field: "many" }, detail: { reason: "refType", refs: [id(2)] } },
      { code: "D14", severity: "error", message: "top：参照先の型が target に含まれていません", at: { type: "Root", field: "top" }, detail: { reason: "refType", refs: [id(2)] } },
    ]);
  });

  test("正しい参照・空・UUID の形式でない値（D10）には出さない", () => {
    expect(validate(model, [node(id(1), "A", { one: id(1), many: [id(1), id(2)] }), node(id(2), "A", { one: null, many: [] }), node(id(3), "A", { one: "x" })])).toEqual([]);
  });

  test("継承した参照は、出どころで違反していれば継承した側に出さない", () => {
    const nodes = [node(id(1), "A", { one: id(9) }), node(id(2), "B", {}, id(1)), node(id(3), "C", {}, id(1))];
    expect(brief(validate(model, nodes))).toEqual([["D14", id(1), "one", "refMissing"]]);
  });

  test("継承した側の target にだけ合わなければ、継承した側に出す", () => {
    const nodes = [node(id(1), "A", { one: id(1) }), node(id(2), "B", {}, id(1)), node(id(3), "C", {}, id(1))];
    expect(brief(validate(model, nodes))).toEqual([["D14", id(2), "one", "refType"]]);
  });

  test("D25 も含める", () => {
    const m = modelOf({ T: { fields: { next: ref(["T"], { acyclic: true }), free: ref(["T"]) } } });
    const nodes = [node(id(1), "T", { next: id(2), free: id(1) }), node(id(2), "T", { next: id(1) })];
    expect(brief(validate(m, nodes))).toEqual([
      ["D25", id(1), "next", "refCycle"],
      ["D25", id(2), "next", "refCycle"],
    ]);
    expect(validate(m, [node(id(1), "T", { next: id(2) }), node(id(2), "T")])).toEqual([]);
  });
});

describe("壊れたデータと全体", () => {
  const model = modelOf({
    S: { fields: { a: { type: "string" } } },
    T: {
      fields: { a: { type: "string", maxLength: 1, required: true, inherit: true } },
      unique: [{ fields: ["a"], scope: { ancestorType: "S" } }],
      checks: [{ id: "c", expr: "a = \"x\"", message: "x ではありません" }],
    },
  });

  test("親子の循環（D05）・親の不在（D04）・未知の型（D03）でも止まる", () => {
    const nodes = [node("1", "T", {}, "2"), node("2", "T", {}, "1"), node("3", "T", { a: "x" }, "none"), node("4", "T", { a: "x" }, "4"), node("5", "Unknown", { a: "yy" })];
    expect(brief(validate(model, nodes))).toEqual([
      ["D11", "1", "a", "required"],
      ["D11", "2", "a", "required"],
    ]);
  });

  test("深い継承でも止まらず、違反は最初の 1 件だけ", () => {
    const nodes = [node("0000", "S", { a: "xx" })];
    for (let i = 1; i <= 300; i++) nodes.push(node(String(i).padStart(4, "0"), "T", {}, String(i - 1).padStart(4, "0")));
    expect(brief(validate(model, nodes).filter((d) => d.code === "D10"))).toEqual([["D10", "0001", "a", "maxLength"]]);
  });

  test("孤立サロゲートの D10 は読み込み時に 1 件だけ出し、ここでは重ねない", () => {
    const schema = { specVersion: "0.1", schemaVersion: 1, root: { children: many("T") }, types: { T: { fields: { s: { type: "string" } } } } };
    const manifest = { specVersion: "0.1", schema: "schema.json", data: "data.jsonl", views: [], docsDir: "docs", dataSchemaVersion: 1 };
    const load = (text: string) => {
      const record = `{"id":"00000000-0000-4000-8000-000000000001","type":"T","parent":null,"order":"a0","values":{"s":"${text}"}}\n`;
      const r = loadWorkbook({ "workbook.json": JSON.stringify(manifest), "schema.json": JSON.stringify(schema), "data.jsonl": record });
      if (!r.ok || r.value.schema === undefined) throw new Error("読み込めない");
      return [...r.value.diagnostics, ...validate(r.value.schema, r.value.nodes)].filter((d) => d.code.startsWith("D1"));
    };
    expect(load("\\ud83d").map((d) => [d.code, d.detail?.["reason"]])).toEqual([["D10", "loneSurrogate"]]);
    expect(load("\\ud83d\\ude00")).toEqual([]);
  });
});

describe("サンプル", () => {
  const load = (name: string) => {
    const prefix = `../../../examples/${name}/`;
    const parts = Object.fromEntries(Object.entries(exampleFiles).filter(([p]) => p.startsWith(prefix)).map(([p, t]) => [p.slice(prefix.length), t]));
    const r = loadWorkbook(parts);
    if (!r.ok || r.value.schema === undefined) throw new Error(`${name} を読み込めない`);
    return { model: r.value.schema, nodes: r.value.nodes, params: r.value.manifest.params as Values };
  };

  test.each(["param-sheet", "budget"])("%s に error はない", (name) => {
    const { model, nodes, params } = load(name);
    expect(nodes.length).toBeGreaterThan(0);
    expect(validate(model, nodes, params).filter((d) => d.severity === "error")).toEqual([]);
  });

  test("wbs の error は、例として入れてある dateOrder の違反だけ", () => {
    const { model, nodes, params } = load("wbs");
    const errors = validate(model, nodes, params).filter((d) => d.severity === "error");
    expect(errors.map((d) => [d.code, d.at?.node, d.detail?.["check"]])).toEqual([["D13", "33a23808-a104-44b1-a542-ff5d4a073f8e", "dateOrder"]]);
  });

  test("param-sheet を壊すと D11・D12・D13・D14 が出る", () => {
    const { model, nodes, params } = load("param-sheet");
    const [first, second] = nodes.filter((n) => n.type === "Device");
    const port = nodes.find((n) => n.type === "Interface");
    if (first === undefined || second === undefined || port === undefined) throw new Error("サンプルの構成が違う");
    const broken = nodes.map((n): InstanceNode => {
      if (n.id === first.id) return { ...n, values: { ...n.values, mgmtIp: "203.0.113.1" } };
      if (n.id === second.id) return { ...n, values: { ...n.values, mgmtIp: "203.0.113.1", hostname: null } };
      if (n.id === port.id) return { ...n, values: { ...n.values, uplink: "00000000-0000-4000-8000-000000000000" } };
      return n;
    });
    const codes = new Set(validate(model, broken, params).map((d) => d.code));
    expect([...codes]).toEqual(["D11", "D12", "D13", "D14"]);
  });
});
