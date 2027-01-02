// X-13：エンジンの入口（load・問い合わせ・診断）。エンジン API 仕様 §4・§7.1・§8・§9・§13。
import { describe, expect, test } from "vitest";
import type { Diagnostic, NodeView, PartMap } from "../src/api.ts";
import { createEngine, createTestHost, ENGINE_VERSION, EngineError, serializeWorkbook, loadWorkbook, type ReadEngine } from "../src/index.ts";
import packageJson from "../package.json" with { type: "json" };

// Node とブラウザの両方で動かすため、node:fs ではなく Vite の glob import で読む。
const exampleFiles = import.meta.glob<string>("../../../examples/*/**/*.{json,jsonl}", { query: "?raw", import: "default", eager: true });

function exampleParts(name: string): PartMap {
  const prefix = `../../../examples/${name}/`;
  return Object.fromEntries(Object.entries(exampleFiles).filter(([p]) => p.startsWith(prefix)).map(([p, t]) => [p.slice(prefix.length), t]));
}

/** 読みやすい番号から UUIDv4 を作る。 */
const uid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface Rec {
  id: string;
  type: string;
  parent?: string | null;
  order?: string;
  values?: Record<string, unknown>;
}

const many = (...types: string[]): object => Object.fromEntries(types.map((t) => [t, { cardinality: "many" }]));

const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: {
    fields: { title: { type: "string" }, region: { type: "string" } },
    children: many("Site", "Task"),
  },
  types: {
    Site: {
      label: "拠点",
      titleTemplate: "{name}",
      fields: {
        name: { type: "string", required: true },
        ntp: { type: "string" },
        region: { type: "string", inherit: { fromType: "Root" } },
        devices: { type: "number", rollup: { sourceType: "Device", fn: "count" } },
      },
      children: many("Device"),
    },
    Device: {
      fields: {
        hostname: { type: "string" },
        ntp: { type: "string", inherit: true },
        fqdn: { type: "string", formula: 'hostname & ".example.jp"' },
        ports: { type: "number" },
        peer: { type: "ref", target: ["Device"], acyclic: true },
        tags: { type: "enum", multiple: true, values: [{ value: "core" }, { value: "edge" }] },
      },
      unique: [{ fields: ["hostname"], scope: "workbook" }],
      checks: [{ id: "portsPositive", expr: "ports > 0", message: "ports は正の数", severity: "warning" }],
      children: many("Port"),
    },
    Port: { fields: { ntp: { type: "string", inherit: true } } },
    Task: {
      fields: {
        name: { type: "string" },
        effort: { type: "number", rollup: { sourceType: "Task", sourceField: "effort", fn: "sum", whenNoSource: "input" } },
      },
      children: many("Task"),
    },
  },
};

const VIEW = { specVersion: "0.1", name: "default", mode: "treeGrid", columns: [{ field: "$title" }, { field: "Device.hostname" }] };

/** 正規化済みのレコードと同じく、キーをコードポイント順に並べる（D20 を出さないため）。 */
const sortKeys = (values: Record<string, unknown>): object => Object.fromEntries(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1)));

function partsOf(records: readonly Rec[], over: { manifest?: object; schema?: object; parts?: PartMap } = {}): PartMap {
  const manifest = { specVersion: "0.1", schema: "schema.json", data: "data.jsonl", views: [], docsDir: "docs", dataSchemaVersion: 1, ...over.manifest };
  const lines = [...records]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((r) => JSON.stringify({ id: r.id, type: r.type, parent: r.parent ?? null, order: r.order ?? "a0", values: sortKeys(r.values ?? {}) }));
  return {
    "workbook.json": JSON.stringify(manifest),
    "schema.json": JSON.stringify(over.schema ?? SCHEMA),
    "data.jsonl": lines.map((l) => `${l}\n`).join(""),
    ...over.parts,
  };
}

async function open(parts: PartMap): Promise<ReadEngine> {
  const engine = createEngine(createTestHost());
  const r = await engine.load(parts);
  if (!r.ok) throw new Error(`開けない: ${JSON.stringify(r.errors)}`);
  return engine;
}

async function view(engine: ReadEngine, id: string): Promise<NodeView> {
  const v = await engine.getNode(id);
  if (v === null) throw new Error(`ノードがない: ${id}`);
  return v;
}

const codes = (ds: readonly Diagnostic[]): string[] => ds.map((d) => d.code);

