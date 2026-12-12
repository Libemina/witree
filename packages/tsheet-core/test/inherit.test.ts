import { describe, expect, test } from "vitest";
import type { Values } from "../src/api.ts";
import { hasSchemaError, loadSchema, parseSchema, type SchemaModel } from "../src/index.ts";
import { createEvaluator, createInstance, type Evaluator, type InstanceNode } from "../src/eval/index.ts";

// サンプルのワークブック。Node とブラウザの両方で動かすため、node:fs ではなく Vite の glob import で読む。
const exampleFiles = import.meta.glob<string>("../../../examples/param-sheet/*", {
  query: "?raw",
  import: "default",
  eager: true,
});

function examplePart(path: string): string {
  const text = exampleFiles[`../../../examples/param-sheet/${path}`];
  if (text === undefined) throw new Error(`サンプルにパートがない: param-sheet/${path}`);
  return text;
}

// 検査用のスキーマ。
//  Root：fields に ntp・owner・total（rollup）、子に Site と Task
//  Site → Device → System
//    Site.ntp / dns は通常のフィールド、deviceCount は rollup
//    Device.ntp は Site から継承（fromType: "Site"）
//    System.ntp は最も近い ntp を持つ祖先から継承（fromType 無し → Device）
//    System.ntpSite は Site の ntp を直接継承（fromType と field の明示）
//    System.dns は fromType 無し（Device に dns は無いので Site）
//    System.rootNtp は fromType: "Root"
//    System.deviceCount は rollup のフィールドを継承
//  Task：自己再帰。Task.owner は fromType 無し（Task の祖先、無ければルート）
const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: {
    fields: {
      ntp: { type: "string" },
      owner: { type: "string" },
      total: { type: "number", rollup: { sourceType: "Device", fn: "count", depth: "descendants" } },
    },
    children: { Site: { cardinality: "many" }, Task: { cardinality: "many" } },
  },
  types: {
    Site: {
      fields: {
        ntp: { type: "string" },
        dns: { type: "string" },
        deviceCount: { type: "number", rollup: { sourceType: "Device", fn: "count" } },
      },
      children: { Device: { cardinality: "many" } },
    },
    Device: {
      fields: {
        hostname: { type: "string" },
        ntp: { type: "string", inherit: { fromType: "Site" } },
        fqdn: { type: "string", formula: "hostname" },
      },
      children: { System: { cardinality: "one" } },
    },
    System: {
      fields: {
        ntp: { type: "string", inherit: true },
        ntpSite: { type: "string", inherit: { fromType: "Site", field: "ntp" } },
        dns: { type: "string", inherit: {} },
        rootNtp: { type: "string", inherit: { fromType: "Root", field: "ntp" } },
        deviceCount: { type: "number", inherit: { fromType: "Site" } },
      },
    },
    Task: {
      fields: { owner: { type: "string", inherit: true } },
      children: { Task: { cardinality: "many" } },
    },
  },
};

function loadModel(schema: unknown): SchemaModel {
  const r = loadSchema(JSON.stringify(schema));
  if (r.model === undefined || hasSchemaError(r.diagnostics)) throw new Error(`スキーマが不正: ${JSON.stringify(r.diagnostics)}`);
  return r.model;
}

const MODEL = loadModel(SCHEMA);

const node = (id: string, type: string, parent: string | null, values: Values = {}): InstanceNode => ({ id, type, parent, values });

function evaluatorOf(nodes: InstanceNode[], params: Values = {}, model: SchemaModel = MODEL): Evaluator {
  return createEvaluator(model, createInstance(nodes, params));
}

/** Site → Device → System の 1 系統。各ノードの保存値を指定する。 */
function siteTree(v: { site?: Values; device?: Values; system?: Values; params?: Values } = {}): Evaluator {
  return evaluatorOf(
    [node("site", "Site", null, v.site), node("dev", "Device", "site", v.device), node("sys", "System", "dev", v.system)],
    v.params,
  );
}

