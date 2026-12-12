import { describe, expect, test } from "vitest";
import { loadSchema, type SchemaModel } from "../src/index.ts";
import { buildDependencyGraph, findDependencyCycles, type DependencyCycle } from "../src/schema/deps.ts";

// 検査用のスキーマの骨格。
//  - Root：子に Task と Group
//  - Task：自己再帰（Task の下に Task）
//  - Group → Item
type Fields = Record<string, unknown>;
interface Parts {
  root?: Fields;
  task?: Fields;
  group?: Fields;
  item?: Fields;
}

function modelOf(parts: Parts): SchemaModel {
  const schema = {
    specVersion: "0.1",
    schemaVersion: 1,
    root: { fields: parts.root ?? {}, children: { Task: { cardinality: "many" }, Group: { cardinality: "many" } } },
    types: {
      Task: { fields: parts.task ?? {}, children: { Task: { cardinality: "many" } } },
      Group: { fields: parts.group ?? {}, children: { Item: { cardinality: "many" } } },
      Item: { fields: parts.item ?? {} },
    },
  };
  const { model } = loadSchema(JSON.stringify(schema));
  if (model === undefined) throw new Error("テスト用スキーマが読めない");
  return model;
}

/** 循環を [reason, "型.フィールド"…] の形にする。 */
function cyclesOf(parts: Parts): [DependencyCycle["reason"], ...string[]][] {
  return findDependencyCycles(buildDependencyGraph(modelOf(parts))).map((c) => [c.reason, ...c.nodes.map((n) => `${n.type}.${n.field}`)]);
}

const num = { type: "number" };

describe("依存グラフの辺と向き", () => {
  test("rollup・inherit・formula・where の辺に、インスタンス上の向きが付く", () => {
    const graph = buildDependencyGraph(
      modelOf({
        root: { owner: { type: "string" }, limit: num, effort: num },
        task: {
          owner: { type: "string", inherit: true },
          effort: { ...num, rollup: { sourceType: "Task", sourceField: "effort", fn: "sum", where: "effort > parent.effort", whenNoSource: "input" } },
          rate: { ...num, rollup: { sourceType: "Task", sourceField: "effort", fn: "wavg", weight: "effort", depth: "descendants", where: "parent.effort > root.limit" } },
          days: { ...num, formula: "effort + parent.effort + root.limit" },
        },
      }),
    );
    const name = (i: number): string => {
      const n = graph.nodes[i];
      return n === undefined ? "?" : `${n.type}.${n.field}`;
    };
    expect(graph.edges.map((e) => [name(e.from), name(e.to), e.direction, e.via])).toEqual([
      // Task.owner：自己再帰の Task と、root.fields へのフォールバック
      ["Task.owner", "Task.owner", "up", "inherit"],
      ["Task.owner", "Root.owner", "up", "inherit"],
      // Task.effort：sourceField は子孫、where の自ノード参照は子孫、where の parent.x は children なので自身
      // （親になりうる Root には辺を作らない。集計対象の親は集計するノード自身に限られる）
      ["Task.effort", "Task.effort", "down", "rollupSource"],
      ["Task.effort", "Task.effort", "same", "rollupWhere"],
      // Task.rate：weight も子孫、descendants の where の parent.x は自身か子孫、root.x は祖先
      ["Task.rate", "Task.effort", "down", "rollupSource"],
      ["Task.rate", "Task.effort", "sameOrDown", "rollupWhere"],
      ["Task.rate", "Root.limit", "up", "rollupWhere"],
      // Task.days：自ノードは同じ、parent.x は親になりうるすべての型（Root と Task）
      ["Task.days", "Task.effort", "same", "formula"],
      ["Task.days", "Root.effort", "up", "formula"],
      ["Task.days", "Task.effort", "up", "formula"],
      ["Task.days", "Root.limit", "up", "formula"],
    ]);
    expect(graph.indexOf("Task", "days")).toBe(graph.nodes.findIndex((n) => n.type === "Task" && n.field === "days"));
    expect(graph.indexOf("Task", "nope")).toBeUndefined();
  });

  test("Root のフィールドから見た root.x は同じノード", () => {
    const graph = buildDependencyGraph(modelOf({ root: { a: num, b: { ...num, formula: "root.a + a" } } }));
    expect(graph.edges.map((e) => e.direction)).toEqual(["same"]);
  });

  test("存在しないフィールドへの参照と checks は辺にしない", () => {
    const graph = buildDependencyGraph(modelOf({ task: { a: { ...num, formula: "nope + 1" }, b: { ...num, rollup: { sourceType: "Task", sourceField: "nope", fn: "sum" } } } }));
    expect(graph.edges).toEqual([]);
  });
});

