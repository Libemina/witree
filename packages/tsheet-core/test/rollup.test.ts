import { describe, expect, test } from "vitest";
import type { Values } from "../src/api.ts";
import { hasSchemaError, loadSchema, type SchemaModel } from "../src/index.ts";
import { createEvaluator, createInstance, computedDiagnostics, type EvalLimits, type Evaluator, type EvaluatorOptions, type InstanceNode } from "../src/eval/index.ts";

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

// 検査用のスキーマ。
//  Root：grand（Item.n の全子孫の和）、子に Group
//  Group → Item（直下）、Group → Box → Item（別の型を挟んだ子孫）
//  Group のフィールドで fn・depth・where・whenNoSource を一通り試す。
const ITEM_RULE = { sourceType: "Item" };
const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: {
    fields: {
      grand: { type: "number", rollup: { ...ITEM_RULE, sourceField: "n", fn: "sum", depth: "descendants" } },
    },
    children: { Group: { cardinality: "many" } },
  },
  types: {
    Group: {
      fields: {
        name: { type: "string" },
        sumN: { type: "number", rollup: { ...ITEM_RULE, sourceField: "n", fn: "sum" } },
        sumD: { type: "decimal", scale: 2, rollup: { ...ITEM_RULE, sourceField: "d", fn: "sum" } },
        cnt: { type: "number", rollup: { ...ITEM_RULE, fn: "count" } },
        cntDesc: { type: "number", rollup: { ...ITEM_RULE, fn: "count", depth: "descendants" } },
        sumDesc: { type: "number", rollup: { ...ITEM_RULE, sourceField: "n", fn: "sum", depth: "descendants" } },
        distinctTag: { type: "number", rollup: { ...ITEM_RULE, sourceField: "tag", fn: "countDistinct" } },
        distinctTags: { type: "number", rollup: { ...ITEM_RULE, sourceField: "tags", fn: "countDistinct" } },
        distinctD: { type: "number", rollup: { ...ITEM_RULE, sourceField: "d", fn: "countDistinct" } },
        distinctDt: { type: "number", rollup: { ...ITEM_RULE, sourceField: "dt", fn: "countDistinct" } },
        minN: { type: "number", rollup: { ...ITEM_RULE, sourceField: "n", fn: "min" } },
        maxN: { type: "number", rollup: { ...ITEM_RULE, sourceField: "n", fn: "max" } },
        minD: { type: "decimal", scale: 2, rollup: { ...ITEM_RULE, sourceField: "d", fn: "min" } },
        maxD: { type: "decimal", scale: 2, rollup: { ...ITEM_RULE, sourceField: "d", fn: "max" } },
        minDate: { type: "date", rollup: { ...ITEM_RULE, sourceField: "day", fn: "min" } },
        maxDate: { type: "date", rollup: { ...ITEM_RULE, sourceField: "day", fn: "max" } },
        minDt: { type: "datetime", rollup: { ...ITEM_RULE, sourceField: "dt", fn: "min" } },
        maxDt: { type: "datetime", rollup: { ...ITEM_RULE, sourceField: "dt", fn: "max" } },
        avgN: { type: "number", rollup: { ...ITEM_RULE, sourceField: "n", fn: "avg" } },
        avgD: { type: "decimal", scale: 1, rollup: { ...ITEM_RULE, sourceField: "d", fn: "avg" } },
        wavgN: { type: "number", rollup: { ...ITEM_RULE, sourceField: "n", fn: "wavg", weight: "w" } },
        wavgD: { type: "decimal", scale: 2, rollup: { ...ITEM_RULE, sourceField: "d", fn: "wavg", weight: "wd" } },
        wavgDN: { type: "decimal", scale: 2, rollup: { ...ITEM_RULE, sourceField: "d", fn: "wavg", weight: "w" } },
        anyB: { type: "boolean", rollup: { ...ITEM_RULE, sourceField: "b", fn: "any" } },
        allB: { type: "boolean", rollup: { ...ITEM_RULE, sourceField: "b", fn: "all" } },
        sumFlagged: { type: "number", rollup: { ...ITEM_RULE, sourceField: "n", fn: "sum", where: "flag" } },
        cntFlagged: { type: "number", rollup: { ...ITEM_RULE, fn: "count", where: "flag" } },
        cntPositive: { type: "number", rollup: { ...ITEM_RULE, fn: "count", where: "n > 0" } },
        cntInA: { type: "number", rollup: { ...ITEM_RULE, fn: "count", depth: "descendants", where: 'parent.name = "A"' } },
        zeroN: { type: "number", rollup: { ...ITEM_RULE, sourceField: "n", fn: "sum", whenNoSource: "zero" } },
        zeroD: { type: "decimal", scale: 2, rollup: { ...ITEM_RULE, sourceField: "d", fn: "sum", whenNoSource: "zero" } },
        inputN: { type: "number", rollup: { ...ITEM_RULE, sourceField: "n", fn: "sum", whenNoSource: "input" } },
      },
      children: { Item: { cardinality: "many" }, Box: { cardinality: "many" } },
    },
    Box: {
      fields: { name: { type: "string" } },
      children: { Item: { cardinality: "many" } },
    },
    Item: {
      fields: {
        n: { type: "number" },
        d: { type: "decimal", scale: 3 },
        w: { type: "number" },
        wd: { type: "decimal", scale: 1 },
        tag: { type: "string" },
        tags: { type: "enum", multiple: true, values: [{ value: "x" }, { value: "y" }, { value: "z" }] },
        day: { type: "date" },
        dt: { type: "datetime" },
        b: { type: "boolean" },
        flag: { type: "boolean" },
      },
    },
  },
};

