import { describe, expect, test } from "vitest";
import type { Values } from "../src/api.ts";
import { createEvaluator, createInstance, refCycleDiagnostics, type InstanceNode } from "../src/eval/index.ts";
import { hasSchemaError, loadSchema, loadWorkbook, type SchemaModel } from "../src/index.ts";

// サンプルのワークブック。Node とブラウザの両方で動かすため、node:fs ではなく Vite の glob import で読む。
const exampleFiles = import.meta.glob<string>("../../../examples/*/**/*.{json,jsonl}", { query: "?raw", import: "default", eager: true });

function loadModel(schema: unknown): SchemaModel {
  const r = loadSchema(JSON.stringify(schema));
  if (r.model === undefined || hasSchemaError(r.diagnostics)) throw new Error(`スキーマが不正: ${JSON.stringify(r.diagnostics)}`);
  return r.model;
}

const ref = (target: string[], more: object = {}): object => ({ type: "ref", target, ...more });

const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: { children: { Task: { cardinality: "many" }, Other: { cardinality: "many" } } },
  types: {
    Task: {
      fields: {
        deps: ref(["Task", "Other"], { multiple: true, acyclic: true }),
        next: ref(["Task", "Other"], { acyclic: true }),
        prev: ref(["Task"], { acyclic: true }),
        peer: ref(["Task"]),
        peerOff: ref(["Task"], { acyclic: false }),
        inherited: ref(["Task"], { acyclic: true, inherit: true }),
      },
      children: { Task: { cardinality: "many" } },
    },
    Other: { fields: { next: ref(["Task"], { acyclic: true }) } },
  },
};
const MODEL = loadModel(SCHEMA);

const node = (id: string, values: Values = {}, more: Partial<InstanceNode> = {}): InstanceNode => ({ id, type: "Task", parent: null, values, ...more });

const check = (nodes: readonly InstanceNode[], model = MODEL) => refCycleDiagnostics(model, nodes, createEvaluator(model, createInstance(nodes)));

/** [ノード, フィールド, reason, 循環のノード] の列。 */
const summary = (nodes: readonly InstanceNode[]) =>
  check(nodes).map((d) => {
    const detail = d.detail as { reason: string; nodes: string[] };
    return [d.at?.node, d.at?.field, detail.reason, detail.nodes.join("")];
  });

describe("refCycleDiagnostics：D25 が発生する", () => {
  test("自己参照（単一・複数）", () => {
    expect(check([node("a", { next: "a" })])).toEqual([
      {
        code: "D25",
        severity: "error",
        message: "next：自分自身を参照しています",
        at: { node: "a", type: "Task", field: "next" },
        detail: { reason: "selfReference", nodes: ["a"] },
      },
    ]);
    expect(summary([node("a", { deps: ["a", "b"] }), node("b")])).toEqual([["a", "deps", "selfReference", "a"]]);
  });

  test("2 件の相互参照", () => {
    expect(check([node("a", { next: "b" }), node("b", { next: "a" })])).toEqual(
      ["a", "b"].map((id) => ({
        code: "D25",
        severity: "error",
        message: "next：参照が循環しています（2 件）",
        at: { node: id, type: "Task", field: "next" },
        detail: { reason: "refCycle", nodes: ["a", "b"] },
      })),
    );
  });

  test("3 件の循環。循環を参照するだけのノードと、循環から参照されるだけのノードには出さない", () => {
    const nodes = [node("a", { deps: ["b"] }), node("b", { deps: ["c", "z"] }), node("c", { deps: ["a"] }), node("y", { deps: ["a"] }), node("z")];
    expect(summary(nodes)).toEqual([
      ["a", "deps", "refCycle", "abc"],
      ["b", "deps", "refCycle", "abc"],
      ["c", "deps", "refCycle", "abc"],
    ]);
  });

  test("独立した循環は別々に、重なる循環はまとめて報告する", () => {
    const separate = [node("a", { deps: ["b"] }), node("b", { deps: ["a", "c"] }), node("c", { deps: ["d"] }), node("d", { deps: ["c"] })];
    expect(summary(separate).map((r) => r[3])).toEqual(["ab", "ab", "cd", "cd"]);
    const overlapping = [node("a", { deps: ["b"] }), node("b", { deps: ["a", "c"] }), node("c", { deps: ["b", "c"] })];
    expect(summary(overlapping).map((r) => [r[2], r[3]])).toEqual([["refCycle", "abc"], ["refCycle", "abc"], ["refCycle", "abc"]]);
  });

  test("継承した実効値による循環", () => {
    // b は a の子で、a の値（b）を継承するので自分自身を指す。
    expect(summary([node("a", { inherited: "b" }), node("b", {}, { parent: "a" })])).toEqual([["b", "inherited", "selfReference", "b"]]);
  });

  test("順序はノードの id 順 × フィールドの宣言順で、入力の順によらない", () => {
    const nodes = [node("a", { next: "b", deps: ["a"] }), node("b", { next: "a", prev: "b" }), node("c", { prev: "c" })];
    const expected = [
      ["a", "deps", "selfReference", "a"],
      ["a", "next", "refCycle", "ab"],
      ["b", "next", "refCycle", "ab"],
      ["b", "prev", "selfReference", "b"],
      ["c", "prev", "selfReference", "c"],
    ];
    expect(summary(nodes)).toEqual(expected);
    expect(summary([...nodes].reverse())).toEqual(expected);
  });

  test("長い連鎖でも止まらない", () => {
    const count = 10_000;
    const id = (i: number) => `n${String(i % count).padStart(5, "0")}`;
    const ring = Array.from({ length: count }, (_, i) => node(id(i), { next: id(i + 1) }));
    expect(check(ring)).toHaveLength(count);
    expect(check([...ring.slice(0, -1), node(id(count - 1))])).toEqual([]);
  });
});

