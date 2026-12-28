import { describe, expect, test } from "vitest";
import {
  contentHash,
  createTestHost,
  formatMarks,
  formatView,
  loadWorkbook,
  pack,
  serializeWorkbook,
  sha256Hex,
  encodeUtf8,
  type Diagnostic,
  type LoadedWorkbook,
  type PartMap,
} from "../src/index.ts";

// サンプルのワークブック。Node とブラウザの両方で動かすため、node:fs ではなく Vite の glob import で読む。
const exampleFiles = import.meta.glob<string>("../../../examples/**", { query: "?raw", import: "default", eager: true });
const EXAMPLES = ["param-sheet", "wbs", "budget"] as const;

function exampleParts(name: string): PartMap {
  const prefix = `../../../examples/${name}/`;
  const parts: PartMap = {};
  for (const [file, content] of Object.entries(exampleFiles)) {
    if (file.startsWith(prefix)) parts[file.slice(prefix.length)] = content;
  }
  return parts;
}

function load(parts: PartMap): LoadedWorkbook {
  const r = loadWorkbook(parts);
  if (!r.ok) throw new Error(`開けない: ${JSON.stringify(r.errors)}`);
  return r.value;
}

function codes(diagnostics: readonly Diagnostic[], ...only: string[]): Diagnostic[] {
  return diagnostics.filter((d) => only.includes(d.code));
}

// ---------------------------------------------------------------------------
// 小さなワークブック
// ---------------------------------------------------------------------------
const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: { fields: {}, children: { Item: { cardinality: "many" } } },
  types: {
    Item: {
      fields: {
        name: { type: "string" },
        amount: { type: "decimal", scale: 2 },
        n: { type: "number" },
        tags: { type: "enum", multiple: true, values: [{ value: "b" }, { value: "a" }] },
        total: { type: "number", rollup: { sourceType: "Item", sourceField: "n", fn: "sum" } },
        manual: { type: "number", rollup: { sourceType: "Item", sourceField: "n", fn: "sum", whenNoSource: "input" } },
        twice: { type: "number", formula: "n * 2" },
        inherited: { type: "string", inherit: true },
      },
      children: { Item: { cardinality: "many" } },
    },
  },
};

const MANIFEST = {
  specVersion: "0.1",
  schema: "schema.json",
  data: "data.jsonl",
  views: [] as string[],
  docsDir: "docs",
  dataSchemaVersion: 1,
};

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";

function workbook(data: string, manifest: Record<string, unknown> = {}, extra: PartMap = {}): PartMap {
  return {
    "workbook.json": JSON.stringify({ ...MANIFEST, ...manifest }),
    "schema.json": JSON.stringify(SCHEMA),
    "data.jsonl": data,
    ...extra,
  };
}

function line(record: Record<string, unknown>): string {
  return JSON.stringify(record);
}

function item(id: string, values: Record<string, unknown> = {}, rest: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, type: "Item", parent: null, order: "a0", ...rest, values };
}

// ---------------------------------------------------------------------------

describe("サンプルの往復", () => {
  for (const name of EXAMPLES) {
    test(`${name}：load → serialize が入力と同じバイト列になり、D20・D23・V11 の対象がない`, () => {
      const parts = exampleParts(name);
      const w = load(parts);
      expect(serializeWorkbook(w)).toEqual(parts);
      expect(codes(w.diagnostics, "D20", "D23")).toEqual([]);
      expect(pack(serializeWorkbook(w))).toBe(pack(parts));
    });
  }
});