const [S1, S2, D1, D2, P1, T1, T2, T3] = [uid(1), uid(2), uid(3), uid(4), uid(5), uid(6), uid(7), uid(8)];

const RECORDS: Rec[] = [
  { id: S1, type: "Site", order: "a1", values: { name: "Tokyo", ntp: "ntp.tokyo" } },
  { id: S2, type: "Site", order: "a0", values: { name: "Osaka", ntp: null, region: "west" } },
  { id: D1, type: "Device", parent: S1, order: "a0", values: { hostname: "tky01", tags: ["core"] } },
  { id: D2, type: "Device", parent: S2, order: "a0", values: { hostname: "osk01" } },
  { id: P1, type: "Port", parent: D1, order: "a0" },
  { id: T1, type: "Task", order: "a2", values: { name: "親" } },
  { id: T2, type: "Task", parent: T1, order: "a1", values: { name: "子1", effort: 3 } },
  { id: T3, type: "Task", parent: T1, order: "a0", values: { name: "子2", effort: 4 } },
];
const PARAMS = { params: { title: "計画", region: "east" } };

describe("NodeView.effective", () => {
  test("stored・rollup と、params からの継承（from なし）", async () => {
    const v = await view(await open(partsOf(RECORDS, { manifest: PARAMS })), S1);
    expect(v.effective).toEqual({
      name: { value: "Tokyo", source: "stored" },
      ntp: { value: "ntp.tokyo", source: "stored" },
      region: { value: "east", source: "inherited" },
      devices: { value: 1, source: "rollup" },
    });
    expect(Object.keys(v.effective)).toEqual(["name", "ntp", "region", "devices"]);
    expect("from" in (v.effective["region"] ?? {})).toBe(false);
  });

  test("継承の from は値の出どころ。多段でも引き継ぐ", async () => {
    const engine = await open(partsOf(RECORDS));
    expect((await view(engine, D1)).effective["ntp"]).toEqual({ value: "ntp.tokyo", source: "inherited", from: S1 });
    expect((await view(engine, P1)).effective["ntp"]).toEqual({ value: "ntp.tokyo", source: "inherited", from: S1 });
  });

  test("明示的な空の継承は null で from を付ける。上書きした値は stored", async () => {
    const engine = await open(partsOf(RECORDS, { manifest: PARAMS }));
    expect((await view(engine, D2)).effective["ntp"]).toEqual({ value: null, source: "inherited", from: S2 });
    expect((await view(engine, S2)).effective["region"]).toEqual({ value: "west", source: "stored" });
  });

  test("formula・empty", async () => {
    const { effective } = await view(await open(partsOf(RECORDS)), D1);
    expect(effective["fqdn"]).toEqual({ value: "tky01.example.jp", source: "formula" });
    expect(effective["ports"]).toEqual({ value: null, source: "empty" });
    expect(effective["tags"]).toEqual({ value: ["core"], source: "stored" });
  });

  test("whenNoSource: input は末端で default-input、親で rollup。付帯情報は出さない", async () => {
    const records = RECORDS.map((r) => (r.id === T1 ? { ...r, values: { name: "親", effort: 99 } } : r));
    const engine = await open(partsOf(records));
    expect((await view(engine, T2)).effective["effort"]).toEqual({ value: 3, source: "default-input" });
    expect((await view(engine, T1)).effective["effort"]).toEqual({ value: 7, source: "rollup" });
    expect((await view(engine, T1)).stored).toEqual({ name: "親", effort: 99 });
  });
});