describe("循環として検出する", () => {
  test("自ノードの formula 同士の循環", () => {
    expect(cyclesOf({ task: { a: { ...num, formula: "b + 1" }, b: { ...num, formula: "a * 2" } } })).toEqual([["sameNode", "Task.a", "Task.b"]]);
  });

  test("formula が自分自身を参照する", () => {
    expect(cyclesOf({ task: { a: { ...num, formula: "a + 1" } } })).toEqual([["sameNode", "Task.a"]]);
  });

  test("Root の formula が root.x で自分自身を参照する", () => {
    expect(cyclesOf({ root: { a: { ...num, formula: "root.a + 1" } } })).toEqual([["sameNode", "Root.a"]]);
  });

  test("rollup（下）と子の formula の parent.x（上）の往復", () => {
    expect(
      cyclesOf({
        group: { sum: { ...num, rollup: { sourceType: "Item", sourceField: "v", fn: "sum" } } },
        item: { v: { ...num, formula: "parent.sum / 2" } },
      }),
    ).toEqual([["mixedDirection", "Group.sum", "Item.v"]]);
  });

  test("rollup（下）と子の inherit（上）の往復", () => {
    expect(
      cyclesOf({
        group: { n: { ...num, rollup: { sourceType: "Item", sourceField: "n", fn: "sum" } } },
        item: { n: { ...num, inherit: true } },
      }),
    ).toEqual([["mixedDirection", "Group.n", "Item.n"]]);
  });

  test("Root の rollup と、子の formula の root.x の往復", () => {
    expect(
      cyclesOf({
        root: { total: { ...num, rollup: { sourceType: "Item", sourceField: "v", fn: "sum", depth: "descendants" } } },
        item: { v: { ...num, formula: "root.total + 1" } },
      }),
    ).toEqual([["mixedDirection", "Root.total", "Item.v"]]);
  });

  test("自己集計の where が parent.x で集計するノード自身を参照する（children）", () => {
    expect(
      cyclesOf({ root: { effort: num }, task: { effort: { ...num, rollup: { sourceType: "Task", sourceField: "effort", fn: "sum", where: "parent.effort > 0", whenNoSource: "input" } } } }),
    ).toEqual([["sameNode", "Task.effort"]]);
  });

  test("descendants の where の parent.x も集計するノード自身を指しうる", () => {
    expect(
      cyclesOf({ group: { total: { ...num, rollup: { sourceType: "Item", fn: "count", depth: "descendants", where: "parent.total > 0" } } } }),
    ).toEqual([["sameNode", "Group.total"]]);
  });

  test("Root の rollup の where が root.x で自分自身を参照する", () => {
    expect(cyclesOf({ root: { n: { ...num, rollup: { sourceType: "Task", fn: "count", where: "root.n > 0" } } } })).toEqual([["sameNode", "Root.n"]]);
  });

  test("一方向の辺に同じノードの循環が含まれていれば、その部分だけを報告する", () => {
    // Task.level は parent.level の連鎖（上）で安全だが、Task.a と Task.b は同じノードで循環する。
    expect(
      cyclesOf({
        root: { level: num },
        task: { level: { ...num, formula: "parent.level + a" }, a: { ...num, formula: "b" }, b: { ...num, formula: "a" } },
      }),
    ).toEqual([["sameNode", "Task.a", "Task.b"]]);
  });

  test("複数の循環は、最初のフィールドの宣言順に並ぶ", () => {
    expect(
      cyclesOf({
        root: { r: { ...num, formula: "r" } },
        task: { y: { ...num, formula: "x" }, x: { ...num, formula: "y" } },
        group: { g: { ...num, formula: "g" } },
      }),
    ).toEqual([
      ["sameNode", "Root.r"],
      ["sameNode", "Task.y", "Task.x"],
      ["sameNode", "Group.g"],
    ]);
  });
});

describe("循環として検出しない", () => {
  test("自己再帰型の自己集計（where の自ノード参照と weight を含む）", () => {
    expect(
      cyclesOf({
        task: {
          effort: { ...num, rollup: { sourceType: "Task", sourceField: "effort", fn: "sum", where: "effort > 0", whenNoSource: "input" } },
          progress: { ...num, rollup: { sourceType: "Task", sourceField: "progress", fn: "wavg", weight: "effort", whenNoSource: "input" } },
        },
      }),
    ).toEqual([]);
  });

  test("自己集計どうしが互いを集計する（どちらも下向き）", () => {
    expect(
      cyclesOf({
        task: {
          a: { ...num, rollup: { sourceType: "Task", sourceField: "b", fn: "sum", whenNoSource: "input" } },
          b: { ...num, rollup: { sourceType: "Task", sourceField: "a", fn: "sum", whenNoSource: "input" } },
        },
      }),
    ).toEqual([]);
  });

  test("自己再帰型の inherit: true", () => {
    expect(cyclesOf({ root: { owner: { type: "string" } }, task: { owner: { type: "string", inherit: true } } })).toEqual([]);
  });

  test("formula の parent.x の連鎖", () => {
    expect(cyclesOf({ root: { level: num }, task: { level: { ...num, formula: "parent.level + 1" } } })).toEqual([]);
  });

  test("inherit（上）と formula の parent.x（上）が混ざった循環", () => {
    expect(
      cyclesOf({
        root: { a: num, b: num },
        task: { a: { ...num, inherit: { field: "b" } }, b: { ...num, formula: "parent.a" } },
      }),
    ).toEqual([]);
  });

  test("循環のない依存（formula が rollup を参照する）", () => {
    expect(
      cyclesOf({
        task: {
          start: { type: "date", rollup: { sourceType: "Task", sourceField: "start", fn: "min", whenNoSource: "input" } },
          end: { type: "date", rollup: { sourceType: "Task", sourceField: "end", fn: "max", whenNoSource: "input" } },
          days: { ...num, formula: "DAYS(end, start) + 1" },
        },
      }),
    ).toEqual([]);
  });
});