describe("data.jsonl の正規化（本体仕様 §11.1）", () => {
  test("キー順・values のキー順・空白・id 順・末尾改行に揃える", () => {
    const data = [
      `{"values":{"n":1,"name":"x"},"order":"a0","parent":null,"type":"Item","id":"${B}"}`,
      `{ "id": "${A}", "type": "Item", "parent": null, "order": "a1", "updatedBy": "u", "updated": "2026-01-02T00:00:00Z", "created": "2026-01-01T00:00:00Z", "values": {} }`,
    ].join("\n");
    const out = serializeWorkbook(load(workbook(data)))["data.jsonl"];
    expect(out).toBe(
      [
        `{"id":"${A}","type":"Item","parent":null,"order":"a1","created":"2026-01-01T00:00:00Z","updated":"2026-01-02T00:00:00Z","updatedBy":"u","values":{}}`,
        `{"id":"${B}","type":"Item","parent":null,"order":"a0","values":{"n":1,"name":"x"}}`,
        "",
      ].join("\n"),
    );
  });

  test("値を保存形式に正規化する（空文字 → null、decimal の桁、enum の定義順、-0 → 0）", () => {
    const data = line(item(A, { name: "", amount: "1.5", tags: ["a", "b"], n: -0 })) + "\n";
    const out = serializeWorkbook(load(workbook(data)))["data.jsonl"];
    expect(out).toBe(`{"id":"${A}","type":"Item","parent":null,"order":"a0","values":{"amount":"1.50","n":0,"name":null,"tags":["b","a"]}}\n`);
  });

  test("正規化できない値（D10）・スキーマにないフィールド（D15）・スキーマにない型（D03）の値はそのまま残す", () => {
    const data = [line(item(A, { n: "x", zzz: 1, aaa: true })), line({ id: B, type: "Nope", parent: null, order: "a1", values: { b: "", a: 1 } })].join("\n") + "\n";
    const out = serializeWorkbook(load(workbook(data)))["data.jsonl"];
    expect(out).toBe(
      [
        `{"id":"${A}","type":"Item","parent":null,"order":"a0","values":{"aaa":true,"n":"x","zzz":1}}`,
        `{"id":"${B}","type":"Nope","parent":null,"order":"a1","values":{"a":1,"b":""}}`,
        "",
      ].join("\n"),
    );
  });

  test("スキーマにないフィールド（D15）の値は serialize 後も残り、読み直しても同じ D15 が出る", () => {
    const w = load(workbook(line(item(A, { aaa: { b: "", a: 1 }, name: "x", zzz: null })) + "\n"));
    expect(codes(w.diagnostics, "D15").map((d) => d.at?.field)).toEqual(["aaa", "zzz"]);
    const again = load(serializeWorkbook(w));
    expect(again.nodes[0]?.values).toEqual({ aaa: { b: "", a: 1 }, name: "x", zzz: null });
    expect(codes(again.diagnostics, "D15")).toEqual(codes(w.diagnostics, "D15"));
  });

  test("rollup と formula の保存値は書き出さず、whenNoSource: input と継承の入力値は書き出す", () => {
    const data = line(item(A, { total: 3, twice: 4, manual: 5, inherited: "v" })) + "\n";
    const out = serializeWorkbook(load(workbook(data)))["data.jsonl"];
    expect(out).toBe(`{"id":"${A}","type":"Item","parent":null,"order":"a0","values":{"inherited":"v","manual":5}}\n`);
  });

  test("非 ASCII はエスケープせず、孤立サロゲートは小文字 16 進でエスケープする", () => {
    const data = `{"id":"${A}","type":"Item","parent":null,"order":"a0","values":{"name":"日本語\\u00e9😀\\uD83D"}}\n`;
    const out = serializeWorkbook(load(workbook(data)))["data.jsonl"];
    expect(out).toBe(`{"id":"${A}","type":"Item","parent":null,"order":"a0","values":{"name":"日本語é😀\\ud83d"}}\n`);
  });

  test("order は推奨構造に合わなくても読んだ値のまま書き出す", () => {
    const data = [line(item(A, {}, { order: "a00" })), line(item(B, {}, { order: "5" }))].join("\n") + "\n";
    const w = load(workbook(data));
    expect(serializeWorkbook(w)["data.jsonl"]).toBe(data);
    expect(codes(w.diagnostics, "D20")).toEqual([]);
  });

  test("数値は最短表現で書き出す", () => {
    const data = `{"id":"${A}","type":"Item","parent":null,"order":"a0","values":{"n":1.50e2}}\n`;
    expect(serializeWorkbook(load(workbook(data)))["data.jsonl"]).toBe(`{"id":"${A}","type":"Item","parent":null,"order":"a0","values":{"n":150}}\n`);
  });

  test("BOM・CRLF を除き、0 件なら空文字列", () => {
    const data = "\uFEFF" + line(item(A)) + "\r\n";
    expect(serializeWorkbook(load(workbook(data)))["data.jsonl"]).toBe(line(item(A)) + "\n");
    expect(serializeWorkbook(load(workbook("")))["data.jsonl"]).toBe("");
  });

  test("data のパートがなければ空のパートとして書き出す", () => {
    const parts = workbook("");
    delete parts["data.jsonl"];
    expect(serializeWorkbook(load(parts))["data.jsonl"]).toBe("");
  });

  test("D01 の行は元のテキストのままレコードの後ろに元の行順で置き、空行は捨てる", () => {
    const data = ["{bad", line(item(B)), "", "  ", "[1]", line(item(A))].join("\n") + "\n";
    const out = serializeWorkbook(load(workbook(data)))["data.jsonl"];
    expect(out).toBe([line(item(A)), line(item(B)), "{bad", "[1]", ""].join("\n"));
  });

  test("D02 の行は両方を正規化して残し、同じ id の中では元の行順", () => {
    const data = [line(item(B, { n: 2 })), line(item(A, { n: 1 })), line(item(B, { n: -0, name: "" }))].join("\n") + "\n";
    const w = load(workbook(data));
    expect(codes(w.diagnostics, "D02")).toHaveLength(1);
    expect(serializeWorkbook(w)["data.jsonl"]).toBe(
      [line(item(A, { n: 1 })), line(item(B, { n: 2 })), line(item(B, { n: 0, name: null })), ""].join("\n"),
    );
  });

  test("コンフリクトマーカーの行（D22）は書き出さない", () => {
    const data = ["<<<<<<< ours", line(item(A)), "=======", line(item(B)), ">>>>>>> theirs"].join("\n") + "\n";
    const w = load(workbook(data));
    expect(w.readOnly).toBe(true);
    expect(serializeWorkbook(w)["data.jsonl"]).toBe([line(item(A)), line(item(B)), ""].join("\n"));
  });

  test("recordActors: false なら createdBy / updatedBy を除き、created / updated は残す", () => {
    const rec = item(A, {}, { created: "2026-01-01T00:00:00Z", updated: "2026-01-02T00:00:00Z", createdBy: "a", updatedBy: "b" });
    const data = line(rec) + "\n";
    const stripped = serializeWorkbook(load(workbook(data, { settings: { privacy: { recordActors: false } } })))["data.jsonl"];
    expect(stripped).toBe(`{"id":"${A}","type":"Item","parent":null,"order":"a0","created":"2026-01-01T00:00:00Z","updated":"2026-01-02T00:00:00Z","values":{}}\n`);
    expect(serializeWorkbook(load(workbook(data, { settings: { privacy: { recordActors: true } } })))["data.jsonl"]).toBe(data);
    expect(serializeWorkbook(load(workbook(data)))["data.jsonl"]).toBe(data);
  });

  test("スキーマを読めなくてもキー順と行順は正規化する（値は正規化しない）", () => {
    const parts = workbook([line(item(B, { name: "" })), `{"values":{},"id":"${A}","type":"Item","parent":null,"order":"a0"}`].join("\n") + "\n");
    parts["schema.json"] = "{";
    const w = load(parts);
    expect(w.readOnly).toBe(true);
    expect(serializeWorkbook(w)["data.jsonl"]).toBe([line(item(A)), line(item(B, { name: "" })), ""].join("\n"));
  });
});