describe("refCycleDiagnostics：D25 が発生しない", () => {
  test.each<[string, InstanceNode[]]>([
    ["acyclic の指定がない・false の相互参照と自己参照", [node("a", { peer: "b", peerOff: "a" }), node("b", { peer: "a" })]],
    ["合流はあるが循環しない", [node("a", { deps: ["b", "c"] }), node("b", { deps: ["d"] }), node("c", { deps: ["d"] }), node("d")]],
    ["別のフィールドをまたぐ循環", [node("a", { next: "b" }), node("b", { prev: "a" })]],
    ["別の型の同名のフィールドをまたぐ循環", [node("a", { next: "o" }), node("o", { next: "a" }, { type: "Other" })]],
    ["参照先が存在しない", [node("a", { next: "x", deps: ["x", "y"] })]],
    ["空値・未設定・空配列", [node("a", { next: null, deps: [] }), node("b")]],
    ["保存形式に合わない値", [node("a", { next: 1, deps: "x" })]],
    ["スキーマにない型のノード", [node("a", { next: "a" }, { type: "Unknown" })]],
    ["ノードがない", []],
  ])("%s", (_, nodes) => {
    expect(check(nodes)).toEqual([]);
  });

  test("target に自身の型を含まないフィールドは対象外（自身を指す値は D14）", () => {
    const model = loadModel({ ...SCHEMA, types: { ...SCHEMA.types, Task: { fields: { next: ref(["Other"], { acyclic: true }) } } } });
    expect(check([node("a", { next: "a" })], model)).toEqual([]);
  });
});

describe("サンプル", () => {
  const load = (name: string) => {
    const prefix = `../../../examples/${name}/`;
    const parts = Object.fromEntries(Object.entries(exampleFiles).filter(([p]) => p.startsWith(prefix)).map(([p, text]) => [p.slice(prefix.length), text]));
    const r = loadWorkbook(parts);
    if (!r.ok || r.value.schema === undefined) throw new Error(`${name} を読めない`);
    return { model: r.value.schema, nodes: r.value.nodes as readonly InstanceNode[] };
  };

  test("どのサンプルにも D25 は無い", () => {
    for (const name of ["param-sheet", "budget", "wbs"]) {
      const { model, nodes } = load(name);
      expect(nodes.length, name).toBeGreaterThan(0);
      expect(check(nodes, model), name).toEqual([]);
    }
  });

  test("WBS の先行タスクを循環させると D25 になる", () => {
    const { model, nodes } = load("wbs");
    // to は from に依存している。逆向きの依存を足す。
    const from = "10c57008-2024-46fa-976e-5c3912a4a087";
    const to = "672875d6-45b6-4a9b-92f9-c07a34dc300e";
    const edited = nodes.map((n) => (n.id === from ? { ...n, values: { ...n.values, dependsOn: [to] } } : n));
    expect(check(edited, model).map((d) => [d.at?.node, d.at?.field])).toEqual([[from, "dependsOn"], [to, "dependsOn"]]);
  });

  test("param-sheet の対向 IF は、両側に互いを設定しても D25 にならない", () => {
    const { model, nodes } = load("param-sheet");
    const linked = nodes.find((n) => typeof n.values["uplink"] === "string");
    const peer = linked?.values["uplink"];
    expect(nodes.some((n) => n.id === peer)).toBe(true);
    const edited = nodes.map((n) => (n.id === peer ? { ...n, values: { ...n.values, uplink: linked?.id ?? null } } : n));
    expect(check(edited, model)).toEqual([]);
  });
});

describe("スキーマの acyclic", () => {
  const load = (field: object) => loadSchema(JSON.stringify({ specVersion: "0.1", schemaVersion: 1, root: { children: { T: { cardinality: "many" } } }, types: { T: { fields: { f: field } } } }));
  const acyclicOf = (field: object) => {
    const def = load(field).model?.typeIndex.get("T")?.fieldIndex.get("f");
    return def?.type === "ref" ? def.acyclic : undefined;
  };

  test("true・false・既定（false）", () => {
    expect(acyclicOf(ref(["T"], { acyclic: true }))).toBe(true);
    expect(acyclicOf(ref(["T"], { acyclic: false }))).toBe(false);
    expect(acyclicOf(ref(["T"]))).toBe(false);
  });

  test("boolean 以外の値と、ref 以外のフィールドへの指定は S14", () => {
    for (const field of [ref(["T"], { acyclic: "true" }), { type: "string", acyclic: true }]) {
      expect(new Set(load(field).diagnostics.map((d) => d.code))).toEqual(new Set(["S14"]));
    }
    expect(load({ type: "string" }).diagnostics).toEqual([]);
  });
});