const MODEL = loadModel(SCHEMA);

const node = (id: string, type: string, parent: string | null, values: Values = {}, order?: string): InstanceNode =>
  order === undefined ? { id, type, parent, values } : { id, type, parent, values, order };

function evaluatorOf(nodes: InstanceNode[], opts: EvaluatorOptions = {}, model: SchemaModel = MODEL, params: Values = {}): Evaluator {
  return createEvaluator(model, createInstance(nodes, params), opts);
}

/** グループ g の直下に Item を並べる（order は a, b, c …）。 */
function groupWith(items: Values[], group: Values = {}): Evaluator {
  return evaluatorOf([node("g", "Group", null, group), ...items.map((v, i) => node(`i${String(i)}`, "Item", "g", v, String.fromCharCode(97 + i)))]);
}

const value = (ev: Evaluator, field: string, id = "g") => ev.effective(id, field)?.value;

describe("rollup：fn", () => {
  test("sum は空値を無視して合計する（number・decimal）", () => {
    const ev = groupWith([{ n: 1, d: "1.500" }, { n: 2.5 }, { d: "2.250" }, {}]);
    expect(ev.effective("g", "sumN")).toEqual({ value: 3.5, source: "rollup" });
    expect(ev.effective("g", "sumD")).toEqual({ value: "3.75", source: "rollup" });
  });

  test("decimal の sum は正確に足してから、フィールドの scale に 1 回だけ四捨五入する", () => {
    // 1.004 + 1.001 = 2.005 → 2.01（先にそれぞれを丸めると 1.00 + 1.00 = 2.00 になる）
    expect(value(groupWith([{ d: "1.004" }, { d: "1.001" }]), "sumD")).toBe("2.01");
    expect(value(groupWith([{ d: "-1.004" }, { d: "-1.001" }]), "sumD")).toBe("-2.01");
  });

  test("count は対象ノードの数（値の有無を問わない）", () => {
    expect(ev3().effective("g", "cnt")).toEqual({ value: 3, source: "rollup" });
    function ev3(): Evaluator {
      return groupWith([{}, { n: 1 }, { n: null }]);
    }
  });

  test("countDistinct は空でない値の異なり数", () => {
    const ev = groupWith([{ tag: "a" }, { tag: "b" }, { tag: "a" }, { tag: null }, {}]);
    expect(value(ev, "distinctTag")).toBe(2);
    expect(value(groupWith([{}, { tag: null }]), "distinctTag")).toBe(0);
  });

  test("countDistinct は multiple の enum を要素ごとに数える", () => {
    const ev = groupWith([{ tags: ["x", "y"] }, { tags: ["y"] }, { tags: [] }, { tags: ["x"] }]);
    expect(value(ev, "distinctTags")).toBe(2);
    expect(value(groupWith([{ tags: ["x", "y"] }, { tags: ["z"] }]), "distinctTags")).toBe(3);
  });

  test("countDistinct の等値は比較演算子と同じ（decimal は値、datetime は UTC 換算）", () => {
    expect(value(groupWith([{ d: "1.000" }, { d: "1" }, { d: "1.0" }, { d: "2" }]), "distinctD")).toBe(2);
    expect(value(groupWith([{ dt: "2026-01-01T00:00:00Z" }, { dt: "2026-01-01T09:00:00+09:00" }, { dt: "2026-01-01T00:00:00.000Z" }]), "distinctDt")).toBe(1);
    expect(value(groupWith([{ dt: "2026-01-01T00:00:00Z" }, { dt: "2026-01-01T00:00:01Z" }]), "distinctDt")).toBe(2);
  });

  test("min / max（number・decimal）", () => {
    const ev = groupWith([{ n: 3, d: "1.250" }, { n: -1, d: "-0.5" }, {}, { n: 10, d: "10" }]);
    expect(value(ev, "minN")).toBe(-1);
    expect(value(ev, "maxN")).toBe(10);
    expect(value(ev, "minD")).toBe("-0.50");
    expect(value(ev, "maxD")).toBe("10.00");
  });

  test("min / max の decimal は、対象の桁がフィールドより細かければ四捨五入する", () => {
    expect(value(groupWith([{ d: "1.235" }, { d: "0.5" }]), "maxD")).toBe("1.24");
  });

  test("min / max（date・datetime。datetime は UTC 換算で比べ、値は元の表記）", () => {
    const ev = groupWith([
      { day: "2026-03-01", dt: "2026-01-01T01:00:00Z" },
      { day: "2025-12-31", dt: "2026-01-01T09:30:00+09:00" },
      { day: "2026-02-28", dt: "2026-01-01T00:00:00-05:00" },
    ]);
    expect(value(ev, "minDate")).toBe("2025-12-31");
    expect(value(ev, "maxDate")).toBe("2026-03-01");
    expect(value(ev, "minDt")).toBe("2026-01-01T09:30:00+09:00"); // 00:30Z
    expect(value(ev, "maxDt")).toBe("2026-01-01T00:00:00-05:00"); // 05:00Z
  });

  test("min / max の同順位は集計順で最初の値", () => {
    const ev = groupWith([{ dt: "2026-01-01T09:00:00+09:00" }, { dt: "2026-01-01T00:00:00Z" }]);
    expect(value(ev, "minDt")).toBe("2026-01-01T09:00:00+09:00");
    expect(value(ev, "maxDt")).toBe("2026-01-01T09:00:00+09:00");
  });

  test("保存形式に合わない値（D10）は空として無視する", () => {
    const ev = groupWith([{ dt: "2026-01-01" }, { dt: "2026-01-02T00:00:00Z" }, { day: "2026-13-01" }, { day: "2026-01-05" }, { d: "abc" }, { d: "1" }]);
    expect(value(ev, "minDt")).toBe("2026-01-02T00:00:00Z");
    expect(value(ev, "minDate")).toBe("2026-01-05");
    expect(value(ev, "sumD")).toBe("1.00");
  });

  test("avg（number は IEEE、decimal はフィールドの scale に half-up。負数は 0 から遠い方）", () => {
    expect(value(groupWith([{ n: 1 }, { n: 2 }, {}]), "avgN")).toBe(1.5);
    expect(value(groupWith([{ d: "0.1" }, { d: "0.2" }]), "avgD")).toBe("0.2"); // 0.15 → 0.2
    expect(value(groupWith([{ d: "-0.1" }, { d: "-0.2" }]), "avgD")).toBe("-0.2"); // -0.15 → -0.2
    expect(value(groupWith([{ d: "1" }, { d: "1.04" }]), "avgD")).toBe("1.0"); // 1.02 → 1.0
  });

  test("wavg は値と重みの両方が空でないノードだけを使う", () => {
    const ev = groupWith([{ n: 10, w: 1 }, { n: 20, w: 3 }, { n: 100 }, { w: 5 }, { n: 1000, w: null }]);
    expect(value(ev, "wavgN")).toBe(17.5); // (10 + 60) / 4
  });

  test("wavg は重みの合計が 0 なら空", () => {
    expect(groupWith([{ n: 10, w: 0 }, { n: 20, w: 0 }]).effective("g", "wavgN")).toEqual({ value: null, source: "empty" });
    expect(groupWith([{ n: 10, w: 1 }, { n: 20, w: -1 }]).effective("g", "wavgN")).toEqual({ value: null, source: "empty" });
    expect(value(groupWith([{ d: "1", wd: "0" }]), "wavgD")).toBeNull();
  });

  test("wavg（decimal）はフィールドの scale に四捨五入する", () => {
    // (1×1 + 2×2) / 3 = 1.666… → 1.67
    expect(value(groupWith([{ d: "1", wd: "1" }, { d: "2", wd: "2" }]), "wavgD")).toBe("1.67");
  });

  test("wavg で値が decimal・重みが number なら decimal で計算する", () => {
    // (0.1×0.1 + 0.2×0.2) / 0.3 = 0.1666… → 0.17（number で計算すると誤差が混じる）
    expect(value(groupWith([{ d: "0.1", w: 0.1 }, { d: "0.2", w: 0.2 }]), "wavgDN")).toBe("0.17");
    expect(value(groupWith([{ d: "2", w: 1e-7 }, { d: "4", w: 3e-7 }]), "wavgDN")).toBe("3.50");
  });

  test("any / all", () => {
    const mixed = groupWith([{ b: true }, { b: false }, {}]);
    expect(value(mixed, "anyB")).toBe(true);
    expect(value(mixed, "allB")).toBe(false);
    const allTrue = groupWith([{ b: true }, { b: true }, { b: null }]);
    expect(value(allTrue, "anyB")).toBe(true);
    expect(value(allTrue, "allB")).toBe(true);
    const allFalse = groupWith([{ b: false }]);
    expect(value(allFalse, "anyB")).toBe(false);
    expect(value(allFalse, "allB")).toBe(false);
  });

  test("対象ノードがあってもすべて空値なら、count を除いて空（source は empty）", () => {
    const ev = groupWith([{}, { n: null, d: null, b: null, day: null }]);
    for (const field of ["sumN", "sumD", "minN", "maxD", "minDate", "avgN", "avgD", "wavgN", "anyB", "allB", "zeroN", "zeroD"]) {
      expect(ev.effective("g", field), field).toEqual({ value: null, source: "empty" });
    }
    expect(value(ev, "cnt")).toBe(2);
    expect(value(ev, "distinctTag")).toBe(0);
  });
});