describe("D20（正規化されていない行）", () => {
  test("正規化済みなら出ない", () => {
    const data = [line(item(A, { n: 1 })), line(item(B))].join("\n") + "\n";
    expect(codes(load(workbook(data)).diagnostics, "D20")).toEqual([]);
  });

  test("正規化すると変わるレコード行ごとに出る", () => {
    const data = [line(item(A, { name: "" })), line(item(B)), `{"type":"Item","id":"${C}","parent":null,"order":"a0","values":{}}`].join("\n") + "\n";
    const d = codes(load(workbook(data)).diagnostics, "D20");
    expect(d).toEqual([
      expect.objectContaining({ code: "D20", severity: "warning", at: { node: A, part: "data.jsonl", line: 1 }, detail: { reason: "record" } }),
      expect.objectContaining({ code: "D20", severity: "warning", at: { node: C, part: "data.jsonl", line: 3 }, detail: { reason: "record" } }),
    ]);
  });

  test("計算フィールドの保存値があれば出る", () => {
    expect(codes(load(workbook(line(item(A, { total: 1 })) + "\n")).diagnostics, "D20")).toHaveLength(1);
    expect(codes(load(workbook(line(item(A, { manual: 1 })) + "\n")).diagnostics, "D20")).toEqual([]);
  });

  test("行の並び・BOM・CRLF・末尾改行・空行はパートごとに 1 件にまとめる", () => {
    const layout = (data: string): unknown => codes(load(workbook(data)).diagnostics, "D20").map((d) => d.detail);
    const a = line(item(A));
    const b = line(item(B));
    expect(layout(`${b}\n${a}\n`)).toEqual([{ reason: "layout", causes: ["lineOrder"] }]);
    expect(layout(`\uFEFF${a}\r\n${b}`)).toEqual([{ reason: "layout", causes: ["bom", "crlf", "finalNewline"] }]);
    expect(layout(`${a}\n\n${b}\n`)).toEqual([{ reason: "layout", causes: ["blankLine"] }]);
    expect(layout(`{bad\n${a}\n`)).toEqual([{ reason: "layout", causes: ["lineOrder"] }]);
    expect(layout(`${a}\n{bad\n`)).toEqual([]);
    expect(codes(load(workbook(`${b}\n${a}\n`)).diagnostics, "D20")[0]?.at).toEqual({ part: "data.jsonl" });
  });

  test("D02 の行が元の行順に並んでいれば行の並びは正規化済み", () => {
    const data = [line(item(A, { n: 1 })), line(item(A, { n: 2 }))].join("\n") + "\n";
    expect(codes(load(workbook(data)).diagnostics, "D20")).toEqual([]);
  });

  test("識別子の除去だけで変わる行は D20 にせず D23 に任せる", () => {
    const data = line(item(A, {}, { createdBy: "a" })) + "\n";
    const d = load(workbook(data, { settings: { privacy: { recordActors: false } } })).diagnostics;
    expect(codes(d, "D20")).toEqual([]);
    expect(codes(d, "D23")).toHaveLength(1);
  });

  test("スキーマを読めなければ出さない", () => {
    const parts = workbook(`${line(item(B))}\n${line(item(A))}\n`);
    parts["schema.json"] = "{";
    expect(codes(load(parts).diagnostics, "D20")).toEqual([]);
  });
});