describe("getNode", () => {
  test("位置・タイトル・保存値", async () => {
    const engine = await open(partsOf(RECORDS));
    const v = await view(engine, D1);
    expect(v).toEqual({
      id: D1,
      type: "Device",
      parent: S1,
      order: "a0",
      depth: 2,
      outline: "2.1",
      title: "tky01",
      stored: { hostname: "tky01", tags: ["core"] },
      effective: v.effective,
      hasChildren: true,
    });
    expect((await view(engine, P1)).hasChildren).toBe(false);
  });

  test("存在しない ID は null", async () => {
    expect(await (await open(partsOf(RECORDS))).getNode(uid(99))).toBeNull();
  });

  test("スキーマにないフィールド（D15）は stored に残し、effective には入れない", async () => {
    const v = await view(await open(partsOf([{ id: S1, type: "Site", values: { name: "A", old: 1 } }])), S1);
    expect(v.stored).toEqual({ name: "A", old: 1 });
    expect(Object.keys(v.effective)).not.toContain("old");
  });

  test("スキーマにない型（D03）は effective が空", async () => {
    const v = await view(await open(partsOf([{ id: S1, type: "Ghost", values: { a: 1 } }])), S1);
    expect(v).toMatchObject({ title: "Ghost 00000000", stored: { a: 1 }, effective: {}, depth: 1, outline: "1" });
  });

  test("親がない（D04）・循環する（D05）ノードは depth 0、outline は空文字", async () => {
    const engine = await open(
      partsOf([
        { id: T1, type: "Task", parent: uid(99) },
        { id: T2, type: "Task", parent: T3 },
        { id: T3, type: "Task", parent: T2 },
      ]),
    );
    for (const id of [T1, T2, T3]) expect(await view(engine, id)).toMatchObject({ depth: 0, outline: "" });
  });

  test("戻り値を書き換えても状態は変わらない", async () => {
    const engine = await open(partsOf(RECORDS));
    const v = await view(engine, D1);
    (v.stored["tags"] as string[]).push("edge");
    (v.effective["tags"]?.value as string[]).push("edge");
    v.stored["hostname"] = "x";
    const again = await view(engine, D1);
    expect(again.stored).toEqual({ hostname: "tky01", tags: ["core"] });
    expect(again.effective["tags"]?.value).toEqual(["core"]);
  });
});

describe("getChildren・getAncestors", () => {
  const ids = (vs: readonly NodeView[]): string[] => vs.map((v) => v.id);

  test("子は (order, id) 順", async () => {
    const engine = await open(partsOf(RECORDS));
    expect(ids(await engine.getChildren(null))).toEqual([S2, S1, T1]);
    expect(ids(await engine.getChildren(T1))).toEqual([T3, T2]);
    expect(await engine.getChildren(P1)).toEqual([]);
  });

  test("存在しない ID の子は空（その ID を親とする D04 のノードがあっても）", async () => {
    const engine = await open(partsOf([{ id: T1, type: "Task", parent: uid(99) }]));
    expect(await engine.getChildren(uid(99))).toEqual([]);
    expect(await engine.getChildren(null)).toEqual([]);
  });

  test("祖先はルートに近い順で、自身を含まない", async () => {
    const engine = await open(partsOf(RECORDS));
    expect(ids(await engine.getAncestors(P1))).toEqual([S1, D1]);
    expect(await engine.getAncestors(S1)).toEqual([]);
    expect(await engine.getAncestors(uid(99))).toEqual([]);
  });

  test("親の不在と循環では、たどれたところで止まる", async () => {
    const engine = await open(
      partsOf([
        { id: S1, type: "Task", parent: uid(99) },
        { id: S2, type: "Task", parent: S1 },
        { id: T2, type: "Task", parent: T3 },
        { id: T3, type: "Task", parent: T2 },
      ]),
    );
    expect(ids(await engine.getAncestors(S2))).toEqual([S1]);
    expect(ids(await engine.getAncestors(T2))).toEqual([T3]);
  });
});

