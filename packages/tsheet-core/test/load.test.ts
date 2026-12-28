import { describe, expect, test } from "vitest";
import { conflictMarkerLines, loadWorkbook, pack, unpack, type Diagnostic, type LoadedWorkbook, type PartMap } from "../src/index.ts";

// サンプルのワークブック。Node とブラウザの両方で動かすため、node:fs ではなく Vite の glob import で読む。
const exampleFiles = import.meta.glob<string>("../../../examples/**", {
  query: "?raw",
  import: "default",
  eager: true,
});

const EXAMPLES = ["param-sheet", "wbs", "budget"] as const;

function exampleParts(name: string): PartMap {
  const prefix = `../../../examples/${name}/`;
  const parts: PartMap = {};
  for (const [file, content] of Object.entries(exampleFiles)) {
    if (file.startsWith(prefix)) parts[file.slice(prefix.length)] = content;
  }
  return parts;
}

// ---------------------------------------------------------------------------
// 小さなワークブック
//   (root) ─ Site（many, required）─ Device（many）─ System（one, required）
//                                                 └ Task（many）─ Task …（maxDepth 2）
// ---------------------------------------------------------------------------
const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: { fields: { fy: { type: "number" } }, children: { Site: { cardinality: "many", required: true } } },
  types: {
    Site: { fields: { name: { type: "string" } }, children: { Device: { cardinality: "many" } } },
    Device: { fields: {}, children: { System: { cardinality: "one", required: true }, Task: { cardinality: "many" } } },
    System: { fields: {} },
    Task: { fields: {}, maxDepth: 2, children: { Task: { cardinality: "many" } } },
  },
};

const MANIFEST = {
  specVersion: "0.1",
  schema: "schema.json",
  data: "data.jsonl",
  views: [],
  docsDir: "docs",
  dataSchemaVersion: 1,
  params: { fy: 2026 },
};

/** n から決まる UUIDv4。 */
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface Rec {
  id: string;
  type: string;
  parent: string | null;
  order: string;
  values?: Record<string, unknown>;
  [k: string]: unknown;
}

const rec = (n: number, type: string, parent: number | null, order = "a0", extra: Partial<Rec> = {}): Rec => ({
  id: id(n),
  type,
  parent: parent === null ? null : id(parent),
  order,
  values: {},
  ...extra,
});

/** 診断が 1 件もない正しいデータ。 */
const VALID: Rec[] = [rec(1, "Site", null), rec(2, "Device", 1), rec(3, "System", 2), rec(4, "Task", 2), rec(5, "Task", 4)];

