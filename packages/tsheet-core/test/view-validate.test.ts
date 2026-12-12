import { describe, expect, test } from "vitest";
import { loadSchema, validateViews, type Diagnostic, type SchemaModel, type ValidateViewsInput } from "../src/index.ts";

// 検査用のスキーマ。
//  - Root：fiscalYear（number）・rootNote（doc）。子に Site
//  - Site：name（string）・region（string）・budget（decimal）・notes（doc）。子に Device と Plan
//  - Device：name（string）・region（number。Site と型が違う）・各フィールド型。子に Entry
//  - Plan：name（string）・code（string）。子に Entry
//  - Entry：crosstab の sourceType 用（period・day・amount・qty・memo・cat・flags・note）
const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: {
    fields: { fiscalYear: { type: "number" }, rootNote: { type: "doc" } },
    children: { Site: { cardinality: "many" } },
  },
  types: {
    Site: {
      fields: {
        name: { type: "string" },
        region: { type: "string" },
        budget: { type: "decimal", scale: 0, unit: "円" },
        notes: { type: "doc" },
      },
      children: { Device: { cardinality: "many" }, Plan: { cardinality: "many" } },
    },
    Device: {
      fields: {
        name: { type: "string" },
        region: { type: "number" },
        host: { type: "string" },
        speed: { type: "number", unit: "Gbps" },
        enabled: { type: "boolean" },
        kind: { type: "enum", values: [{ value: "a" }, { value: "b" }] },
        tags: { type: "enum", multiple: true, values: [{ value: "t" }] },
        owner: { type: "ref", target: ["Site"] },
        installed: { type: "date" },
        seen: { type: "datetime" },
      },
      children: { Entry: { cardinality: "many" } },
    },
    Plan: {
      fields: { name: { type: "string" }, code: { type: "string" } },
      children: { Entry: { cardinality: "many" } },
    },
    Entry: {
      fields: {
        period: { type: "string" },
        day: { type: "date" },
        amount: { type: "decimal", scale: 0 },
        qty: { type: "number" },
        memo: { type: "string" },
        cat: { type: "enum", values: [{ value: "x" }, { value: "y" }] },
        flags: { type: "enum", multiple: true, values: [{ value: "f" }] },
        note: { type: "doc" },
      },
    },
  },
};

function schemaModel(json: unknown): SchemaModel {
  const { model } = loadSchema(JSON.stringify(json));
  if (model === undefined) throw new Error("テスト用スキーマが読めない");
  return model;
}

const model = schemaModel(SCHEMA);

type Json = Record<string, unknown>;

/** treeGrid の最小の View。`extra` で上書きする。 */
function view(extra: Json = {}): Json {
  return { specVersion: "0.1", name: "default", mode: "treeGrid", columns: [{ field: "$title" }], ...extra };
}

function crosstab(extra: Json = {}, ct: Json = {}): Json {
  return view({
    mode: "crosstab",
    tree: { types: ["Plan"] },
    crosstab: { sourceType: "Entry", key: "period", value: "amount", fn: "sum", ...ct },
    ...extra,
  });
}

function run(def: Json, opts: Omit<ValidateViewsInput, "views"> = {}, schema: SchemaModel = model) {
  return validateViews(schema, { views: [{ part: "views/default.view.json", text: JSON.stringify(def) }], ...opts });
}

function diags(def: Json, opts: Omit<ValidateViewsInput, "views"> = {}): Diagnostic[] {
  return run(def, opts).diagnostics;
}

/** `code` の診断の `detail.reason` 一覧。 */
function reasonsOf(ds: readonly Diagnostic[], code: string): string[] {
  return ds.filter((d) => d.code === code).map((d) => String(d.detail?.["reason"]));
}

function codes(ds: readonly Diagnostic[]): string[] {
  return ds.map((d) => d.code);
}