describe("rollup：depth", () => {
  const nodes = [
    node("g", "Group", null),
    node("i1", "Item", "g", { n: 1 }, "a"),
    node("box", "Box", "g", {}, "b"),
    node("i2", "Item", "box", { n: 10 }, "a"),
    node("i3", "Item", "box", { n: 100 }, "b"),
  ];

  test("children は直下の子だけ", () => {
    const ev = evaluatorOf(nodes);
    expect(value(ev, "cnt")).toBe(1);
    expect(value(ev, "sumN")).toBe(1);
  });

  test("descendants は途中に別の型を挟んだ子孫も含む", () => {
    const ev = evaluatorOf(nodes);
    expect(value(ev, "cntDesc")).toBe(3);
    expect(value(ev, "sumDesc")).toBe(111);
  });

  test("ルートの rollup はワークブック全体（ルートの全子孫）を集計する", () => {
    const ev = evaluatorOf([...nodes, node("g2", "Group", null), node("i4", "Item", "g2", { n: 1000 })]);
    expect(ev.param("grand")).toEqual({ value: 1111, source: "rollup" });
    expect(evaluatorOf([]).param("grand")).toEqual({ value: null, source: "empty" });
  });

  test("親子が循環している（D05）場合も止まる", () => {
    const ev = evaluatorOf([node("g", "Group", "i1"), node("i1", "Item", "g", { n: 1 })]);
    expect(value(ev, "cntDesc")).toBe(1);
  });

  test("集計順は兄弟の (order, id) 順の深さ優先で、入力の行順に依存しない", () => {
    const items = [node("i1", "Item", "g", { n: 0.1 }, "a"), node("i2", "Item", "g", { n: 0.2 }, "b"), node("i3", "Item", "g", { n: 0.3 }, "c")];
    const forward = evaluatorOf([node("g", "Group", null), ...items]);
    const reversed = evaluatorOf([...items].reverse().concat(node("g", "Group", null)));
    expect(value(forward, "sumN")).toBe(0.1 + 0.2 + 0.3);
    expect(value(reversed, "sumN")).toBe(0.1 + 0.2 + 0.3);
    // order を逆にすると足す順が変わる（IEEE 754 では結果が異なる）
    const reordered = evaluatorOf([
      node("g", "Group", null),
      node("i1", "Item", "g", { n: 0.1 }, "c"),
      node("i2", "Item", "g", { n: 0.2 }, "b"),
      node("i3", "Item", "g", { n: 0.3 }, "a"),
    ]);
    expect(value(reordered, "sumN")).toBe(0.3 + 0.2 + 0.1);
  });
});