describe("inherit：param-sheet（本体仕様 §14.1）", () => {
  const loaded = loadSchema(examplePart("schema.json"));
  const model = loaded.model;
  if (model === undefined) throw new Error("param-sheet のスキーマが読めない");
  const records = examplePart("data.jsonl")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as InstanceNode);
  const ev = createEvaluator(model, createInstance(records));

  const byHostname = (hostname: string): InstanceNode => {
    const found = records.find((r) => r.type === "Device" && r.values["hostname"] === hostname);
    if (found === undefined) throw new Error(`機器がない: ${hostname}`);
    return found;
  };
  const systemOf = (hostname: string): string => {
    const device = byHostname(hostname);
    const found = records.find((r) => r.type === "System" && r.parent === device.id);
    if (found === undefined) throw new Error(`System がない: ${hostname}`);
    return found.id;
  };
  const site = records.find((r) => r.type === "Site");
  if (site === undefined) throw new Error("Site がない");

  test("スキーマに S 系の error が無い", () => {
    expect(hasSchemaError(loaded.diagnostics)).toBe(false);
  });

  test("tky01-core01 の System は ntp / dns / syslog をすべて Site から継承する", () => {
    const sys = systemOf("tky01-core01");
    expect(ev.effective(sys, "ntp")).toEqual({ value: "10.10.0.1", source: "inherited", from: site.id });
    expect(ev.effective(sys, "dns")).toEqual({ value: "10.10.0.53", source: "inherited", from: site.id });
    expect(ev.effective(sys, "syslog")).toEqual({ value: "10.10.0.10", source: "inherited", from: site.id });
    expect(ev.effective(sys, "timezone")).toEqual({ value: "Asia/Tokyo", source: "stored" });
  });

  test("tky01-acc01 の System は ntp を上書きし、dns を継承し、syslog の継承を null で遮断する", () => {
    const sys = systemOf("tky01-acc01");
    expect(ev.effective(sys, "ntp")).toEqual({ value: "10.10.0.2", source: "stored" });
    expect(ev.effective(sys, "dns")).toEqual({ value: "10.10.0.53", source: "inherited", from: site.id });
    expect(ev.effective(sys, "syslog")).toEqual({ value: null, source: "stored" });
  });
});

describe("inherit：保存値", () => {
  test("保存値があれば継承しない（stored）", () => {
    const ev = siteTree({ site: { ntp: "s" }, system: { ntp: "own" } });
    expect(ev.effective("sys", "ntp")).toEqual({ value: "own", source: "stored" });
  });

  test("保存値の null は継承を遮断する（stored の null）", () => {
    const ev = siteTree({ site: { ntp: "s" }, system: { ntp: null } });
    expect(ev.effective("sys", "ntp")).toEqual({ value: null, source: "stored" });
  });

  test("未設定なら継承する", () => {
    const ev = siteTree({ site: { ntp: "s" } });
    expect(ev.effective("dev", "ntp")).toEqual({ value: "s", source: "inherited", from: "site" });
  });
});

describe("inherit：候補の選び方", () => {
  test("fromType 無しは、field を持つ最も近い祖先を候補にする", () => {
    const ev = siteTree({ site: { ntp: "s" }, device: { ntp: "d" } });
    expect(ev.effective("sys", "ntp")).toEqual({ value: "d", source: "inherited", from: "dev" });
  });

  test("fromType 無しで、近い祖先が field を持たなければさらに上の祖先を候補にする", () => {
    const ev = siteTree({ site: { dns: "s-dns" } });
    expect(ev.effective("sys", "dns")).toEqual({ value: "s-dns", source: "inherited", from: "site" });
  });

  test("fromType は、間に同じフィールドを持つ祖先があってもその型の祖先だけを候補にする（field の明示）", () => {
    const ev = siteTree({ site: { ntp: "s" }, device: { ntp: "d" } });
    expect(ev.effective("sys", "ntpSite")).toEqual({ value: "s", source: "inherited", from: "site" });
  });

  test("候補の実効値が null（明示的な空）なら null を継承する", () => {
    const ev = siteTree({ site: { ntp: "s" }, device: { ntp: null } });
    expect(ev.effective("sys", "ntp")).toEqual({ value: null, source: "inherited", from: "dev" });
  });

  test("候補の実効値が空なら、ルートへは進まず empty とする", () => {
    const ev = siteTree({ params: { ntp: "r" } });
    expect(ev.effective("dev", "ntp")).toEqual({ value: null, source: "empty" });
    expect(ev.effective("sys", "ntp")).toEqual({ value: null, source: "empty" });
  });
});

