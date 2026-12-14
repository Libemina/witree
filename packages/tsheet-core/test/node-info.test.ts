// X-05：DEPTH() と OUTLINE() の材料（本体仕様 §10.3「ノード」）。
import { describe, expect, test } from "vitest";
import { createInstance, type InstanceNode } from "../src/eval/instance.ts";
import { createNodeTree } from "../src/eval/node-info.ts";

const n = (id: string, parent: string | null, order?: string, type = "T"): InstanceNode => ({
  id,
  type,
  parent,
  values: {},
  ...(order === undefined ? {} : { order }),
});

describe("createNodeTree", () => {
  const tree = createNodeTree(
    createInstance([
      n("a", null, "a1"),
      n("b", null, "a0"),
      n("a-2", "a", "b", "U"), // 型を問わず数える
      n("a-1", "a", "a"),
      n("a-1-x", "a-1", "m"),
      n("dup-2", "b", "x"),
      n("dup-1", "b", "x"), // order が重複すれば id 順
    ]),
  );

  test("DEPTH はルート直下が 1", () => {
    expect(tree.depth("a")).toBe(1);
    expect(tree.depth("a-1")).toBe(2);
    expect(tree.depth("a-1-x")).toBe(3);
  });

  test("OUTLINE は兄弟を (order, id) の順に数える", () => {
    expect(tree.outline("b")).toBe("1");
    expect(tree.outline("a")).toBe("2");
    expect(tree.outline("a-1")).toBe("2.1");
    expect(tree.outline("a-2")).toBe("2.2");
    expect(tree.outline("a-1-x")).toBe("2.1.1");
    expect(tree.outline("dup-1")).toBe("1.1");
    expect(tree.outline("dup-2")).toBe("1.2");
    expect(tree.outline("a")).toBe("2"); // メモ化後も同じ
  });

  test("親が無い・循環する・存在しないノードは null", () => {
    const broken = createNodeTree(createInstance([n("orphan", "missing", "a"), n("c1", "c2", "a"), n("c2", "c1", "a")]));
    expect(broken.depth("orphan")).toBeNull();
    expect(broken.outline("orphan")).toBeNull();
    expect(broken.depth("c1")).toBeNull();
    expect(broken.outline("c2")).toBeNull();
    expect(broken.depth("nope")).toBeNull();
  });

  test("order が無いノードは空文字として並べる", () => {
    const t = createNodeTree(createInstance([n("y", null, "a"), n("x", null)]));
    expect(t.outline("x")).toBe("1");
    expect(t.outline("y")).toBe("2");
  });

  test("id が重複するノード（D02）は先に現れたものだけを数える", () => {
    const t = createNodeTree(createInstance([n("p", null, "b"), n("p", null, "a"), n("q", null, "c")]));
    expect(t.outline("p")).toBe("1");
    expect(t.outline("q")).toBe("2");
  });

  test("children は同じ親の子を (order, id) の順に並べる（入力の順によらない）", () => {
    const t = createNodeTree(createInstance([n("c", "p", "b"), n("b", "p", "a"), n("a", "p", "b"), n("p", null), n("z", null, "0")]));
    expect(t.children("p").map((x) => x.id)).toEqual(["b", "a", "c"]);
    expect(t.children(null).map((x) => x.id)).toEqual(["p", "z"]);
    expect(t.children("none")).toEqual([]);
  });
});