describe("rollup：where", () => {
  test("where が true のノードだけを集計する（空・false は除く）", () => {
    const ev = groupWith([{ n: 1, flag: true }, { n: 10, flag: false }, { n: 100 }, { n: 1000, flag: true }]);
    expect(value(ev, "sumFlagged")).toBe(1001);
    expect(value(ev, "cntFlagged")).toBe(2);
  });

  test("where の parent.x は対象ノードの親を指す", () => {
    const ev = evaluatorOf([
      node("g", "Group", null, { name: "A" }),
      node("i1", "Item", "g"),
      node("box", "Box", "g", { name: "B" }),
      node("i2", "Item", "box"),
      node("box2", "Box", "g", { name: "A" }),
      node("i3", "Item", "box2"),
    ]);
    expect(value(ev, "cntInA")).toBe(2); // i1（親 g）と i3（親 box2）
  });

  test("件数は where の前に数える：全件除外されても whenNoSource は使わない", () => {
    const ev = groupWith([{ n: 1, flag: false }], {});
    expect(ev.effective("g", "cntFlagged")).toEqual({ value: 0, source: "rollup" });
    expect(ev.effective("g", "sumFlagged")).toEqual({ value: null, source: "empty" });
  });

  test("where の評価は対象ノード 1 件ごとに制限を数える（ノード数が多くても E20 にならない）", () => {
    const items = Array.from({ length: 50 }, (_, i) => node(`i${String(i)}`, "Item", "g", { n: i }, `a${String(i).padStart(2, "0")}`));
    const nodes = [node("g", "Group", null), ...items];
    const limits: EvalLimits = { maxSteps: 3, maxStringLength: 100 }; // "n > 0" は 3 ステップ
    const ev = evaluatorOf(nodes, { limits });
    expect(ev.effective("g", "cntPositive")).toEqual({ value: 49, source: "rollup" });
    expect(computedDiagnostics(MODEL, nodes, ev, limits).filter((d) => d.code === "E20")).toEqual([]);
  });

  test("where の評価が制限を超えたら、集計結果全体を空にして E20", () => {
    const nodes = [node("g", "Group", null), node("i1", "Item", "g", { n: 1 })];
    const limits: EvalLimits = { maxSteps: 2, maxStringLength: 100 };
    const ev = evaluatorOf(nodes, { limits });
    expect(ev.effective("g", "cntPositive")).toEqual({ value: null, source: "empty", limit: "steps" });
    expect(value(ev, "cnt")).toBe(1); // where の無い集計は影響を受けない
    expect(computedDiagnostics(MODEL, nodes, ev, limits).filter((d) => d.code === "E20")).toEqual([
      {
        code: "E20",
        severity: "error",
        message: "式の評価が演算ステップ数の上限を超えたため、結果を空にしました",
        at: { node: "g", type: "Group", field: "cntPositive" },
        detail: { reason: "steps", limit: 2 },
      },
      {
        code: "E20",
        severity: "error",
        message: "式の評価が演算ステップ数の上限を超えたため、結果を空にしました",
        at: { node: "g", type: "Group", field: "cntInA" }, // parent.name = "A" も 3 ステップ
        detail: { reason: "steps", limit: 2 },
      },
    ]);
  });

  test("where で TODAY() を使える（評価器に渡した clock）", () => {
    const model = loadModel({
      specVersion: "0.1",
      schemaVersion: 1,
      root: { children: { G: { cardinality: "many" } } },
      types: {
        G: { fields: { due: { type: "number", rollup: { sourceType: "T", fn: "count", where: "day < TODAY()" } } }, children: { T: { cardinality: "many" } } },
        T: { fields: { day: { type: "date" } } },
      },
    });
    const nodes = [node("g", "G", null), node("t1", "T", "g", { day: "2026-12-01" }), node("t2", "T", "g", { day: "2026-12-31" })];
    expect(evaluatorOf(nodes, { clock: { today: "2026-12-13", now: null } }, model).effective("g", "due")?.value).toBe(1);
    expect(evaluatorOf(nodes, {}, model).effective("g", "due")?.value).toBe(0); // 今日が無ければ比較は空
  });
});