describe("inherit：多段の継承と from", () => {
  test("System ← Device ← Site では、from は値の出どころ（Site）になる", () => {
    const ev = siteTree({ site: { ntp: "s" } });
    expect(ev.effective("sys", "ntp")).toEqual({ value: "s", source: "inherited", from: "site" });
  });

  test("自己再帰型（Task ← Task ← Task）では、from は値を保存しているノードになる", () => {
    const ev = evaluatorOf([
      node("t1", "Task", null, { owner: "a" }),
      node("t2", "Task", "t1"),
      node("t3", "Task", "t2"),
    ]);
    expect(ev.effective("t2", "owner")).toEqual({ value: "a", source: "inherited", from: "t1" });
    expect(ev.effective("t3", "owner")).toEqual({ value: "a", source: "inherited", from: "t1" });
  });

  test("途中の null で遮断した場合、from は null を保存しているノードになる", () => {
    const ev = evaluatorOf([
      node("t1", "Task", null, { owner: "a" }),
      node("t2", "Task", "t1", { owner: null }),
      node("t3", "Task", "t2"),
    ]);
    expect(ev.effective("t3", "owner")).toEqual({ value: null, source: "inherited", from: "t2" });
  });

  test("ルートから継承した値を多段で継承しても from は付かない", () => {
    const ev = evaluatorOf([node("t1", "Task", null), node("t2", "Task", "t1")], { owner: "r" });
    expect(ev.effective("t2", "owner")).toEqual({ value: "r", source: "inherited" });
  });
});

describe("inherit：ルートへのフォールバック（本体仕様 §3.1）", () => {
  test("祖先に候補が無ければ root.fields の実効値を継承し、from は付けない", () => {
    const ev = evaluatorOf([node("t1", "Task", null)], { owner: "r" });
    expect(ev.effective("t1", "owner")).toEqual({ value: "r", source: "inherited" });
  });

  test("params の null は null として継承する", () => {
    const ev = evaluatorOf([node("t1", "Task", null)], { owner: null });
    expect(ev.effective("t1", "owner")).toEqual({ value: null, source: "inherited" });
  });

  test("params にキーが無ければ empty", () => {
    const ev = evaluatorOf([node("t1", "Task", null)]);
    expect(ev.effective("t1", "owner")).toEqual({ value: null, source: "empty" });
  });

  test('fromType: "Root" は、祖先に同じフィールドがあってもルートだけを候補にする', () => {
    const ev = siteTree({ site: { ntp: "s" }, device: { ntp: "d" }, params: { ntp: "r" } });
    expect(ev.effective("sys", "rootNtp")).toEqual({ value: "r", source: "inherited" });
  });

  test('fromType: "Root" で params が未設定なら empty', () => {
    const ev = siteTree({ site: { ntp: "s" } });
    expect(ev.effective("sys", "rootNtp")).toEqual({ value: null, source: "empty" });
  });

  test("fromType の型の祖先が無ければ、ルートの同じ ID のフィールドへ進む", () => {
    // Device がルート直下にある（D06）インスタンス。Site が無いので ntpSite はルートの ntp を継承する。
    const ev = evaluatorOf([node("dev", "Device", null), node("sys", "System", "dev")], { ntp: "r" });
    expect(ev.effective("sys", "ntpSite")).toEqual({ value: "r", source: "inherited" });
  });
});

describe("inherit：候補が無い場合", () => {
  test("祖先にもルートにも候補が無ければ empty", () => {
    // System.dns は Site の dns を候補にするが、Site が無く、root.fields にも dns が無い。
    const ev = evaluatorOf([node("dev", "Device", null), node("sys", "System", "dev")]);
    expect(ev.effective("sys", "dns")).toEqual({ value: null, source: "empty" });
  });

  test("型が異なる候補は使わない（S06 のスキーマでも評価は続く）", () => {
    const model = parseSchema({
      specVersion: "0.1",
      schemaVersion: 1,
      root: { fields: { level: { type: "number" } }, children: { Group: { cardinality: "many" } } },
      types: {
        Group: { fields: { level: { type: "number" } }, children: { Item: { cardinality: "many" } } },
        Item: { fields: { level: { type: "string", inherit: true } } },
      },
    });
    const ev = evaluatorOf([node("g", "Group", null, { level: 3 }), node("i", "Item", "g")], { level: 1 }, model);
    expect(ev.effective("i", "level")).toEqual({ value: null, source: "empty" });
  });
});