describe("D23（recordActors: false の識別子）", () => {
  const data = [line(item(A, {}, { createdBy: "a", updatedBy: "b" })), line(item(B)), line(item(C, {}, { updatedBy: "c" }))].join("\n") + "\n";

  test("識別子を持つレコードごとに info で出る", () => {
    const d = codes(load(workbook(data, { settings: { privacy: { recordActors: false } } })).diagnostics, "D23");
    expect(d).toEqual([
      expect.objectContaining({ severity: "info", at: { node: A, part: "data.jsonl", line: 1 }, detail: { reason: "recordActors", keys: ["createdBy", "updatedBy"] } }),
      expect.objectContaining({ severity: "info", at: { node: C, part: "data.jsonl", line: 3 }, detail: { reason: "recordActors", keys: ["updatedBy"] } }),
    ]);
  });

  test("recordActors が true・省略なら出ない", () => {
    expect(codes(load(workbook(data, { settings: { privacy: { recordActors: true } } })).diagnostics, "D23")).toEqual([]);
    expect(codes(load(workbook(data)).diagnostics, "D23")).toEqual([]);
  });

  test("識別子を持つレコードがなければ出ない", () => {
    expect(codes(load(workbook(line(item(A)) + "\n", { settings: { privacy: { recordActors: false } } })).diagnostics, "D23")).toEqual([]);
  });
});