describe("rollup：whenNoSource", () => {
  const empty = evaluatorOf([node("g", "Group", null, { inputN: 7, sumN: 99 }), node("b", "Box", "g")]);

  test("empty（count 以外の既定）は空", () => {
    expect(empty.effective("g", "sumN")).toEqual({ value: null, source: "empty" }); // 保存値は使わない
    expect(empty.effective("g", "sumD")).toEqual({ value: null, source: "empty" });
  });

  test("zero は 0（count の既定、decimal はフィールドの scale）", () => {
    expect(empty.effective("g", "cnt")).toEqual({ value: 0, source: "rollup" });
    expect(empty.effective("g", "zeroN")).toEqual({ value: 0, source: "rollup" });
    expect(empty.effective("g", "zeroD")).toEqual({ value: "0.00", source: "rollup" });
  });

  test("input は入力値を採用する（default-input）。入力値が無い・null なら空", () => {
    expect(empty.effective("g", "inputN")).toEqual({ value: 7, source: "default-input" });
    expect(evaluatorOf([node("g", "Group", null)]).effective("g", "inputN")).toEqual({ value: null, source: "empty" });
    expect(evaluatorOf([node("g", "Group", null, { inputN: null })]).effective("g", "inputN")).toEqual({ value: null, source: "empty" });
  });

  test("input：対象ノードがあれば入力値を無視して集計する（ignoredInput）", () => {
    const ev = evaluatorOf([node("g", "Group", null, { inputN: 7 }), node("i1", "Item", "g", { n: 2 })]);
    expect(ev.effective("g", "inputN")).toEqual({ value: 2, source: "rollup", ignoredInput: true });
  });

  test("input：対象ノードがすべて空値なら空（入力値には戻らない）", () => {
    const ev = evaluatorOf([node("g", "Group", null, { inputN: 7 }), node("i1", "Item", "g")]);
    expect(ev.effective("g", "inputN")).toEqual({ value: null, source: "empty", ignoredInput: true });
  });
});