describe("search", () => {
  test("条件がなければ、すべてをツリーの行きがけ順で返す", async () => {
    const engine = await open(partsOf(RECORDS));
    const all = [S2, D2, S1, D1, P1, T1, T3, T2];
    expect(await engine.search({})).toEqual(all);
    expect(await engine.search({ text: "" })).toEqual(all);
  });

  test("位置の決まらないノードは最後に id 順", async () => {
    const engine = await open(
      partsOf([
        { id: S1, type: "Task", parent: uid(99) },
        { id: S2, type: "Task", parent: S1 },
        { id: T1, type: "Task" },
      ]),
    );
    expect(await engine.search({})).toEqual([T1, S1, S2]);
  });

  test("text は大文字と小文字を区別しない", async () => {
    const engine = await open(partsOf(RECORDS));
    expect(await engine.search({ text: "TKY" })).toEqual([D1]);
    expect(await engine.search({ text: "osaka" })).toEqual([S2]);
    expect(await engine.search({ text: "ＴＫＹ" })).toEqual([]);
  });

  test("text は継承・計算した値と既定のタイトルも対象。string 以外のフィールドは対象外", async () => {
    const engine = await open(partsOf(RECORDS));
    expect(await engine.search({ text: "ntp.tokyo" })).toEqual([S1, D1, P1]);
    expect(await engine.search({ text: "example.jp" })).toEqual([D2, D1]);
    expect(await (await open(partsOf([{ id: D1, type: "Device" }]))).search({ text: "device 0000" })).toEqual([D1]);
    expect(await engine.search({ text: "core" })).toEqual([]);
  });

  test("expr は TRUE のノードだけ。フィールドのない型は対象外", async () => {
    const engine = await open(partsOf(RECORDS));
    expect(await engine.search({ expr: "effort >= 4" })).toEqual([T1, T3]);
    expect(await engine.search({ expr: "ports > 0" })).toEqual([]); // 空の結果
    expect(await engine.search({ expr: "DEPTH() = 1" })).toEqual([S2, S1, T1]);
  });

  test("誤った式・真偽値でない式は 0 件で、例外にしない", async () => {
    const engine = await open(partsOf(RECORDS));
    for (const expr of ["effort >=", "nope = 1", "effort + 1", ""]) expect(await engine.search({ expr })).toEqual([]);
  });

  test("条件はすべて満たすもの。limit は並べた後に適用する", async () => {
    const engine = await open(partsOf(RECORDS));
    expect(await engine.search({ types: ["Site", "Device"], text: "tky" })).toEqual([D1]);
    expect(await engine.search({ types: ["Task"], expr: "effort > 0", limit: 2 })).toEqual([T1, T3]);
    expect(await engine.search({ types: ["Nope"] })).toEqual([]);
    expect(await engine.search({ limit: 0 })).toEqual([]);
  });
});