/** 診断が `code` だけであることを確かめ、その `detail.reason` 一覧を返す。 */
function only(def: Json, code: string, opts: Omit<ValidateViewsInput, "views"> = {}): string[] {
  const ds = diags(def, opts);
  expect(codes(ds), JSON.stringify(ds, null, 1)).toEqual(ds.map(() => code));
  expect(ds.length).toBeGreaterThan(0);
  return reasonsOf(ds, code);
}

function clean(def: Json, opts: Omit<ValidateViewsInput, "views"> = {}): void {
  const ds = diags(def, opts);
  expect(ds, JSON.stringify(ds, null, 1)).toEqual([]);
}

describe("V01 存在しない型・フィールドへの参照", () => {
  test("列：存在しない型・フィールド", () => {
    expect(only(view({ columns: [{ field: "$title" }, { field: "nothing" }] }), "V01")).toEqual(["unknownField"]);
    expect(only(view({ columns: [{ field: "$title" }, { field: "Nope.name" }] }), "V01")).toEqual(["unknownType"]);
    expect(only(view({ columns: [{ field: "$title" }, { field: "Site.host" }] }), "V01")).toEqual(["unknownField"]);
    clean(view({ columns: [{ field: "$title" }, { field: "host" }, { field: "Site.name" }, { field: "$id" }, { field: "$created" }] }));
  });

  test("型を限定しない列は tree.types の型だけで束縛する", () => {
    // host は Device にだけある。tree.types が Site だけなら束縛先がない。
    expect(only(view({ tree: { types: ["Site"] }, columns: [{ field: "$title" }, { field: "host" }] }), "V01")).toEqual(["unknownField"]);
    clean(view({ tree: { types: ["Device"] }, columns: [{ field: "$title" }, { field: "host" }] }));
  });

  test("tree.types・filter.types・rules.types の存在しない型", () => {
    expect(only(view({ tree: { types: ["Site", "Nope"] } }), "V01")).toEqual(["unknownType"]);
    expect(only(view({ tree: { types: ["Root"] } }), "V01")).toEqual(["unknownType"]);
    expect(only(view({ filter: { types: ["Nope"] } }), "V01")).toEqual(["unknownType"]);
    expect(only(view({ rules: [{ id: "r", types: ["Nope"], when: "TRUE", style: { bold: true } }] }), "V01")).toEqual(["unknownType"]);
  });

  test("panel.types の存在しない型と、表の型以外のフィールド", () => {
    const panel = (types: Json): Json => view({ mode: "treePanel", panel: { types } });
    expect(only(panel({ Nope: { collapsed: true } }), "V01")).toEqual(["unknownType"]);
    expect(only(panel({ Entry: { columns: [{ field: "host" }] } }), "V01")).toEqual(["unknownField"]);
    expect(only(panel({ Entry: { columns: [{ field: "Plan.name" }] } }), "V01")).toEqual(["outsidePanelType"]);
    clean(panel({ Entry: { columns: [{ field: "period" }, { field: "Entry.amount" }] } }));
  });

  test("sort の存在しないフィールド・計算列", () => {
    expect(only(view({ sort: [{ field: "nothing" }] }), "V01")).toEqual(["unknownField"]);
    expect(only(view({ sort: [{ field: "Nope.x" }] }), "V01")).toEqual(["unknownType"]);
    expect(only(view({ sort: [{ field: "$expr:missing" }] }), "V01")).toEqual(["unknownComputedColumn"]);
    clean(
      view({
        columns: [{ field: "$title" }, { field: "$expr:twice", expr: "qty * 2", hidden: true }],
        sort: [{ field: "name" }, { field: "Device.speed", dir: "desc" }, { field: "$created" }, { field: "$expr:twice" }],
      }),
    );
  });

  test("rules.fields の存在しないフィールド・計算列", () => {
    const rule = (fields: string[], types?: string[]): Json =>
      view({
        columns: [{ field: "$title" }, { field: "$expr:twice", expr: "qty * 2" }],
        rules: [{ id: "r", ...(types === undefined ? {} : { types }), when: "TRUE", target: "cell", fields, style: { bold: true } }],
      });
    expect(only(rule(["nothing"]), "V01")).toEqual(["unknownField"]);
    expect(only(rule(["$expr:other"]), "V01")).toEqual(["unknownComputedColumn"]);
    // types で Site に限定したので host は対象の型にない。
    expect(only(rule(["host"], ["Site"]), "V01")).toEqual(["unknownField"]);
    clean(rule(["host", "$expr:twice", "Site.name"]));
  });

  test("crosstab.sourceType の存在しない型は V01（V13 ではない）", () => {
    expect(only(crosstab({}, { sourceType: "Nope" }), "V01")).toEqual(["unknownType"]);
  });
});