describe("rollup：D17", () => {
  const d17 = (nodes: InstanceNode[]) => computedDiagnostics(MODEL, nodes, evaluatorOf(nodes)).filter((d) => d.code === "D17");

  test("対象ノードがあり、入力値がある", () => {
    expect(d17([node("g", "Group", null, { inputN: 7 }), node("i1", "Item", "g", { n: 2 })])).toEqual([
      {
        code: "D17",
        severity: "info",
        message: "集計の対象があるため、入力値は無視されています",
        at: { node: "g", type: "Group", field: "inputN" },
        detail: { reason: "ignoredInput" },
      },
    ]);
  });

  test("出ない：対象ノードが無い・入力値が無い・入力値が null・input 以外", () => {
    expect(d17([node("g", "Group", null, { inputN: 7 })])).toEqual([]);
    expect(d17([node("g", "Group", null), node("i1", "Item", "g", { n: 2 })])).toEqual([]);
    expect(d17([node("g", "Group", null, { inputN: null }), node("i1", "Item", "g", { n: 2 })])).toEqual([]);
    expect(d17([node("g", "Group", null, { sumN: 5, zeroN: 5 }), node("i1", "Item", "g", { n: 2 })])).toEqual([]);
  });

  test("where で全件除外されても、対象ノードがあれば D17", () => {
    const model = loadModel({
      specVersion: "0.1",
      schemaVersion: 1,
      root: { children: { G: { cardinality: "many" } } },
      types: {
        G: { fields: { v: { type: "number", rollup: { sourceType: "T", sourceField: "n", fn: "sum", where: "n > 100", whenNoSource: "input" } } }, children: { T: { cardinality: "many" } } },
        T: { fields: { n: { type: "number" } } },
      },
    });
    const nodes = [node("g", "G", null, { v: 5 }), node("t", "T", "g", { n: 1 })];
    expect(computedDiagnostics(model, nodes, evaluatorOf(nodes, {}, model)).map((d) => d.code)).toEqual(["D17"]);
  });
});