describe("load と diagnostics", () => {
  test("違反がなければ診断は空", async () => {
    const r = await createEngine(createTestHost()).load(partsOf(RECORDS, { manifest: { ...PARAMS, views: ["views/default.view.json"] }, parts: { "views/default.view.json": JSON.stringify(VIEW) } }));
    expect(r).toEqual({ ok: true, value: { diagnostics: [], readOnly: false }, diagnostics: [] });
  });

  test("D11〜D14・D16・D17・D25 をパートと行を付けて報告する", async () => {
    const engine = await open(
      partsOf([
        { id: S1, type: "Site", order: "a0" },
        { id: D1, type: "Device", parent: S1, order: "a0", values: { hostname: "x", ports: 0, peer: D1 } },
        { id: D2, type: "Device", parent: S1, order: "a0", values: { hostname: "x", peer: uid(99) } },
        { id: T1, type: "Task", order: "a1", values: { effort: 1 } },
        { id: T2, type: "Task", parent: T1, values: { effort: 2 } },
      ]),
    );
    const ds = await engine.diagnostics();
    expect(ds.map((d) => [d.code, d.at?.node, d.at?.part, d.at?.line])).toEqual([
      ["D16", D1, "data.jsonl", 2],
      ["D16", D2, "data.jsonl", 3],
      ["D17", T1, "data.jsonl", 4],
      ["D11", S1, "data.jsonl", 1],
      ["D12", D1, "data.jsonl", 2],
      ["D12", D2, "data.jsonl", 3],
      ["D13", D1, "data.jsonl", 2],
      ["D14", D2, "data.jsonl", 3],
      ["D25", D1, "data.jsonl", 2],
    ]);
  });

  test("ルートのフィールドの診断はマニフェストのパートを指す", async () => {
    const schema = { ...SCHEMA, root: { ...SCHEMA.root, fields: { ...SCHEMA.root.fields, title: { type: "string", required: true } } } };
    const ds = await (await open(partsOf([], { schema }))).diagnostics();
    expect(ds.map((d) => [d.code, d.at])).toEqual([["D11", { type: "Root", field: "title", part: "workbook.json" }]]);
  });

  test("severity・codes・node で絞り込む（すべて満たすもの）", async () => {
    const engine = await open(partsOf([{ id: S1, type: "Site" }, { id: D1, type: "Device", parent: S1, values: { ports: 0, peer: uid(99) } }]));
    expect(codes(await engine.diagnostics())).toEqual(["D11", "D13", "D14"]);
    expect(codes(await engine.diagnostics({ severity: "warning" }))).toEqual(["D13"]);
    expect(codes(await engine.diagnostics({ codes: ["D11", "D14"] }))).toEqual(["D11", "D14"]);
    expect(codes(await engine.diagnostics({ codes: ["D11", "D14"], node: D1 }))).toEqual(["D14"]);
    expect(await engine.diagnostics({ codes: [] })).toEqual([]);
  });

  test("診断を書き換えても状態は変わらない", async () => {
    const engine = await open(partsOf([{ id: S1, type: "Site" }]));
    const [d] = await engine.diagnostics();
    if (d?.at === undefined) throw new Error("診断がない");
    d.at.node = "x";
    expect((await engine.diagnostics())[0]?.at?.node).toBe(S1);
  });

  test("V 系：参照切れと、View・marks のパートの欠落（V16）", async () => {
    const bad = { ...VIEW, columns: [{ field: "$title" }, { field: "nope" }] };
    const engine = await open(
      partsOf([], { manifest: { views: ["views/default.view.json", "views/x.view.json"], marks: ["views/x.marks.json"] }, parts: { "views/default.view.json": JSON.stringify(bad) } }),
    );
    const ds = await engine.diagnostics();
    expect(ds.map((d) => [d.code, d.at?.part, d.detail?.["reason"]])).toEqual([
      ["V16", "views/x.view.json", "missing"],
      ["V16", "views/x.marks.json", "missing"],
      ["V01", "views/default.view.json", ds[2]?.detail?.["reason"]],
    ]);
    expect(await engine.getView("default")).toEqual(bad);
    expect(await engine.getView("x")).toBeNull();
  });

  test("スキーマを読めなくても読み取り専用で開き、ノードを返す", async () => {
    const parts = partsOf([...RECORDS, { id: uid(20), type: "Task", order: "a2" }], { manifest: { views: ["views/default.view.json"] }, parts: { "views/default.view.json": "{" } });
    parts["schema.json"] = "{";
    const engine = createEngine(createTestHost());
    expect(await engine.load(parts)).toMatchObject({ ok: true, value: { readOnly: true, readOnlyReason: "schemaError" } });
    expect(codes(await engine.diagnostics())).toEqual(["S14", "D16", "D16", "V16"]);
    expect(await view(engine, D1)).toMatchObject({ title: "Device 00000000", outline: "2.1", effective: {} });
    expect(await engine.search({ text: "device" })).toEqual([D2, D1]);
    expect(await engine.search({ expr: "TRUE" })).toEqual([]);
    expect(await engine.getSchema()).toBeNull();
    expect(await engine.evaluate("1", { root: true })).toMatchObject({ ok: false, errors: [{ code: "E01" }] });
  });

  test("開けない（D24）ときは前の状態を残し、開けたら置き換える", async () => {
    const engine = await open(partsOf(RECORDS));
    expect(await engine.load({})).toMatchObject({ ok: false, errors: [{ code: "D24" }] });
    expect(await engine.getNode(S1)).not.toBeNull();
    await engine.load(partsOf([{ id: T1, type: "Task" }]));
    expect(await engine.getNode(S1)).toBeNull();
    expect(await engine.search({})).toEqual([T1]);
  });

  test("unpack の診断（D21）を引き継ぐ", async () => {
    const engine = createEngine(createTestHost());
    const { parts } = await engine.unpack(await engine.pack(partsOf(RECORDS)));
    const d21: Diagnostic = { code: "D21", severity: "error", message: "途切れ" };
    expect(await engine.load(parts, { unpackDiagnostics: [d21] })).toMatchObject({ ok: true, value: { readOnly: true, readOnlyReason: "truncated", diagnostics: [d21] } });
  });

  test("循環（S08）があっても、問い合わせの順番で結果が変わらない", async () => {
    const schema = {
      specVersion: "0.1",
      schemaVersion: 1,
      root: { children: many("A") },
      types: { A: { fields: { x: { type: "string", formula: 'y & "x"' }, y: { type: "string", formula: 'x & "y"' } } } },
    };
    const parts = partsOf([{ id: S1, type: "A" }, { id: S2, type: "A", order: "a1" }], { schema });
    const [a, b] = [await open(parts), await open(parts)];
    expect(codes(await a.diagnostics())).toContain("S08");
    await a.evaluate("y", { node: S2 });
    const forward = [await view(a, S1), await view(a, S2)];
    const backward = [await view(b, S2), await view(b, S1)].reverse();
    expect(forward).toEqual(backward);
  });
});