describe("V02 型によって異なる束縛", () => {
  test("型を限定しない列のフィールド型が型によって異なる", () => {
    expect(only(view({ columns: [{ field: "$title" }, { field: "region" }] }), "V02")).toEqual(["fieldTypeMismatch"]);
    // tree.types で片方だけにすれば束縛先は 1 つ。
    clean(view({ tree: { types: ["Site", "Plan"] }, columns: [{ field: "$title" }, { field: "region" }] }));
    // name はすべて string なので可。
    clean(view({ columns: [{ field: "$title" }, { field: "name" }] }));
  });

  test("計算列の結果型が型によって異なる", () => {
    // region は Site で string、Device で number。
    expect(only(view({ columns: [{ field: "$title" }, { field: "$expr:r", expr: "region" }] }), "V02")).toEqual(["resultTypeMismatch"]);
    // decimal と number も別の型として扱う。
    const schema = schemaModel({
      ...SCHEMA,
      types: { ...SCHEMA.types, Plan: { fields: { name: { type: "string" }, budget: { type: "number" } }, children: { Entry: { cardinality: "many" } } } },
    });
    const r = run(view({ columns: [{ field: "$title" }, { field: "$expr:b", expr: "budget" }] }), {}, schema);
    expect(reasonsOf(r.diagnostics, "V02")).toEqual(["resultTypeMismatch"]);
    clean(view({ columns: [{ field: "$title" }, { field: "$expr:n", expr: "name & \"!\"" }] }));
  });
});

describe("V03 列の重複", () => {
  test("同じ field・同じ計算列・$title の重複", () => {
    expect(only(view({ columns: [{ field: "$title" }, { field: "name" }, { field: "name" }] }), "V03")).toEqual(["duplicateField"]);
    expect(only(view({ columns: [{ field: "$title" }, { field: "$expr:a", expr: "qty" }, { field: "$expr:a", expr: "speed" }] }), "V03")).toEqual(["duplicateField"]);
    expect(only(view({ columns: [{ field: "$title" }, { field: "$title" }] }), "V03")).toEqual(["duplicateField"]);
  });

  test("型を限定した列と限定しない列は別の列、panel の表ごとに判定する", () => {
    clean(view({ columns: [{ field: "$title" }, { field: "name" }, { field: "Site.name" }] }));
    clean(view({ mode: "treePanel", columns: [{ field: "$title" }, { field: "name" }], panel: { types: { Entry: { columns: [{ field: "memo" }] }, Plan: { columns: [{ field: "name" }] } } } }));
  });
});

describe("V04 treeGrid の $title 列", () => {
  test("ない、または最初の列でない", () => {
    expect(only(view({ columns: [{ field: "name" }] }), "V04")).toEqual(["missing"]);
    expect(only(view({ columns: [{ field: "name" }, { field: "$title" }] }), "V04")).toEqual(["notFirst"]);
  });

  test("treePanel・crosstab では判定しない", () => {
    clean(view({ mode: "treePanel", columns: [{ field: "name" }] }));
    clean(crosstab({ columns: [{ field: "name" }] }));
  });
});