describe("rollup：自己集計の多段計算", () => {
  // Task.effort は子の Task.effort の和（末端は入力）、progress は effort を重みにした加重平均。
  const model = loadModel({
    specVersion: "0.1",
    schemaVersion: 1,
    root: { children: { Task: { cardinality: "many" } } },
    types: {
      Task: {
        fields: {
          effort: { type: "number", rollup: { sourceType: "Task", sourceField: "effort", fn: "sum", whenNoSource: "input" } },
          progress: { type: "number", rollup: { sourceType: "Task", sourceField: "progress", fn: "wavg", weight: "effort", whenNoSource: "input" } },
        },
        children: { Task: { cardinality: "many" } },
      },
    },
  });

  test("末端の入力値 → 中間 → 上位の順に集計する", () => {
    const nodes = [
      node("top", "Task", null, { effort: 999 }),
      node("mid", "Task", "top", {}, "a"),
      node("leaf1", "Task", "mid", { effort: 2, progress: 100 }, "a"),
      node("leaf2", "Task", "mid", { effort: 6, progress: 50 }, "b"),
      node("leaf3", "Task", "top", { effort: 4, progress: 0 }, "b"),
    ];
    const ev = evaluatorOf(nodes, {}, model);
    expect(ev.effective("leaf1", "effort")).toEqual({ value: 2, source: "default-input" });
    expect(ev.effective("mid", "effort")).toEqual({ value: 8, source: "rollup" });
    expect(ev.effective("top", "effort")).toEqual({ value: 12, source: "rollup", ignoredInput: true });
    expect(ev.effective("mid", "progress")?.value).toBe(62.5); // (200 + 300) / 8
    expect(ev.effective("top", "progress")?.value).toBe(500 / 12); // (62.5×8 + 0×4) / 12：重みは集計結果の effort
  });
});