function jsonl(records: readonly Rec[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

function workbook(opts: { records?: readonly Rec[]; schema?: unknown; manifest?: unknown; extra?: PartMap } = {}): PartMap {
  return {
    "workbook.json": JSON.stringify(opts.manifest ?? MANIFEST, null, 2),
    "schema.json": JSON.stringify(opts.schema ?? SCHEMA, null, 2),
    "data.jsonl": jsonl(opts.records ?? VALID),
    ...opts.extra,
  };
}

function loaded(parts: PartMap, unpackDiagnostics?: Diagnostic[]): LoadedWorkbook {
  const result = loadWorkbook(parts, unpackDiagnostics === undefined ? {} : { unpackDiagnostics });
  if (!result.ok) throw new Error(`開けなかった: ${JSON.stringify(result.errors)}`);
  return result.value;
}

const codesOf = (ds: readonly Diagnostic[]): string[] => ds.map((d) => d.code);
const ofCode = (w: LoadedWorkbook, code: string): Diagnostic[] => w.diagnostics.filter((d) => d.code === code);

describe("サンプルのワークブック", () => {
  test.each(EXAMPLES)("%s は error なし・読み取り専用でなく開ける", (name) => {
    const w = loaded(exampleParts(name));
    expect(w.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(w.readOnly).toBe(false);
    expect(w.readOnlyReason).toBeUndefined();
    expect(w.schema).toBeDefined();
    expect(w.nodes.length).toBeGreaterThan(0);
    expect(w.records).toEqual(w.nodes);
    expect(w.invalidLines).toEqual([]);
  });

  test.each(EXAMPLES)("%s を pack → unpack しても同じ結果になる", (name) => {
    const parts = exampleParts(name);
    const { parts: unpacked, diagnostics } = unpack(pack(parts));
    expect(diagnostics).toEqual([]);
    const w = loaded(unpacked, diagnostics);
    expect(w.readOnly).toBe(false);
    expect(w.nodes).toEqual(loaded(parts).nodes);
  });
});

describe("正しい小さなワークブック", () => {
  test("診断なしで開け、マニフェストとレコードを返す", () => {
    const w = loaded(workbook());
    expect(w.diagnostics).toEqual([]);
    expect(w.readOnly).toBe(false);
    expect(w.manifest.params).toEqual({ fy: 2026 });
    expect(w.manifest.settings).toEqual({});
    expect(w.manifest.marks).toEqual([]);
    expect(w.nodes.map((n) => n.line)).toEqual([1, 2, 3, 4, 5]);
  });

  test("Result の diagnostics は value.diagnostics と同じ", () => {
    const result = loadWorkbook(workbook({ records: [...VALID, rec(9, "Nope", null, "b0")] }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.diagnostics).toEqual(result.value.diagnostics);
  });

  test("読み込み時にシステム項目を補わない", () => {
    const withSystem = rec(1, "Site", null, "a0", { created: "2026-01-01T00:00:00Z", createdBy: "a@example.com" });
    const w = loaded(workbook({ records: [withSystem, ...VALID.slice(1)] }));
    const site = w.nodes[0];
    expect(site).toMatchObject({ created: "2026-01-01T00:00:00Z", createdBy: "a@example.com" });
    expect(site && Object.hasOwn(site, "updated")).toBe(false);
    expect(site && Object.hasOwn(site, "updatedBy")).toBe(false);
    const device = w.nodes[1];
    expect(device && ["created", "updated", "createdBy", "updatedBy"].some((k) => Object.hasOwn(device, k))).toBe(false);
  });

  test("BOM と CRLF を受理する", () => {
    const parts = workbook();
    parts["data.jsonl"] = "﻿" + (parts["data.jsonl"] ?? "").replaceAll("\n", "\r\n");
    parts["workbook.json"] = "﻿" + (parts["workbook.json"] ?? "");
    const w = loaded(parts);
    // 読み込みは受理し、次回の保存で正規化されることだけを D20 で知らせる。
    expect(w.diagnostics.map((d) => [d.code, d.detail])).toEqual([["D20", { reason: "layout", causes: ["bom", "crlf"] }]]);
    expect(w.nodes).toHaveLength(5);
  });
});

describe("D24（workbook.json）では開けない", () => {
  test("workbook.json が無い", () => {
    const parts = workbook();
    delete parts["workbook.json"];
    const result = loadWorkbook(parts);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(codesOf(result.errors)).toEqual(["D24"]);
      expect(result.errors[0]?.detail).toEqual({ reason: "missing" });
    }
  });

  test("JSON の構文エラー", () => {
    const result = loadWorkbook(workbook({ extra: { "workbook.json": "{" } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(codesOf(result.errors)).toEqual(["D24"]);
  });

  test("メタスキーマへの違反", () => {
    const result = loadWorkbook(workbook({ manifest: { ...MANIFEST, dataSchemaVersion: 0 } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(new Set(codesOf(result.errors))).toEqual(new Set(["D24"]));
  });

  test("コンフリクトマーカーを含む → D22 と D24 で開けない", () => {
    const manifest = JSON.stringify(MANIFEST, null, 2).replace('  "docsDir": "docs",', '<<<<<<< HEAD\n  "docsDir": "docs",\n=======\n  "docsDir": "doc",\n>>>>>>> other');
    const result = loadWorkbook(workbook({ extra: { "workbook.json": manifest } }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(codesOf(result.errors)).toEqual(["D22", "D22", "D22", "D24"]);
      expect(result.errors.slice(0, 3).map((d) => d.at)).toEqual([
        { part: "workbook.json", line: 6 },
        { part: "workbook.json", line: 8 },
        { part: "workbook.json", line: 10 },
      ]);
    }
  });

  test("D21 があれば errors の先頭に入れる", () => {
    const d21: Diagnostic = { code: "D21", severity: "error", message: "途切れ", at: { line: 3 } };
    const parts = workbook();
    delete parts["workbook.json"];
    const result = loadWorkbook(parts, { unpackDiagnostics: [d21] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(codesOf(result.errors)).toEqual(["D21", "D24"]);
  });

  test("ほかのパートが壊れていても workbook.json が正しければ開ける", () => {
    const result = loadWorkbook(workbook({ extra: { "schema.json": "{", "data.jsonl": "{\n" } }));
    expect(result.ok).toBe(true);
  });
});

describe("マニフェストの schema / data が指すパートから読む", () => {
  test("固定名でないパスでも読める", () => {
    const base = workbook();
    const parts: PartMap = {
      "workbook.json": JSON.stringify({ ...MANIFEST, schema: "model/schema.json", data: "model/data.jsonl" }),
      "model/schema.json": base["schema.json"] ?? "",
      "model/data.jsonl": base["data.jsonl"] ?? "",
    };
    const w = loaded(parts);
    expect(w.diagnostics).toEqual([]);
    expect(w.nodes).toHaveLength(5);
  });

  test("固定名のパートがあっても、マニフェストが指さなければ読まない", () => {
    const parts = workbook({ manifest: { ...MANIFEST, data: "other.jsonl" } });
    const w = loaded(parts);
    expect(w.nodes).toEqual([]);
  });

  test("スキーマのパートが無い → S14（missing）で読み取り専用。D04・D05 は検査する", () => {
    const parts = workbook({ records: [...VALID, rec(9, "Site", 99, "b0")] });
    delete parts["schema.json"];
    const w = loaded(parts);
    expect(w.schema).toBeUndefined();
    expect(w.readOnly).toBe(true);
    expect(w.readOnlyReason).toBe("schemaError");
    expect(codesOf(w.diagnostics)).toEqual(["S14", "D04"]);
    expect(w.diagnostics[0]).toMatchObject({ at: { part: "schema.json" }, detail: { reason: "missing" } });
  });

  test("データのパートが無い → 0 件のデータとして開く（D08 のみ）", () => {
    const parts = workbook();
    delete parts["data.jsonl"];
    const w = loaded(parts);
    expect(w.readOnly).toBe(false);
    expect(w.nodes).toEqual([]);
    expect(codesOf(w.diagnostics)).toEqual(["D08"]);
  });
});

describe("D01（レコードの構造）", () => {
  test("JSON の構文エラー・形式違反・空行は D01（行番号付き）で、読めなかった行として残す", () => {
    const parts = workbook();
    parts["data.jsonl"] = jsonl(VALID) + "{bad\n" + "\n" + JSON.stringify({ id: "x", type: "Site", parent: null, order: "a0", values: {} }) + "\n";
    const w = loaded(parts);
    const d01 = ofCode(w, "D01");
    expect(d01.map((d) => d.at?.line)).toEqual([6, 7, 8]);
    expect(w.invalidLines.map((l) => l.line)).toEqual([6, 7, 8]);
    expect(w.invalidLines[0]?.text).toBe("{bad");
    expect(w.nodes).toHaveLength(5);
    expect(w.readOnly).toBe(false);
  });

  test("正しい行は D01 にならない", () => {
    expect(ofCode(loaded(workbook()), "D01")).toEqual([]);
  });
});

describe("D02（id の重複）", () => {
  test("2 件目以降を D02 にし、構造検証は最初のものを使う", () => {
    const dup = rec(2, "Site", null, "b0");
    const w = loaded(workbook({ records: [...VALID, dup] }));
    const d02 = ofCode(w, "D02");
    expect(d02).toHaveLength(1);
    expect(d02[0]).toMatchObject({ at: { node: id(2), line: 6 }, detail: { firstLine: 2 } });
    expect(w.records).toHaveLength(6);
    expect(w.nodes).toHaveLength(5);
    expect(w.nodes[1]?.type).toBe("Device");
  });

  test("重複がなければ D02 はない", () => {
    expect(ofCode(loaded(workbook()), "D02")).toEqual([]);
  });
});

describe("D03（型がスキーマに無い）", () => {
  test("未知の型は D03。Root も D03", () => {
    const w = loaded(workbook({ records: [...VALID, rec(9, "Nope", null, "b0"), rec(10, "Root", null, "c0")] }));
    expect(ofCode(w, "D03").map((d) => d.at?.node)).toEqual([id(9), id(10)]);
    // 型が不明なノードは D06 にしない
    expect(ofCode(w, "D06")).toEqual([]);
  });

  test("既知の型は D03 にならない", () => {
    expect(ofCode(loaded(workbook()), "D03")).toEqual([]);
  });
});

describe("D04（親の不在）", () => {
  test("存在しない親は D04", () => {
    const w = loaded(workbook({ records: [...VALID, rec(9, "Device", 99, "b0")] }));
    expect(ofCode(w, "D04")).toEqual([
      expect.objectContaining({ at: { node: id(9), type: "Device", part: "data.jsonl", line: 6 }, detail: { reason: "missingParent", parent: id(99) } }),
    ]);
  });

  test("ルート直下（parent: null）と存在する親は D04 にならない", () => {
    expect(ofCode(loaded(workbook()), "D04")).toEqual([]);
  });
});

describe("D05（親子の循環）", () => {
  test("循環の上の各ノードに D05。detail.cycle は最小の id から始まる", () => {
    const w = loaded(
      workbook({
        records: [...VALID, rec(12, "Task", 11, "b0"), rec(11, "Task", 13, "b0"), rec(13, "Task", 12, "b0"), rec(14, "Task", 13, "c0")],
      }),
    );
    const d05 = ofCode(w, "D05");
    expect(d05.map((d) => d.at?.node).sort()).toEqual([id(11), id(12), id(13)]);
    for (const d of d05) expect(d.detail?.["cycle"]).toEqual([id(11), id(13), id(12)]);
    // 循環にぶら下がるノード（14）は D05 にしない。循環上のノードは D06・D09 の対象外。
    expect(d05.some((d) => d.at?.node === id(14))).toBe(false);
    expect(ofCode(w, "D06").filter((d) => [id(11), id(12), id(13)].includes(d.at?.node ?? ""))).toEqual([]);
  });

  test("自分自身を親にするノードも D05", () => {
    const w = loaded(workbook({ records: [...VALID, rec(9, "Task", 9, "b0")] }));
    const d05 = ofCode(w, "D05");
    expect(d05.map((d) => [d.at?.node, d.detail])).toEqual([[id(9), { reason: "cycle", cycle: [id(9)] }]]);
  });

  test("循環がなければ D05 はない", () => {
    expect(ofCode(loaded(workbook()), "D05")).toEqual([]);
  });
});

describe("D06（置けない型）", () => {
  test("その親の下に置けない型は D06。ルート直下も判定する", () => {
    const w = loaded(workbook({ records: [...VALID, rec(9, "Device", null, "b0"), rec(10, "Site", 2, "b0")] }));
    expect(ofCode(w, "D06").map((d) => [d.at?.node, d.detail?.["parentType"]])).toEqual([
      [id(9), "Root"],
      [id(10), "Device"],
    ]);
  });

  test("子ルールに合う型は D06 にならない", () => {
    expect(ofCode(loaded(workbook()), "D06")).toEqual([]);
  });
});

describe("D07（cardinality: one の子が 2 件以上）", () => {
  test("(order, id) の順で 2 件目以降に D07", () => {
    const w = loaded(workbook({ records: [...VALID, rec(9, "System", 2, "Z0"), rec(8, "System", 2, "b0")] }));
    // 並び：9（Z0） < 3（a0） < 8（b0）
    expect(ofCode(w, "D07").map((d) => d.at?.node)).toEqual([id(3), id(8)]);
    expect(ofCode(w, "D07")[0]?.detail).toEqual({ reason: "cardinalityOne", parent: id(2), count: 3 });
  });

  test("1 件なら D07 はない（many の子は何件でもよい）", () => {
    const w = loaded(workbook({ records: [...VALID, rec(9, "Task", 2, "b0"), rec(10, "Task", 2, "c0")] }));
    expect(ofCode(w, "D07")).toEqual([]);
  });
});

describe("D08（required の子が無い）", () => {
  test("one の required の子が無いノードに D08", () => {
    const w = loaded(workbook({ records: [...VALID, rec(9, "Device", 1, "b0")] }));
    const d08 = ofCode(w, "D08");
    expect(d08.map((d) => [d.at?.node, d.detail])).toEqual([[id(9), { reason: "requiredChildMissing", parent: id(9), child: "System" }]]);
  });

  test("ルートの many の required の子が無い → ルートに D08", () => {
    const w = loaded(workbook({ records: [] }));
    expect(ofCode(w, "D08")).toEqual([
      expect.objectContaining({ at: { type: "Root", part: "data.jsonl" }, detail: { reason: "requiredChildMissing", parent: null, child: "Site" } }),
    ]);
  });

  test("required の子があれば D08 はない", () => {
    expect(ofCode(loaded(workbook()), "D08")).toEqual([]);
  });
});

describe("D09（maxDepth の超過）", () => {
  test("同じ型が maxDepth を超えて連続する各ノードに D09", () => {
    const w = loaded(workbook({ records: [...VALID, rec(6, "Task", 5), rec(7, "Task", 6)] }));
    expect(ofCode(w, "D09").map((d) => [d.at?.node, d.detail?.["depth"]])).toEqual([
      [id(6), 3],
      [id(7), 4],
    ]);
    expect(ofCode(w, "D09")[0]?.detail).toMatchObject({ maxDepth: 2 });
  });

  test("maxDepth ちょうどなら D09 はない", () => {
    expect(ofCode(loaded(workbook()), "D09")).toEqual([]);
  });
});

describe("D19（dataSchemaVersion の不一致）", () => {
  test("不一致なら D19 で読み取り専用（versionMismatch）", () => {
    const w = loaded(workbook({ manifest: { ...MANIFEST, dataSchemaVersion: 2 } }));
    expect(codesOf(w.diagnostics)).toEqual(["D19"]);
    expect(w.diagnostics[0]).toMatchObject({ at: { part: "workbook.json" }, detail: { dataSchemaVersion: 2, schemaVersion: 1 } });
    expect(w.readOnly).toBe(true);
    expect(w.readOnlyReason).toBe("versionMismatch");
  });

  test("一致すれば D19 はない", () => {
    expect(ofCode(loaded(workbook()), "D19")).toEqual([]);
  });

  test("スキーマを読めないときは検査しない", () => {
    const w = loaded(workbook({ manifest: { ...MANIFEST, dataSchemaVersion: 2 }, extra: { "schema.json": "{" } }));
    expect(ofCode(w, "D19")).toEqual([]);
  });
});

describe("D22（コンフリクトマーカー）", () => {
  const conflicted =
    jsonl(VALID) +
    "<<<<<<< HEAD\n" +
    JSON.stringify(rec(9, "Site", null, "b0", { values: { name: "a" } })) +
    "\n=======\n" +
    JSON.stringify(rec(9, "Site", null, "b0", { values: { name: "b" } })) +
    "\n>>>>>>> feature\n";

  test("data.jsonl のマーカーの行ごとに D22。マーカーの行は D01 にしない", () => {
    const parts = workbook();
    parts["data.jsonl"] = conflicted;
    const w = loaded(parts);
    expect(ofCode(w, "D22").map((d) => d.at)).toEqual([
      { part: "data.jsonl", line: 6 },
      { part: "data.jsonl", line: 8 },
      { part: "data.jsonl", line: 10 },
    ]);
    expect(ofCode(w, "D01")).toEqual([]);
    expect(ofCode(w, "D02")).toHaveLength(1);
    expect(w.invalidLines.map((l) => l.line)).toEqual([6, 8, 10]);
    expect(w.readOnly).toBe(true);
    expect(w.readOnlyReason).toBe("conflictMarkers");
  });

  test("ほかのパート（docs など）のマーカーも D22", () => {
    const w = loaded(workbook({ extra: { "docs/x/notes.md": "a\n<<<<<<< ours\nb\n=======\nc\n>>>>>>> theirs\n" } }));
    expect(ofCode(w, "D22").map((d) => d.at)).toEqual([
      { part: "docs/x/notes.md", line: 2 },
      { part: "docs/x/notes.md", line: 4 },
      { part: "docs/x/notes.md", line: 6 },
    ]);
    expect(w.readOnlyReason).toBe("conflictMarkers");
  });

  test("Markdown の見出しの下線（======= だけ）や、マーカーに似た行は D22 にしない", () => {
    const w = loaded(workbook({ extra: { "docs/x/notes.md": "見出し\n=======\n<<<<<<<<\n>>>>>>>x\n" } }));
    expect(ofCode(w, "D22")).toEqual([]);
    expect(w.readOnly).toBe(false);
  });

  test("conflictMarkerLines：|||||||（diff3）とタブ・行末も認める", () => {
    expect(conflictMarkerLines("<<<<<<<\n|||||||\tbase\n=======\n>>>>>>> x\n")).toEqual([1, 2, 3, 4]);
    expect(conflictMarkerLines("=======\n")).toEqual([]);
    expect(conflictMarkerLines("")).toEqual([]);
  });
});

describe("readOnly と readOnlyReason", () => {
  test("S 系の error → schemaError", () => {
    const schema = { ...SCHEMA, root: { ...SCHEMA.root, children: { Nope: { cardinality: "many" } } } };
    const w = loaded(workbook({ schema }));
    expect(w.diagnostics.some((d) => d.code.startsWith("S") && d.severity === "error")).toBe(true);
    expect(w.readOnly).toBe(true);
    expect(w.readOnlyReason).toBe("schemaError");
  });

  test("S 系の warning だけなら読み取り専用にしない", () => {
    const schema = { ...SCHEMA, types: { ...SCHEMA.types, Orphan: { fields: {} } } };
    const w = loaded(workbook({ schema }));
    expect(codesOf(w.diagnostics)).toEqual(["S02"]);
    expect(w.readOnly).toBe(false);
  });

  test("D01〜D09 の error だけなら読み取り専用にしない", () => {
    const w = loaded(workbook({ records: [...VALID, rec(9, "Device", 99, "b0")] }));
    expect(w.diagnostics.length).toBeGreaterThan(0);
    expect(w.readOnly).toBe(false);
  });

  test("D21 → truncated（診断を diagnostics の先頭に含める）", () => {
    const d21: Diagnostic = { code: "D21", severity: "error", message: "途切れ", at: { line: 3 } };
    const w = loaded(workbook(), [d21]);
    expect(w.diagnostics[0]).toBe(d21);
    expect(w.readOnlyReason).toBe("truncated");
  });

  test("優先順：truncated → conflictMarkers → schemaError → versionMismatch", () => {
    const d21: Diagnostic = { code: "D21", severity: "error", message: "途切れ" };
    const badSchema = { ...SCHEMA, schemaVersion: 3, root: { ...SCHEMA.root, children: { Nope: { cardinality: "many" } } } };
    const marker = { "docs/a.md": "<<<<<<< x\n" };
    const all = workbook({ schema: badSchema, manifest: { ...MANIFEST, dataSchemaVersion: 2 }, extra: marker });
    expect(loaded(all, [d21]).readOnlyReason).toBe("truncated");
    expect(loaded(all).readOnlyReason).toBe("conflictMarkers");
    const noMarker = workbook({ schema: badSchema, manifest: { ...MANIFEST, dataSchemaVersion: 2 } });
    expect(loaded(noMarker).readOnlyReason).toBe("schemaError");
    expect(codesOf(loaded(noMarker).diagnostics)).toContain("D19");
    expect(loaded(workbook({ manifest: { ...MANIFEST, dataSchemaVersion: 2 } })).readOnlyReason).toBe("versionMismatch");
  });
});

describe("決定性", () => {
  test("パートのキーの順序によらず同じ診断を返す", () => {
    const parts = workbook({
      records: [...VALID, rec(9, "Device", 99, "b0"), rec(10, "Nope", null, "c0")],
      extra: { "docs/b.md": "<<<<<<< x\n", "docs/a.md": ">>>>>>> y\n" },
    });
    const reversed: PartMap = {};
    for (const key of Object.keys(parts).reverse()) reversed[key] = parts[key] ?? "";
    expect(loaded(reversed).diagnostics).toEqual(loaded(parts).diagnostics);
    expect(ofCode(loaded(parts), "D22").map((d) => d.at?.part)).toEqual(["docs/a.md", "docs/b.md"]);
  });
});

describe("D10（保存値の型・制約）", () => {
  // Site に型ごとのフィールドを足したスキーマ。
  const schemaWithFields = (): unknown => ({
    ...SCHEMA,
    root: { ...SCHEMA.root, fields: { fy: { type: "number", integer: true } } },
    types: {
      ...SCHEMA.types,
      Site: {
        ...SCHEMA.types.Site,
        fields: {
          name: { type: "string" },
          cost: { type: "decimal", scale: 2 },
          tags: { type: "enum", multiple: true, values: [{ value: "a" }, { value: "b" }] },
          day: { type: "date" },
        },
      },
    },
  });
  const site = (values: Record<string, unknown>): Rec[] => [rec(1, "Site", null, "a0", { values }), ...VALID.slice(1)];

  test("正規化できる値・null は D10 にならず、レコードの値は書き換えない", () => {
    const values = { name: "", cost: "1.5", tags: ["b", "a"], day: null };
    const w = loaded(workbook({ schema: schemaWithFields(), records: site(values) }));
    // 正規化すると変わる行なので D20（保存時に正規化される）だけが出る。
    expect(codesOf(w.diagnostics)).toEqual(["D20"]);
    expect(w.nodes[0]?.values).toEqual(values);
  });

  test("違反ごとに D10 を報告し、位置と値を付ける", () => {
    const w = loaded(workbook({ schema: schemaWithFields(), records: site({ name: 1, cost: "1.234", tags: ["a", "a"], day: "2026-02-30" }) }));
    expect(codesOf(w.diagnostics)).toEqual(["D10", "D10", "D10", "D10", "D20"]);
    expect(ofCode(w, "D10").map((d) => d.detail)).toEqual([
      { reason: "jsonType", value: 1 },
      { reason: "scale", value: "1.234" },
      { reason: "duplicate", value: ["a", "a"] },
      { reason: "dateFormat", value: "2026-02-30" },
    ]);
    expect(w.diagnostics[1]).toMatchObject({ severity: "error", at: { node: id(1), field: "cost", part: "data.jsonl", line: 1 } });
    expect(w.nodes[0]?.values["cost"]).toBe("1.234");
    expect(w.readOnly).toBe(false);
  });

  test("params の値も検査する（workbook.json の位置）", () => {
    const w = loaded(workbook({ schema: schemaWithFields(), manifest: { ...MANIFEST, params: { fy: 2026.5 } } }));
    const d10 = ofCode(w, "D10");
    expect(d10).toHaveLength(1);
    expect(d10[0]).toMatchObject({ at: { field: "fy", part: "workbook.json" }, detail: { reason: "integer", value: 2026.5 } });
    expect(d10[0]?.at && Object.hasOwn(d10[0].at, "node")).toBe(false);
    expect(loaded(workbook({ schema: schemaWithFields() })).diagnostics).toEqual([]);
  });

  test("params → レコードの順で、木構造の診断の後に並ぶ", () => {
    const records = [...site({ day: "x" }), rec(9, "Nope", null, "b0", { values: { day: "x" } })];
    const w = loaded(workbook({ schema: schemaWithFields(), records, manifest: { ...MANIFEST, params: { fy: "2026" } } }));
    expect(codesOf(w.diagnostics)).toEqual(["D03", "D10", "D10"]);
    expect(ofCode(w, "D10").map((d) => d.at?.part)).toEqual(["workbook.json", "data.jsonl"]);
  });

  test("スキーマにないフィールド・スキーマにない型のレコードは対象外", () => {
    const w = loaded(workbook({ schema: schemaWithFields(), records: site({ extra: 1, name: "x" }) }));
    expect(ofCode(w, "D10")).toEqual([]);
  });

  test("id が重複したレコードは最初のものだけを検査する", () => {
    const records = [...site({ day: "2026-01-01" }), rec(1, "Site", null, "a1", { values: { day: "bad" } })];
    const w = loaded(workbook({ schema: schemaWithFields(), records }));
    // 重複した行が id 順に並んでいないので、行の並びの D20 も出る。
    expect(codesOf(w.diagnostics)).toEqual(["D02", "D20"]);
  });

  test("スキーマを読めないときは検査しない", () => {
    const w = loaded(workbook({ schema: { specVersion: "0.1" }, records: site({ name: 1 }) }));
    expect(ofCode(w, "D10")).toEqual([]);
  });

  test("孤立サロゲートを含む string は D10（JSON のエスケープから）", () => {
    const parts = workbook({ schema: schemaWithFields() });
    parts["data.jsonl"] = (parts["data.jsonl"] ?? "").replace('"values":{}', '"values":{"name":"a\\ud83d"}');
    const w = loaded(parts);
    expect(ofCode(w, "D10").map((d) => d.detail?.["reason"])).toEqual(["loneSurrogate"]);
    expect(w.nodes[0]?.values["name"]).toBe("a\ud83d");
  });
});

describe("D15（スキーマにないフィールド）", () => {
  // Site に計算フィールドと doc を足したスキーマ。
  const schema = {
    ...SCHEMA,
    types: {
      ...SCHEMA.types,
      Site: {
        ...SCHEMA.types.Site,
        fields: { name: { type: "string" }, label: { type: "string", formula: "name" }, notes: { type: "doc" } },
      },
    },
  };
  const site = (values: Record<string, unknown>): Rec[] => [rec(1, "Site", null, "a0", { values }), ...VALID.slice(1)];

  test("レコードのフィールドごとに 1 件の warning を、入力の順で報告する", () => {
    const records = [...site({ zzz: 1, name: "x", aaa: null }), rec(6, "Task", 2, "b0", { values: { zzz: ["a"] } })];
    const w = loaded(workbook({ schema, records }));
    const d15 = ofCode(w, "D15");
    expect(d15.map((d) => [d.severity, d.at, d.detail])).toEqual([
      ["warning", { node: id(1), field: "zzz", part: "data.jsonl", line: 1 }, { reason: "unknownField", value: 1 }],
      ["warning", { node: id(1), field: "aaa", part: "data.jsonl", line: 1 }, { reason: "unknownField", value: null }],
      ["warning", { node: id(6), field: "zzz", part: "data.jsonl", line: 6 }, { reason: "unknownField", value: ["a"] }],
    ]);
  });

  test("値を書き換えず、読み取り専用にもしない", () => {
    const values = { extra: "", name: "x" };
    const w = loaded(workbook({ schema, records: site(values) }));
    expect(ofCode(w, "D15")).toHaveLength(1);
    expect(w.nodes[0]?.values).toEqual(values);
    expect(w.readOnly).toBe(false);
  });

  test("Object.prototype にある名前のキーも対象にする", () => {
    const w = loaded(workbook({ schema, records: site({ constructor: 1, toString: 2 }) }));
    expect(ofCode(w, "D15").map((d) => d.at?.field)).toEqual(["constructor", "toString"]);
  });

  test("D10 の後、D18 の前に並ぶ", () => {
    const w = loaded(workbook({ schema, records: site({ extra: 1, name: 1, notes: "docs/none.md" }) }));
    expect(codesOf(w.diagnostics).filter((c) => c !== "D20")).toEqual(["D10", "D15", "D18"]);
  });

  test("定義のあるフィールドは、計算フィールドの保存値を含めて対象外", () => {
    const w = loaded(workbook({ schema, records: site({ name: "x", label: "y" }) }));
    expect(ofCode(w, "D15")).toEqual([]);
  });

  test("スキーマにない型のレコードは D03 だけ", () => {
    const w = loaded(workbook({ schema, records: [...VALID, rec(9, "Nope", null, "b0", { values: { extra: 1 } })] }));
    expect(codesOf(w.diagnostics)).toEqual(["D03"]);
  });

  test("params の未知のキーは S13 だけ", () => {
    const w = loaded(workbook({ schema, manifest: { ...MANIFEST, params: { fy: 2026, extra: 1 } } }));
    expect(codesOf(w.diagnostics)).toEqual(["S13"]);
  });

  test("id が重複したレコードは最初のものだけを検査する", () => {
    const w = loaded(workbook({ schema, records: [...VALID, rec(1, "Site", null, "a1", { values: { extra: 1 } })] }));
    expect(ofCode(w, "D02")).toHaveLength(1);
    expect(ofCode(w, "D15")).toEqual([]);
  });

  test("スキーマを読めないときは検査しない", () => {
    const w = loaded(workbook({ schema: { specVersion: "0.1" }, records: site({ extra: 1 }) }));
    expect(ofCode(w, "D15")).toEqual([]);
  });

  test.each(EXAMPLES)("サンプルの %s には出ない", (name) => {
    expect(ofCode(loaded(exampleParts(name)), "D15")).toEqual([]);
  });
});

describe("D18（doc のパス）", () => {
  // ルートと Site に doc フィールドを足したスキーマ。
  const schemaWithDoc = (): unknown => ({
    ...SCHEMA,
    root: { ...SCHEMA.root, fields: { fy: { type: "number" }, memo: { type: "doc" } } },
    types: {
      ...SCHEMA.types,
      Site: { ...SCHEMA.types.Site, fields: { name: { type: "string" }, notes: { type: "doc" }, spec: { type: "doc" } } },
    },
  });
  const site = (values: Record<string, unknown>): Rec[] => [rec(1, "Site", null, "a0", { values }), ...VALID.slice(1)];
  const notesPath = `docs/${id(1)}/notes.md`;
  const docs = (...paths: string[]): PartMap => Object.fromEntries(paths.map((p) => [p, "# 本文\n"]));
  const reasons = (w: LoadedWorkbook): unknown[] => ofCode(w, "D18").map((d) => d.detail?.["reason"]);

  test("docsDir の下にあり本文が存在するパスは D18 にならない", () => {
    const w = loaded(workbook({ schema: schemaWithDoc(), records: site({ notes: notesPath }), extra: docs(notesPath) }));
    expect(w.diagnostics).toEqual([]);
    expect(w.nodes[0]?.values["notes"]).toBe(notesPath);
  });

  test("既定の場所（docsDir/<recordId>/<fieldId>.md）と違っても docsDir の下なら受理する", () => {
    const records = site({ notes: "docs/shared/a.txt", spec: `docs/${id(2)}/notes.md` });
    const w = loaded(workbook({ schema: schemaWithDoc(), records, extra: docs("docs/shared/a.txt", `docs/${id(2)}/notes.md`) }));
    expect(w.diagnostics).toEqual([]);
  });

  test("null・未設定・スキーマにないフィールド・doc 以外の型のフィールドは対象外", () => {
    expect(loaded(workbook({ schema: schemaWithDoc(), records: site({ notes: null }) })).diagnostics).toEqual([]);
    expect(loaded(workbook({ schema: schemaWithDoc(), records: site({}) })).diagnostics).toEqual([]);
    expect(reasons(loaded(workbook({ schema: schemaWithDoc(), records: site({ other: "../x.md" }) })))).toEqual([]);
    expect(reasons(loaded(workbook({ schema: schemaWithDoc(), records: site({ name: "../x.md" }) })))).toEqual([]);
  });

  test("文字列でない値は D10 だけで、D18 にしない", () => {
    const w = loaded(workbook({ schema: schemaWithDoc(), records: site({ notes: 1 }) }));
    expect(codesOf(w.diagnostics)).toEqual(["D10"]);
  });

  test.each([
    ["docs/../secret.md", "dotDot"],
    ["../outside.md", "dotDot"],
    ["docs/a..b.md", "dotDot"],
    ["", "invalidPath"],
    ["/docs/a.md", "invalidPath"],
    ["docs\\a.md", "invalidPath"],
    ["docs//a.md", "invalidPath"],
    ["docs/./a.md", "invalidPath"],
    ["docs/", "invalidPath"],
    ["docs/a\u0000.md", "invalidPath"],
    ["notes/a.md", "outsideDocsDir"],
    ["docs", "outsideDocsDir"],
    ["docsx/a.md", "outsideDocsDir"],
    ["views/a.md", "outsideDocsDir"],
    ["docs/missing.md", "missing"],
  ])("%j は D18（%s）", (path, reason) => {
    // 本文のパートを置いても、パスが不正なら D18（存在しないものを除く）。
    const extra = reason === "missing" ? {} : { [path]: "x\n" };
    const w = loaded(workbook({ schema: schemaWithDoc(), records: site({ notes: path }), extra }));
    expect(codesOf(w.diagnostics)).toEqual(["D18"]);
    expect(w.diagnostics[0]).toMatchObject({
      severity: "error",
      at: { node: id(1), field: "notes", part: "data.jsonl", line: 1 },
      detail: { reason, path, docsDir: "docs" },
    });
    expect(w.nodes[0]?.values["notes"]).toBe(path);
    expect(w.readOnly).toBe(false);
  });

  test("params の doc も検査する（workbook.json の位置、node なし）", () => {
    const w = loaded(workbook({ schema: schemaWithDoc(), manifest: { ...MANIFEST, params: { fy: 2026, memo: "docs/root/memo.md" } } }));
    const d18 = ofCode(w, "D18");
    expect(d18).toHaveLength(1);
    expect(d18[0]).toMatchObject({ at: { field: "memo", part: "workbook.json" }, detail: { reason: "missing" } });
    expect(d18[0]?.at && Object.hasOwn(d18[0].at, "node")).toBe(false);
    const ok = loaded(workbook({ schema: schemaWithDoc(), manifest: { ...MANIFEST, params: { fy: 2026, memo: "docs/root/memo.md" } }, extra: docs("docs/root/memo.md") }));
    expect(ok.diagnostics).toEqual([]);
  });

  test("params → レコード（入力の順）→ キーの順で、D10 の後に並ぶ", () => {
    const records = [...site({ spec: "x.md", notes: "y.md", name: 1 }), rec(9, "Nope", null, "b0", { values: { notes: "z.md" } })];
    const w = loaded(workbook({ schema: schemaWithDoc(), records, manifest: { ...MANIFEST, params: { fy: 2026, memo: "m.md" } } }));
    expect(codesOf(w.diagnostics)).toEqual(["D03", "D10", "D18", "D18", "D18", "D20"]);
    expect(ofCode(w, "D18").map((d) => d.at?.field)).toEqual(["memo", "spec", "notes"]);
  });

  test("docsDir の末尾の / は取り除いて比べる。docsDir が別の名前ならそれに従う", () => {
    const records = site({ notes: notesPath });
    expect(loaded(workbook({ schema: schemaWithDoc(), records, manifest: { ...MANIFEST, docsDir: "docs/" }, extra: docs(notesPath) })).diagnostics).toEqual([]);
    const other = loaded(workbook({ schema: schemaWithDoc(), records, manifest: { ...MANIFEST, docsDir: "notes" }, extra: docs(notesPath) }));
    expect(reasons(other)).toEqual(["outsideDocsDir"]);
    const nested = loaded(workbook({ schema: schemaWithDoc(), records: site({ notes: "a/b/x.md" }), manifest: { ...MANIFEST, docsDir: "a/b" }, extra: docs("a/b/x.md") }));
    expect(nested.diagnostics).toEqual([]);
  });

  test("docsDir 自体が不正なら、どの値も D18 になる", () => {
    const cases: [string, string][] = [
      ["", "invalidPath"],
      ["../docs", "dotDot"],
      ["/docs", "invalidPath"],
    ];
    for (const [docsDir, reason] of cases) {
      const path = docsDir === "" ? "/a.md" : `${docsDir}/a.md`;
      const w = loaded(workbook({ schema: schemaWithDoc(), records: site({ notes: path }), manifest: { ...MANIFEST, docsDir }, extra: docs(path) }));
      expect(reasons(w)).toEqual([reason]);
    }
  });

  test("id が重複したレコードは最初のものだけを検査する", () => {
    const records = [...site({ notes: notesPath }), rec(1, "Site", null, "a1", { values: { notes: "../x.md" } })];
    const w = loaded(workbook({ schema: schemaWithDoc(), records, extra: docs(notesPath) }));
    expect(codesOf(w.diagnostics)).toEqual(["D02", "D20"]);
  });

  test("スキーマを読めないときは検査しない", () => {
    const w = loaded(workbook({ schema: { specVersion: "0.1" }, records: site({ notes: "../x.md" }) }));
    expect(ofCode(w, "D18")).toEqual([]);
  });

  test("どの値からも参照されない本文のパートは診断しない", () => {
    const w = loaded(workbook({ schema: schemaWithDoc(), extra: docs("docs/orphan/notes.md") }));
    expect(w.diagnostics).toEqual([]);
  });

  test("単一ファイルから開いても同じ判定になる", () => {
    const parts = workbook({ schema: schemaWithDoc(), records: site({ notes: notesPath, spec: "docs/none.md" }), extra: docs(notesPath) });
    const { parts: unpacked, diagnostics } = unpack(pack(parts));
    expect(diagnostics).toEqual([]);
    expect(reasons(loaded(unpacked))).toEqual(["missing"]);
  });
});