describe("V05 format とフィールド型の不一致（warning）", () => {
  test("フィールド型に合わないキー", () => {
    const ds = diags(view({ columns: [{ field: "$title" }, { field: "host", format: { decimals: 1 } }, { field: "enabled", format: { date: "YYYY" } }] }));
    expect(codes(ds)).toEqual(["V05", "V05"]);
    expect(ds.every((d) => d.severity === "warning")).toBe(true);
    expect(ds.map((d) => d.detail?.["path"])).toEqual(["/columns/1/format/decimals", "/columns/2/format/date"]);
  });

  test("フィールド型に合うキー", () => {
    clean(
      view({
        columns: [
          { field: "$title" },
          { field: "speed", format: { decimals: 1, thousands: true, unit: "suffix", percent: false } },
          { field: "installed", format: { date: "YYYY/MM/DD" } },
          { field: "seen", format: { datetime: "YYYY-MM-DD HH:mm" } },
          { field: "enabled", format: { boolean: "yesNo" } },
          { field: "kind", format: { enum: "both" } },
          { field: "owner", format: { ref: "path" } },
          { field: "Site.notes", format: { doc: "link" } },
          { field: "$created", format: { datetime: "YYYY/MM/DD" } },
        ],
      }),
    );
  });

  test("特殊列は string、計算列は結果型で判定し、計算列の unit は常に V05", () => {
    expect(only(view({ columns: [{ field: "$title", format: { thousands: true } }] }), "V05")).toEqual(["formatKey"]);
    expect(only(view({ columns: [{ field: "$title" }, { field: "$expr:x", expr: "qty * 2", format: { decimals: 1, unit: "none" } }] }), "V05")).toEqual(["formatKey"]);
    clean(view({ columns: [{ field: "$title" }, { field: "$expr:x", expr: "qty * 2", format: { decimals: 1 } }] }));
  });

  test("crosstab.format は value のフィールド型で判定する", () => {
    expect(only(crosstab({}, { format: { date: "YYYY" } }), "V05")).toEqual(["formatKey"]);
    clean(crosstab({}, { format: { thousands: true, unit: "none" } }));
  });

  test("warning だけの View は開ける", () => {
    expect(run(view({ columns: [{ field: "$title", format: { decimals: 1 } }] })).views[0]?.openable).toBe(true);
  });
});

describe("V06 式の誤り", () => {
  test("filter：構文エラー・型不整合・結果が boolean でない", () => {
    expect(only(view({ filter: { expr: "name = " } }), "V06")).toEqual(["syntax"]);
    expect(only(view({ filter: { types: ["Device"], expr: "host + 1 > 0" } }), "V06")).toEqual(["operandType"]);
    expect(only(view({ filter: { types: ["Device"], expr: "speed" } }), "V06")).toEqual(["resultNotBoolean"]);
    clean(view({ filter: { types: ["Device"], expr: "speed > 10", ancestors: "dim" } }));
  });

  test("構文エラーは対象の型の数によらず 1 件", () => {
    expect(only(view({ rules: [{ id: "r", when: "AND(", style: { bold: true } }] }), "V06")).toEqual(["syntax"]);
  });

  test("型を省略した場合、参照フィールドを持たない型は飛ばす", () => {
    // speed は Device にだけある。
    clean(view({ filter: { expr: "speed > 10" } }));
    clean(view({ rules: [{ id: "r", when: "speed > 10", style: { bold: true } }] }));
    // どの型も持たなければ未知の参照。
    expect(only(view({ filter: { expr: "nothing > 1" } }), "V06")).toEqual(["noEvaluableType"]);
    expect(only(view({ rules: [{ id: "r", when: "nothing", style: { bold: true } }] }), "V06")).toEqual(["noEvaluableType"]);
  });

  test("型を省略しても、参照フィールド以外の誤りは V06（同じ誤りは 1 件にまとめる）", () => {
    // name は Site・Device・Plan で string。3 つの型で同じ誤りが出る。
    const ds = diags(view({ filter: { expr: "name > 1" } }));
    expect(codes(ds)).toEqual(["V06"]);
    expect(ds[0]?.detail?.["contextTypes"]).toEqual(["Site", "Device", "Plan"]);
    expect(ds[0]?.at).toEqual({ part: "views/default.view.json", view: "default", type: "Site" });
  });

  test("root の未知のフィールドは飛ばさない", () => {
    expect(only(view({ filter: { expr: "root.nothing > 1" } }), "V06")).toEqual(["unknownField"]);
  });

  test("rules.types で明示した型に参照フィールドがなければ V06", () => {
    expect(only(view({ rules: [{ id: "r", types: ["Site", "Device"], when: "speed > 1", style: { bold: true } }] }), "V06")).toEqual(["unknownField"]);
    clean(view({ rules: [{ id: "r", types: ["Device"], when: "speed > 1", style: { bold: true } }] }));
  });

  test("計算列の式", () => {
    expect(only(view({ columns: [{ field: "$title" }, { field: "$expr:x", expr: "qty *" }] }), "V06")).toEqual(["syntax"]);
    expect(only(view({ columns: [{ field: "$title" }, { field: "$expr:x", expr: "nothing * 2" }] }), "V06")).toEqual(["noEvaluableType"]);
    expect(only(view({ columns: [{ field: "$title" }, { field: "$expr:x", expr: "NOPE(qty)" }] }), "V06")).toEqual(["unknownFunction"]);
    clean(view({ columns: [{ field: "$title" }, { field: "$expr:x", expr: "IF(enabled, speed, 0)" }] }));
  });

  test("labelExpr の構文エラー・未知の root フィールドは V06", () => {
    expect(only(view({ columns: [{ field: "$title", labelExpr: "\"FY\" &" }] }), "V06")).toEqual(["syntax"]);
    expect(only(view({ columns: [{ field: "$title", labelExpr: "root.nothing" }] }), "V06")).toEqual(["unknownField"]);
  });
});