describe("rollup：サンプル", () => {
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
    return { model, records, ev, find };
  }

  test("param-sheet：Device.vlanTotal は tky01-core01 が 2、tky01-acc01 が 3（本体仕様 §14.1）", () => {
    const { ev, find } = loadExample("param-sheet");
    expect(ev.effective(find("Device", "hostname", "tky01-core01").id, "vlanTotal")).toEqual({ value: 2, source: "rollup" });
    expect(ev.effective(find("Device", "hostname", "tky01-acc01").id, "vlanTotal")).toEqual({ value: 3, source: "rollup" });
  });

  test("budget：区分・勘定科目の年間合計と全体合計", () => {
    const { ev, find } = loadExample("budget");
    // data.jsonl の金額から手で計算した値。
    //  資産：ソフトウェア 120,000 + 450,000、工具器具備品 380,000 + 220,000
    //  費用：通信費 42,000 × 12、保守料 960,000、消耗品費 15,000 + 8,000 + 22,000 + 9,000 + 31,000 + 12,000
    expect(ev.effective(find("Category", "name", "資産").id, "total")).toEqual({ value: "1170000", source: "rollup" });
    expect(ev.effective(find("Category", "name", "費用").id, "total")).toEqual({ value: "1561000", source: "rollup" });
    expect(ev.param("grandTotal")).toEqual({ value: "2731000", source: "rollup" });
    const account = (code: string, field: string) => ev.effective(find("Account", "code", code).id, field)?.value;
    expect(account("1501", "total")).toBe("570000");
    expect(account("1502", "total")).toBe("600000");
    expect(account("6201", "total")).toBe("504000");
    expect(account("6305", "total")).toBe("960000");
    expect(account("6410", "total")).toBe("97000");
    expect(account("6201", "months")).toBe(12); // 金額 0 の月も「空でない」ので数える
    expect(account("6410", "months")).toBe(6);
  });

  test("wbs：工数・期間・進捗が下から積み上がる", () => {
    const { ev, find } = loadExample("wbs");
    const task = (name: string, field: string) => ev.effective(find("Task", "name", name).id, field);
    expect(task("要件定義", "effort")).toEqual({ value: 15, source: "rollup" });
    expect(task("要件定義", "start")?.value).toBe("2026-10-01");
    expect(task("要件定義", "end")?.value).toBe("2026-10-21");
    expect(task("要件定義", "progress")?.value).toBe((5 * 100 + 8 * 100 + 2 * 50) / 15);
    expect(task("基本設計", "effort")?.value).toBe(15);
    expect(task("基本設計", "progress")?.value).toBe(36);
    expect(task("設計", "effort")?.value).toBe(22.5);
    expect(task("設計", "progress")?.value).toBe(24); // (36×15 + 0×7.5) / 22.5
    expect(task("リリース", "effort")).toEqual({ value: 1, source: "default-input" });
  });

  test("サンプルに D10・D17・E20 は無い（formula を含む）", () => {
    for (const name of ["param-sheet", "budget", "wbs"]) {
      const { model, records, ev } = loadExample(name);
      expect(computedDiagnostics(model, records, ev), name).toEqual([]);
    }
  });
});