describe("View・marks の保存規則（View 仕様 §10）", () => {
  test("2 スペース・表の順に並べ、既定値と空になったオブジェクトを省く", () => {
    const view = {
      columns: [
        { pinned: true, field: "$title", width: 240, hidden: false },
        { field: "n", width: 120, align: "end", format: { decimals: 2, unit: "suffix" } },
        { field: "name", width: 200, format: { enum: "label" }, wrap: false, readOnly: false },
        { field: "$expr:x", labelExpr: "\"a\"", label: "b", expr: "n" },
      ],
      mode: "treeGrid",
      name: "default",
      specVersion: "0.1",
      $schema: "../meta/view.v0.1.json",
      tree: { showOutline: false, expandDepth: 1, showTypeBadge: true },
      rows: { grayOutUnavailable: false, height: "auto" },
      sort: [{ collation: "codepoint", dir: "asc", field: "n" }, { field: "name", dir: "desc" }],
      filter: { ancestors: "dim" },
      rules: [{ style: { underline: false, bg: "red" }, stop: false, target: "row", when: "TRUE", description: "d", id: "r" }],
    };
    expect(formatView(view)).toBe(
      `${JSON.stringify(
        {
          $schema: "../meta/view.v0.1.json",
          specVersion: "0.1",
          name: "default",
          mode: "treeGrid",
          rows: { grayOutUnavailable: false },
          columns: [
            { field: "$title", pinned: true },
            { field: "n", align: "end", format: { decimals: 2 } },
            { field: "name", width: 200 },
            { field: "$expr:x", expr: "n", label: "b", labelExpr: "\"a\"" },
          ],
          sort: [{ field: "n" }, { field: "name", dir: "desc" }],
          rules: [{ id: "r", description: "d", when: "TRUE", style: { bg: "red", underline: false } }],
        },
        null,
        2,
      )}\n`,
    );
  });

  test("$title の列は 240、それ以外は 120 を既定の幅とする", () => {
    const text = formatView({ specVersion: "0.1", name: "v", mode: "treeGrid", columns: [{ field: "$title", width: 120 }, { field: "n", width: 240 }] });
    expect(JSON.parse(text)).toEqual({ specVersion: "0.1", name: "v", mode: "treeGrid", columns: [{ field: "$title", width: 120 }, { field: "n", width: 240 }] });
  });

  test("crosstab と panel の既定値を省く", () => {
    const text = formatView({
      specVersion: "0.1",
      name: "v",
      mode: "crosstab",
      columns: [],
      panel: { types: { T: { collapsed: false, columns: [{ field: "a", hidden: false }] } }, width: 300 },
      crosstab: { editable: true, rowTotal: true, columnTotal: false, columnWidth: 96, keys: { step: "month", to: "2026-03", from: "2025-04" }, fn: "sum", value: "v", key: "k", sourceType: "E", format: { thousands: true } },
    });
    expect(text).toBe(
      `${JSON.stringify(
        {
          specVersion: "0.1",
          name: "v",
          mode: "crosstab",
          columns: [],
          panel: { width: 300, types: { T: { columns: [{ field: "a" }], collapsed: false } } },
          crosstab: { sourceType: "E", key: "k", keys: { from: "2025-04", to: "2026-03", step: "month" }, value: "v", fn: "sum", format: { thousands: true }, rowTotal: true },
        },
        null,
        2,
      )}\n`,
    );
    expect((JSON.parse(formatView({ specVersion: "0.1", name: "v", mode: "crosstab", columns: [], crosstab: { keys: "fromData", sourceType: "E", key: "k", value: "v", fn: "sum" } })) as { crosstab: unknown }).crosstab).toEqual({ sourceType: "E", key: "k", value: "v", fn: "sum" });
  });

  test("marks は records・cells をコードポイント順に並べ、keep が false の項目と空になった cells を省く", () => {
    const marks = { records: { [B]: { note: "b", height: 30 }, [A]: { cells: { z: { note: "z" }, a: { note: "a", style: { fg: "red", bg: "blue" } } } }, [C]: { note: "gone" } }, view: "default", specVersion: "0.1" };
    const keep = (id: string, field?: string): boolean => id !== C && field !== "z";
    expect(formatMarks(marks, keep)).toBe(
      `${JSON.stringify({ specVersion: "0.1", view: "default", records: { [A]: { cells: { a: { style: { bg: "blue", fg: "red" }, note: "a" } } }, [B]: { height: 30, note: "b" } } }, null, 2)}\n`,
    );
    expect((JSON.parse(formatMarks({ specVersion: "0.1", view: "v", records: { [A]: { note: "n", cells: { z: {} } } } }, keep)) as { records: unknown }).records).toEqual({ [A]: { note: "n" } });
  });
});