describe("V07 rules の id の重複", () => {
  test("重複する・しない", () => {
    expect(
      only(
        view({
          rules: [
            { id: "a", when: "TRUE", style: { bold: true } },
            { id: "a", when: "FALSE", style: { bold: true } },
          ],
        }),
        "V07",
      ),
    ).toEqual(["duplicateRuleId"]);
    clean(
      view({
        rules: [
          { id: "a", when: "TRUE", style: { bold: true } },
          { id: "b", when: "FALSE", style: { bold: true } },
        ],
      }),
    );
  });
});

describe("V08 doc 型フィールドの参照", () => {
  test("sort・filter・rules・計算列", () => {
    expect(only(view({ sort: [{ field: "notes" }] }), "V08")).toEqual(["docReference"]);
    expect(only(view({ sort: [{ field: "Site.notes" }] }), "V08")).toEqual(["docReference"]);
    expect(only(view({ filter: { types: ["Site"], expr: "ISBLANK(notes)" } }), "V08")).toEqual(["docReference"]);
    expect(only(view({ rules: [{ id: "r", when: "ISBLANK(notes)", style: { bold: true } }] }), "V08")).toEqual(["docReference"]);
    expect(only(view({ columns: [{ field: "$title" }, { field: "$expr:x", expr: "ISBLANK(root.rootNote)" }] }), "V08")).toEqual(["docReference"]);
  });

  test("doc 型の列を表示するのは可", () => {
    clean(view({ columns: [{ field: "$title" }, { field: "notes", format: { doc: "preview" } }] }));
  });
});

describe("V09 固定列の位置（warning）", () => {
  test("非固定列より後ろの固定列", () => {
    const ds = diags(view({ columns: [{ field: "$title" }, { field: "name" }, { field: "host", pinned: true }] }));
    expect(codes(ds)).toEqual(["V09"]);
    expect(ds[0]?.severity).toBe("warning");
    clean(view({ columns: [{ field: "$title", pinned: true }, { field: "host", pinned: true }, { field: "name" }] }));
  });
});