describe("load 前の呼び出し（E13）", () => {
  const engine = createEngine(createTestHost());

  test.each<[string, () => Promise<unknown>]>([
    ["serialize", () => engine.serialize()],
    ["contentHash", () => engine.contentHash()],
    ["getNode", () => engine.getNode(S1)],
    ["getChildren", () => engine.getChildren(null)],
    ["getAncestors", () => engine.getAncestors(S1)],
    ["search", () => engine.search({})],
    ["getSchema", () => engine.getSchema()],
    ["getView", () => engine.getView("default")],
    ["getParams", () => engine.getParams()],
    ["diagnostics", () => engine.diagnostics()],
  ])("%s は EngineError で reject する", async (_, call) => {
    const error = await call().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(EngineError);
    expect(error).toMatchObject({ code: "E13" });
  });

  test("Result を返すメソッドは ok: false", async () => {
    expect(await engine.evaluate("1", { root: true })).toMatchObject({ ok: false, errors: [{ code: "E13" }] });
    expect(await engine.parseExpr("1", { type: "none", purpose: "adhoc" })).toMatchObject({ ok: false, errors: [{ code: "E13" }] });
  });

  test("version・pack・unpack は load の前でも使える", async () => {
    expect(await engine.version()).toEqual({ engine: packageJson.version, spec: "0.1" });
    expect(ENGINE_VERSION).toBe(packageJson.version);
    const parts = partsOf(RECORDS);
    expect(await engine.unpack(await engine.pack(parts))).toMatchObject({ diagnostics: [] });
  });
});

describe("そのほかのメソッド", () => {
  test("getSchema・getParams は複製を返す", async () => {
    const engine = await open(partsOf(RECORDS, { manifest: PARAMS }));
    expect(await engine.getSchema()).toEqual(SCHEMA);
    const params = await engine.getParams();
    expect(params).toEqual(PARAMS.params);
    params["title"] = "x";
    expect(await engine.getParams()).toEqual(PARAMS.params);
  });

  test("parseExpr・evaluate", async () => {
    const engine = await open(partsOf(RECORDS));
    expect(await engine.parseExpr("effort * 2", { type: "Task", purpose: "adhoc" })).toMatchObject({ ok: true, value: { resultType: "number", references: { self: ["effort"] } } });
    expect(await engine.evaluate("effort * 2", { node: T1 })).toEqual({ ok: true, value: { value: 14, type: "number" }, diagnostics: [] });
    expect(await engine.evaluate('FORMAT(TODAY(), "YYYY-MM-DD")', { root: true })).toMatchObject({ ok: true, value: { value: "2026-01-31" } });
    expect(await engine.evaluate("1", { node: uid(99) })).toMatchObject({ ok: false, errors: [{ code: "E08" }] });
  });

  test("load のあとで入力を書き換えても、serialize の結果は変わらない", async () => {
    const parts = partsOf(RECORDS);
    const engine = await open(parts);
    const before = await engine.serialize();
    const hash = await engine.contentHash();
    parts["data.jsonl"] = "";
    expect(await engine.serialize()).toEqual(before);
    expect(await engine.contentHash()).toBe(hash);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("サンプル", () => {
  test.each(["param-sheet", "wbs", "budget"])("%s を開き、全ノードを問い合わせられる", async (name) => {
    const parts = exampleParts(name);
    const engine = createEngine(createTestHost());
    const r = await engine.load(parts);
    expect(r).toMatchObject({ ok: true, value: { readOnly: false } });
    const errors = (await engine.diagnostics({ severity: "error" })).map((d) => d.code);
    expect(errors).toEqual(name === "wbs" ? ["D13"] : []); // wbs は例として dateOrder の違反を入れてある
    expect((await engine.diagnostics()).filter((d) => d.code.startsWith("V"))).toEqual([]);

    const loaded = loadWorkbook(parts);
    if (!loaded.ok) throw new Error("開けない");
    const ids = await engine.search({});
    expect([...ids].sort()).toEqual(loaded.value.nodes.map((n) => n.id).sort());
    for (const id of ids) {
      const v = await view(engine, id);
      expect(v.title).not.toBe("");
      expect(v.depth).toBe((await engine.getAncestors(id)).length + 1);
      for (const cell of Object.values(v.effective)) expect(cell.from === undefined || cell.source === "inherited").toBe(true);
    }
    expect(await engine.serialize()).toEqual(serializeWorkbook(loaded.value));
  });
});