describe("serializeWorkbook の View・marks・その他のパート", () => {
  const VIEW = { specVersion: "0.1", name: "default", mode: "treeGrid", columns: [{ field: "$title", width: 240 }, { field: "name" }] };
  const MARKS = {
    specVersion: "0.1",
    view: "default",
    records: { [B]: { note: "b" }, [A]: { note: "a", cells: { name: { note: "x" }, nope: { note: "y" } } }, [C]: { note: "missing" } },
  };
  const parts = (): PartMap =>
    workbook([line(item(A)), line(item(B))].join("\n") + "\n", { views: ["views/default.view.json"], marks: ["views/default.marks.json"] }, {
      "views/default.view.json": JSON.stringify(VIEW),
      "views/default.marks.json": JSON.stringify(MARKS),
      "docs/a.md": "# メモ\r\n",
    });

  test("View を書き直し、marks から存在しないレコード・フィールドの項目（V11）を削除する", () => {
    const out = serializeWorkbook(load(parts()));
    expect(out["views/default.view.json"]).toBe(`${JSON.stringify({ specVersion: "0.1", name: "default", mode: "treeGrid", columns: [{ field: "$title" }, { field: "name" }] }, null, 2)}\n`);
    expect(out["views/default.marks.json"]).toBe(
      `${JSON.stringify({ specVersion: "0.1", view: "default", records: { [A]: { note: "a", cells: { name: { note: "x" } } }, [B]: { note: "b" } } }, null, 2)}\n`,
    );
  });

  test("V11 の対象がなければ marks の項目は削除しない", () => {
    const p = parts();
    p["views/default.marks.json"] = JSON.stringify({ specVersion: "0.1", view: "default", records: { [A]: { note: "a" } } });
    expect(JSON.parse(serializeWorkbook(load(p))["views/default.marks.json"] ?? "")).toEqual({ specVersion: "0.1", view: "default", records: { [A]: { note: "a" } } });
  });

  test("スキーマを読めなければ marks の項目は削除しない（並べ替えだけ）", () => {
    const p = parts();
    p["schema.json"] = "{";
    expect(Object.keys((JSON.parse(serializeWorkbook(load(p))["views/default.marks.json"] ?? "") as { records: object }).records)).toEqual([A, B, C]);
  });

  test("構造違反（V16）の View・marks、workbook.json・schema.json・doc はそのまま", () => {
    const p = parts();
    p["views/default.view.json"] = "{ broken";
    p["views/default.marks.json"] = `{"specVersion":"0.1","view":"default","records":{},"extra":1}`;
    const out = serializeWorkbook(load(p));
    for (const path of ["views/default.view.json", "views/default.marks.json", "workbook.json", "schema.json", "docs/a.md"]) expect(out[path]).toBe(p[path]);
  });

  test("パートのキーはパスのコードポイント順", () => {
    expect(Object.keys(serializeWorkbook(load(parts())))).toEqual(["data.jsonl", "docs/a.md", "schema.json", "views/default.marks.json", "views/default.view.json", "workbook.json"]);
  });

  test("同じ入力に対して常に同じ出力", () => {
    expect(serializeWorkbook(load(parts()))).toEqual(serializeWorkbook(load(parts())));
  });
});

describe("contentHash（エンジン API 仕様 §4）", () => {
  test("Host.hash(UTF-8(pack(parts))) である", () => {
    const host = createTestHost();
    const parts = serializeWorkbook(load(exampleParts("param-sheet")));
    expect(contentHash(parts, host)).toBe(sha256Hex(encodeUtf8(pack(parts))));
    expect(contentHash(parts, host)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("既知の値と一致する（Node とブラウザで同じ）", () => {
    const parts = { "workbook.json": "{}\n", "data.jsonl": `{"name":"日本語😀"}\n` };
    // pack(parts) をファイルに書き、sha256sum で求めた値（UTF-8・BOM なし）。
    expect(pack(parts)).toBe('%%tsheet 0.1\n%%part workbook.json\n{}\n%%part data.jsonl\n{"name":"日本語😀"}\n%%end\n');
    expect(contentHash(parts, createTestHost())).toBe("a203320c1ecaf1d570a0f833f25c001cfeea8e02ec1ec2443482a44825d24cf0");
  });

  test("孤立サロゲートは U+FFFD として符号化する", () => {
    const host = createTestHost();
    expect(contentHash({ "workbook.json": "{}", "docs/a.md": "\uD83D" }, host)).toBe(contentHash({ "workbook.json": "{}", "docs/a.md": "�" }, host));
  });
});