describe("V10・V11 marks", () => {
  const DEVICE_ID = "413a04d8-4dd6-48d6-8291-37623d5745a3";
  const GHOST_ID = "f78d9c8f-bdba-4da9-992e-fcb0e33845ec";
  const marks = (v: string, records: Json): { part: string; text: string }[] => [
    { part: "views/default.marks.json", text: JSON.stringify({ specVersion: "0.1", view: v, records }) },
  ];

  test("V10：対応する View がない", () => {
    const r = run(view(), { marks: marks("other", {}) });
    expect(codes(r.diagnostics)).toEqual(["V10"]);
    expect(r.diagnostics[0]?.at).toEqual({ part: "views/default.marks.json" });
    // ワークブック全体の診断なので View は閉じない。
    expect(r.views[0]?.openable).toBe(true);
    clean(view(), { marks: marks("default", {}) });
  });

  test("V11：存在しないレコード・レコードの型にないフィールド（warning）", () => {
    const records = new Map([[DEVICE_ID, "Device"]]);
    const r = run(view(), {
      records,
      marks: marks("default", { [DEVICE_ID]: { cells: { host: { note: "x" }, period: { note: "y" } } }, [GHOST_ID]: { note: "z" } }),
    });
    expect(codes(r.diagnostics)).toEqual(["V11", "V11"]);
    expect(reasonsOf(r.diagnostics, "V11")).toEqual(["unknownField", "unknownRecord"]);
    expect(r.diagnostics.every((d) => d.severity === "warning")).toBe(true);
    expect(r.views[0]?.openable).toBe(true);
    clean(view(), { records, marks: marks("default", { [DEVICE_ID]: { cells: { host: { note: "x" } } } }) });
  });

  test("V11：records を渡さなければ検査しない", () => {
    clean(view(), { marks: marks("default", { [GHOST_ID]: { note: "z" } }) });
  });

  test("構造不正の marks は V16 だけを出す", () => {
    const r = run(view(), { marks: [{ part: "views/default.marks.json", text: "{" }] });
    expect(codes(r.diagnostics)).toEqual(["V16"]);
  });
});

describe("V12 default の View", () => {
  const src = (name: string): { part: string; text: string } => ({ part: `views/${name}.view.json`, text: JSON.stringify(view({ name })) });

  test("views が空でないのに default がない", () => {
    const r = validateViews(model, { views: [src("main"), src("sub")] });
    expect(codes(r.diagnostics)).toEqual(["V12"]);
    expect(r.diagnostics[0]?.at).toEqual({ part: "workbook.json" });
    // どの View も閉じない。
    expect(r.views.map((v) => v.openable)).toEqual([true, true]);
  });

  test("default がある、または views が空", () => {
    expect(validateViews(model, { views: [src("main"), src("default")] }).diagnostics).toEqual([]);
    expect(validateViews(model, { views: [] }).diagnostics).toEqual([]);
  });
});