describe("inherit：データの構造が壊れている場合", () => {
  test("親が存在しない（D04）なら祖先をたどれないのでルートへ進む", () => {
    const ev = evaluatorOf([node("dev", "Device", "missing"), node("sys", "System", "dev")], { ntp: "r" });
    expect(ev.effective("sys", "ntpSite")).toEqual({ value: "r", source: "inherited" });
  });

  test("親子が循環している（D05）場合も止まる", () => {
    const ev = evaluatorOf([node("t1", "Task", "t2"), node("t2", "Task", "t1")], { owner: "r" });
    expect(ev.effective("t1", "owner")).toEqual({ value: null, source: "empty" });
    expect(ev.effective("t2", "owner")).toEqual({ value: null, source: "empty" });
  });

  test("自分を親にしているノードはルートへ進む", () => {
    const ev = evaluatorOf([node("t1", "Task", "t1")], { owner: "r" });
    expect(ev.effective("t1", "owner")).toEqual({ value: "r", source: "inherited" });
  });
});

describe("評価器の骨格", () => {
  test("rollup のフィールドを継承する場合は unsupported を引き継ぐ（X-09 まで）", () => {
    const ev = siteTree();
    expect(ev.effective("sys", "deviceCount")).toEqual({ value: null, source: "empty", unsupported: "rollup" });
  });

  test("rollup と formula のフィールドは unsupported を返す（X-09・X-11 まで）", () => {
    const ev = siteTree({ device: { hostname: "h" } });
    expect(ev.effective("site", "deviceCount")?.unsupported).toBe("rollup");
    expect(ev.effective("dev", "fqdn")?.unsupported).toBe("formula");
    expect(ev.param("total")?.unsupported).toBe("rollup");
  });

  test("計算フィールドでないフィールドは保存値か empty", () => {
    const ev = siteTree({ device: { hostname: "h" }, params: { ntp: null } });
    expect(ev.effective("dev", "hostname")).toEqual({ value: "h", source: "stored" });
    expect(ev.effective("site", "dns")).toEqual({ value: null, source: "empty" });
    expect(ev.param("ntp")).toEqual({ value: null, source: "stored" });
    expect(ev.param("owner")).toEqual({ value: null, source: "empty" });
  });

  test("存在しないノード・定義されていないフィールドは undefined", () => {
    const ev = siteTree({ device: { extra: "x" } });
    expect(ev.effective("nope", "ntp")).toBeUndefined();
    expect(ev.effective("dev", "extra")).toBeUndefined();
    expect(ev.param("nope")).toBeUndefined();
  });

  test("プロトタイプのキーを保存値やフィールド ID と取り違えない", () => {
    const ev = evaluatorOf([node("t1", "Task", null)]);
    expect(ev.effective("t1", "constructor")).toBeUndefined();
    expect(ev.param("toString")).toBeUndefined();
    expect(ev.effective("t1", "owner")).toEqual({ value: null, source: "empty" });
  });

  test("同じセルの実効値はメモ化される", () => {
    let calls = 0;
    const base = createInstance([node("site", "Site", null, { ntp: "s" }), node("dev", "Device", "site"), node("sys", "System", "dev")]);
    const ev = createEvaluator(MODEL, {
      node: (id) => {
        calls += 1;
        return base.node(id);
      },
      param: (f) => base.param(f),
      children: (parent) => base.children(parent),
    });
    const first = ev.effective("sys", "ntp");
    const before = calls;
    expect(ev.effective("sys", "ntp")).toBe(first);
    expect(ev.effective("dev", "ntp")).toEqual({ value: "s", source: "inherited", from: "site" });
    // 2 回目の sys.ntp はノードの引き 1 回だけで、dev.ntp はメモから返る（ノードの引き 1 回）。
    expect(calls - before).toBe(2);
  });
});