describe("V13 crosstab の設定", () => {
  test("tree.types のどの型も sourceType を子に持たない", () => {
    expect(only(crosstab({ tree: { types: ["Site"] } }), "V13")).toEqual(["noParentRowType"]);
    clean(crosstab({ tree: { types: ["Site", "Device"] } }, { key: "day" }));
  });

  test("key のフィールド型", () => {
    expect(only(crosstab({}, { key: "nothing" }), "V13")).toEqual(["keyMissing"]);
    expect(only(crosstab({}, { key: "qty" }), "V13")).toEqual(["keyType"]);
    expect(only(crosstab({}, { key: "flags" }), "V13")).toEqual(["keyType"]);
    clean(crosstab({}, { key: "cat" }));
    clean(crosstab({}, { key: "day" }));
  });

  test("value のフィールド型（fn によらず number・decimal）", () => {
    expect(only(crosstab({}, { value: "nothing" }), "V13")).toEqual(["valueMissing"]);
    expect(only(crosstab({}, { value: "memo", fn: "count" }), "V13")).toEqual(["valueType"]);
    clean(crosstab({}, { value: "qty", fn: "avg" }));
  });

  test("範囲指定の keys", () => {
    clean(crosstab({}, { keys: { from: "2026-04", to: "2027-03", step: "month" } }));
    clean(crosstab({}, { key: "day", keys: { from: "2026-04-01", to: "2026-04-30", step: "day" } }));
    clean(crosstab({}, { key: "day", keys: { from: "2026-04", to: "2027-03", step: "quarter" } }));
    expect(only(crosstab({}, { key: "cat", keys: { from: "2026-04", to: "2027-03", step: "month" } }), "V13")).toEqual(["rangeKeyType"]);
    expect(only(crosstab({}, { keys: { from: "2026-04-01", to: "2026-04-30", step: "day" } }), "V13")).toEqual(["stepKeyType"]);
    expect(only(crosstab({}, { keys: { from: "2026-4", to: "2026-13", step: "month" } }), "V13")).toEqual(["rangeFormat", "rangeFormat"]);
    expect(only(crosstab({}, { key: "day", keys: { from: "2026-02-30", to: "2026-03-01", step: "day" } }), "V13")).toEqual(["rangeFormat"]);
    expect(only(crosstab({}, { keys: { from: "2027-03", to: "2026-04", step: "year" } }), "V13")).toEqual(["rangeOrder"]);
  });

  test("配列の keys", () => {
    expect(only(crosstab({}, { key: "cat", keys: ["x", "z"] }), "V13")).toEqual(["keyValue"]);
    expect(only(crosstab({}, { key: "day", keys: ["2026-04-01", "2026-04-31"] }), "V13")).toEqual(["keyValue"]);
    clean(crosstab({}, { key: "cat", keys: ["y", "x"] }));
    clean(crosstab({}, { keys: ["anything", "fromData"] }));
    clean(crosstab({}, { keys: "fromData" }));
  });
});

describe("V14 crosstab の列", () => {
  test("tree.types 以外の型のフィールド", () => {
    expect(only(crosstab({ columns: [{ field: "$title" }, { field: "Entry.memo" }] }), "V14")).toEqual(["outsideTreeTypes"]);
    expect(only(crosstab({ columns: [{ field: "$title" }, { field: "memo" }] }), "V14")).toEqual(["outsideTreeTypes"]);
    // スキーマのどの型にもないフィールドは V01。
    expect(only(crosstab({ columns: [{ field: "$title" }, { field: "nothing" }] }), "V01")).toEqual(["unknownField"]);
    clean(crosstab({ columns: [{ field: "$title" }, { field: "code" }, { field: "Plan.name" }] }));
  });

  test("計算列が tree.types のどの型にもないフィールドを参照する", () => {
    expect(only(crosstab({ columns: [{ field: "$title" }, { field: "$expr:x", expr: "amount * 2" }] }), "V14")).toEqual(["exprOutsideTreeTypes"]);
    clean(crosstab({ columns: [{ field: "$title" }, { field: "$expr:x", expr: "code & name" }] }));
  });

  test("crosstab の rules は sourceType を対象にできる", () => {
    clean(crosstab({ rules: [{ id: "neg", types: ["Entry"], when: "amount < 0", target: "cell", fields: ["amount"], style: { fg: "red" } }] }));
    // types を省略しても sourceType を対象に含む。
    clean(crosstab({ rules: [{ id: "neg", when: "amount < 0", style: { fg: "red" } }] }));
  });

  test("treeGrid では判定しない", () => {
    clean(view({ tree: { types: ["Plan"] }, columns: [{ field: "$title" }, { field: "Entry.memo" }] }));
  });
});

describe("V15 labelExpr", () => {
  test("ノードのフィールド・parent.・ノード関数", () => {
    expect(only(view({ columns: [{ field: "$title", labelExpr: "name" }] }), "V15")).toEqual(["noNodeContext"]);
    expect(only(view({ columns: [{ field: "$title", labelExpr: "parent.name" }] }), "V15")).toEqual(["noNodeContext"]);
    expect(only(view({ columns: [{ field: "$title", labelExpr: "ID()" }] }), "V15")).toEqual(["nodeFunctionNotAllowed"]);
  });

  test("root のフィールドとノードを文脈としない関数", () => {
    clean(view({ columns: [{ field: "$title", labelExpr: "\"FY\" & root.fiscalYear & \" \" & FORMAT(TODAY(), \"YYYY\")" }] }));
  });
});

describe("V16 と開けるかどうか", () => {
  test("構造不正の View は意味検証をせず開けない", () => {
    const r = validateViews(model, {
      views: [
        { part: "views/default.view.json", text: JSON.stringify(view()) },
        { part: "views/broken.view.json", text: JSON.stringify(view({ name: "broken", mode: "gantt" })) },
        { part: "views/bad.view.json", text: "{" },
      ],
    });
    expect(codes(r.diagnostics).every((c) => c === "V16")).toBe(true);
    expect(r.views.map((v) => [v.name, v.openable])).toEqual([
      ["default", true],
      ["broken", false],
      [undefined, false],
    ]);
  });

  test("V 系の error がある View だけが開けない", () => {
    const r = validateViews(model, {
      views: [
        { part: "views/default.view.json", text: JSON.stringify(view({ columns: [{ field: "$title", format: { decimals: 1 } }] })) },
        { part: "views/bad.view.json", text: JSON.stringify(view({ name: "bad", columns: [{ field: "$title" }, { field: "nothing" }] })) },
        { part: "views/ok.view.json", text: JSON.stringify(view({ name: "ok" })) },
      ],
    });
    expect(codes(r.diagnostics)).toEqual(["V05", "V01"]);
    expect(r.diagnostics[1]?.at).toEqual({ part: "views/bad.view.json", view: "bad" });
    expect(r.views.map((v) => [v.name, v.openable])).toEqual([
      ["default", true],
      ["bad", false],
      ["ok", true],
    ]);
    expect(r.views[2]?.def?.name).toBe("ok");
  });

  test("診断に View 定義の中の位置が付く", () => {
    const ds = diags(view({ columns: [{ field: "$title" }, { field: "nothing" }] }));
    expect(ds[0]?.detail?.["path"]).toBe("/columns/1/field");
  });

  test("結果は入力の順序と内容だけで決まる（決定性）", () => {
    const def = view({
      columns: [{ field: "name" }, { field: "region" }, { field: "$expr:x", expr: "nothing", format: { unit: "none" } }],
      sort: [{ field: "notes" }],
      filter: { expr: "name > 1" },
      rules: [
        { id: "a", when: "AND(", style: { bold: true } },
        { id: "a", when: "TRUE", style: { bold: true } },
      ],
    });
    expect(JSON.stringify(run(def))).toBe(JSON.stringify(run(def)));
  });
});

describe("サンプルのワークブック", () => {
  const files = import.meta.glob<string>("../../../examples/**", { query: "?raw", import: "default", eager: true });

  function part(name: string, path: string): string {
    const text = files[`../../../examples/${name}/${path}`];
    if (text === undefined) throw new Error(`サンプルにパートがない: ${name}/${path}`);
    return text;
  }

  for (const name of ["param-sheet", "budget", "wbs"]) {
    test(`${name} の View と marks に V 系の診断がない`, () => {
      const workbook = JSON.parse(part(name, "workbook.json")) as { views: string[]; marks?: string[] };
      const schema = schemaModel(JSON.parse(part(name, "schema.json")));
      const records = new Map<string, string>();
      for (const line of part(name, "data.jsonl").split("\n")) {
        if (line.trim() === "") continue;
        const r = JSON.parse(line) as { id: string; type: string };
        records.set(r.id, r.type);
      }
      const r = validateViews(schema, {
        views: workbook.views.map((p) => ({ part: p, text: part(name, p) })),
        marks: (workbook.marks ?? []).map((p) => ({ part: p, text: part(name, p) })),
        records,
      });
      expect(r.diagnostics, JSON.stringify(r.diagnostics, null, 1)).toEqual([]);
      expect(r.views.every((v) => v.openable)).toBe(true);
    });
  }
});
