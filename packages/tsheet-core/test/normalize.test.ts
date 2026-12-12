import { describe, expect, test } from "vitest";
import { loadSchema, normalizeValue, normalizeValues, hasLoneSurrogate, type FieldDef, type NormalizeResult, type SchemaModel, type TypeDef } from "../src/index.ts";

// 型ごとのフィールドを 1 つの型 T にまとめたスキーマ。
const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: { fields: {}, children: { T: { cardinality: "many" } } },
  enums: { color: [{ value: "red" }, { value: "green" }, { value: "blue", deprecated: true }] },
  types: {
    T: {
      fields: {
        s: { type: "string" },
        n: { type: "number" },
        int: { type: "number", integer: true, min: 0, max: 10 },
        d: { type: "decimal", scale: 2 },
        d0: { type: "decimal", scale: 0, min: "-5", max: "5" },
        b: { type: "boolean" },
        dt: { type: "date", min: "2026-01-01", max: "2026-12-31" },
        ts: { type: "datetime", min: "2026-01-01T00:00:00+09:00", max: "2026-12-31T23:59:59Z" },
        e: { type: "enum", values: [{ value: "x" }, { value: "y" }, { value: "z" }] },
        em: { type: "enum", multiple: true, values: [{ value: "x" }, { value: "y" }, { value: "z" }] },
        er: { type: "enum", multiple: true, enumRef: "color" },
        r: { type: "ref", target: ["T"] },
        rm: { type: "ref", target: ["T"], multiple: true },
        doc: { type: "doc" },
      },
    },
  },
};

function model(schema: unknown = SCHEMA): SchemaModel {
  const loaded = loadSchema(JSON.stringify(schema));
  if (loaded.model === undefined) throw new Error(JSON.stringify(loaded.diagnostics));
  expect(loaded.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return loaded.model;
}

const T: TypeDef = (() => {
  const t = model().typeIndex.get("T");
  if (t === undefined) throw new Error("T がない");
  return t;
})();

function field(id: string): FieldDef {
  const f = T.fieldIndex.get(id);
  if (f === undefined) throw new Error(`${id} がない`);
  return f;
}

const norm = (id: string, value: unknown): NormalizeResult => normalizeValue(field(id), value);
const okv = (value: unknown) => ({ ok: true, value });
const ngv = (value: unknown, violation: string) => ({ ok: false, value, violation });

/** n から決まる UUIDv4。 */
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("null（明示的な空）", () => {
  test.each(["s", "n", "int", "d", "b", "dt", "ts", "e", "em", "r", "rm", "doc"])("%s の null はそのまま適合", (id) => {
    expect(norm(id, null)).toEqual(okv(null));
  });
});

describe("string", () => {
  test("空文字は null に正規化する", () => {
    expect(norm("s", "")).toEqual(okv(null));
  });
  test("ふつうの文字列・サロゲートペアはそのまま", () => {
    expect(norm("s", "abc")).toEqual(okv("abc"));
    expect(norm("s", " ")).toEqual(okv(" "));
    expect(norm("s", "😀")).toEqual(okv("😀"));
  });
  test("孤立サロゲートは D10（書き換えない）", () => {
    expect(norm("s", "a\ud83d")).toEqual(ngv("a\ud83d", "loneSurrogate"));
    expect(norm("s", "\ude00b")).toEqual(ngv("\ude00b", "loneSurrogate"));
    expect(norm("s", "\ude00\ud83d")).toEqual(ngv("\ude00\ud83d", "loneSurrogate"));
  });
  test("文字列でない値は変換せず D10", () => {
    expect(norm("s", 1)).toEqual(ngv(1, "jsonType"));
    expect(norm("s", true)).toEqual(ngv(true, "jsonType"));
    expect(norm("s", ["a"])).toEqual(ngv(["a"], "jsonType"));
  });
  test("hasLoneSurrogate", () => {
    expect(hasLoneSurrogate("")).toBe(false);
    expect(hasLoneSurrogate("a😀b")).toBe(false);
    expect(hasLoneSurrogate("\ud83d")).toBe(true);
    expect(hasLoneSurrogate("\ud83d😀")).toBe(true);
  });
});

describe("number", () => {
  test("-0 は 0 に正規化する", () => {
    const r = norm("n", -0);
    expect(r.ok).toBe(true);
    expect(Object.is(r.value, 0)).toBe(true);
  });
  test("有限の数はそのまま", () => {
    expect(norm("n", 1.5)).toEqual(okv(1.5));
    expect(norm("n", -1e21)).toEqual(okv(-1e21));
    expect(norm("n", 0.1 + 0.2)).toEqual(okv(0.30000000000000004));
  });
  test("NaN・Infinity は文字列で保持して D10", () => {
    expect(norm("n", Number.NaN)).toEqual(ngv("NaN", "notFinite"));
    expect(norm("n", Number.POSITIVE_INFINITY)).toEqual(ngv("Infinity", "notFinite"));
    expect(norm("n", Number.NEGATIVE_INFINITY)).toEqual(ngv("-Infinity", "notFinite"));
  });
  test("数でない値は変換せず D10", () => {
    expect(norm("n", "42")).toEqual(ngv("42", "jsonType"));
    expect(norm("n", true)).toEqual(ngv(true, "jsonType"));
  });
  test("integer・min・max（境界を含む）", () => {
    expect(norm("int", 0)).toEqual(okv(0));
    expect(norm("int", 10)).toEqual(okv(10));
    expect(norm("int", 1.5)).toEqual(ngv(1.5, "integer"));
    expect(norm("int", -1)).toEqual(ngv(-1, "min"));
    expect(norm("int", 11)).toEqual(ngv(11, "max"));
  });
  test("制約の違反でも -0 は 0 に正規化した値を返す", () => {
    const schema = JSON.parse(JSON.stringify(SCHEMA)) as typeof SCHEMA;
    schema.types.T.fields.int.min = 1;
    const f = model(schema).typeIndex.get("T")?.fieldIndex.get("int");
    if (f === undefined) throw new Error();
    const r = normalizeValue(f, -0);
    expect(r).toMatchObject({ ok: false, violation: "min" });
    expect(Object.is(r.value, 0)).toBe(true);
  });
});

describe("decimal", () => {
  test("scale 桁に揃える", () => {
    expect(norm("d", "1")).toEqual(okv("1.00"));
    expect(norm("d", "1.5")).toEqual(okv("1.50"));
    expect(norm("d", "1.50")).toEqual(okv("1.50"));
    expect(norm("d", "-0.5")).toEqual(okv("-0.50"));
    expect(norm("d", "1234567890123456789.1")).toEqual(okv("1234567890123456789.10"));
  });
  test("超過桁が 0 だけなら削る", () => {
    expect(norm("d", "1.500")).toEqual(okv("1.50"));
    expect(norm("d", "1.0000")).toEqual(okv("1.00"));
    expect(norm("d0", "3.0")).toEqual(okv("3"));
  });
  test("ゼロに符号を付けない", () => {
    expect(norm("d", "-0")).toEqual(okv("0.00"));
    expect(norm("d", "-0.000")).toEqual(okv("0.00"));
  });
  test("0 以外の超過桁は丸めずに D10", () => {
    expect(norm("d", "1.234")).toEqual(ngv("1.234", "scale"));
    expect(norm("d", "1.2350")).toEqual(ngv("1.2350", "scale"));
    expect(norm("d0", "0.5")).toEqual(ngv("0.5", "scale"));
  });
  test("保存形式でない文字列は D10", () => {
    for (const v of ["+1", "01", "1.", ".5", "1e3", " 1", "1,000", "", "-"]) expect(norm("d", v)).toEqual(ngv(v, "decimalFormat"));
  });
  test("数値は変換せず D10", () => {
    expect(norm("d", 1.5)).toEqual(ngv(1.5, "jsonType"));
  });
  test("min・max は値で比べ、違反でも正規化した値を返す", () => {
    expect(norm("d0", "-5")).toEqual(okv("-5"));
    expect(norm("d0", "5.00")).toEqual(okv("5"));
    expect(norm("d0", "-6")).toEqual(ngv("-6", "min"));
    expect(norm("d0", "6.0")).toEqual(ngv("6", "max"));
  });
});

describe("boolean", () => {
  test("true / false はそのまま", () => {
    expect(norm("b", true)).toEqual(okv(true));
    expect(norm("b", false)).toEqual(okv(false));
  });
  test("それ以外は変換せず D10", () => {
    expect(norm("b", "true")).toEqual(ngv("true", "jsonType"));
    expect(norm("b", 0)).toEqual(ngv(0, "jsonType"));
  });
});

describe("date", () => {
  test("実在する YYYY-MM-DD はそのまま", () => {
    expect(norm("dt", "2026-02-28")).toEqual(okv("2026-02-28"));
    expect(norm("dt", "2026-01-01")).toEqual(okv("2026-01-01"));
    expect(norm("dt", "2026-12-31")).toEqual(okv("2026-12-31"));
  });
  test("形式違反・実在しない日付は D10", () => {
    for (const v of ["2026-02-29", "2026-13-01", "2026-1-01", "2026/01/01", "2026-01-01T00:00:00Z"]) expect(norm("dt", v)).toEqual(ngv(v, "dateFormat"));
    expect(norm("dt", 20260101)).toEqual(ngv(20260101, "jsonType"));
  });
  test("min・max", () => {
    expect(norm("dt", "2025-12-31")).toEqual(ngv("2025-12-31", "min"));
    expect(norm("dt", "2027-01-01")).toEqual(ngv("2027-01-01", "max"));
  });
});

describe("datetime", () => {
  test("オフセット付きはそのまま（書き換えない）", () => {
    expect(norm("ts", "2026-09-16T10:00:00+09:00")).toEqual(okv("2026-09-16T10:00:00+09:00"));
    expect(norm("ts", "2026-09-16T01:00:00.500Z")).toEqual(okv("2026-09-16T01:00:00.500Z"));
    expect(norm("ts", "2026-09-16T01:00:00-00:00")).toEqual(okv("2026-09-16T01:00:00-00:00"));
    expect(norm("ts", "2026-06-30T23:59:60Z")).toEqual(okv("2026-06-30T23:59:60Z"));
  });
  test("オフセットなし・形式違反は D10", () => {
    for (const v of ["2026-09-16T10:00:00", "2026-09-16 10:00:00Z", "2026-09-16t10:00:00z", "2026-09-16T24:00:00Z", "2026-09-16"]) {
      expect(norm("ts", v)).toEqual(ngv(v, "datetimeFormat"));
    }
  });
  test("min・max は UTC に換算して比べる（境界を含む）", () => {
    expect(norm("ts", "2025-12-31T15:00:00Z")).toEqual(okv("2025-12-31T15:00:00Z"));
    expect(norm("ts", "2025-12-31T14:59:59Z")).toEqual(ngv("2025-12-31T14:59:59Z", "min"));
    expect(norm("ts", "2027-01-01T08:59:59+09:00")).toEqual(okv("2027-01-01T08:59:59+09:00"));
    expect(norm("ts", "2027-01-01T09:00:00+09:00")).toEqual(ngv("2027-01-01T09:00:00+09:00", "max"));
  });
});

describe("enum", () => {
  test("単一：定義済みの値はそのまま", () => {
    expect(norm("e", "y")).toEqual(okv("y"));
  });
  test("単一：未定義の値・配列は D10", () => {
    expect(norm("e", "w")).toEqual(ngv("w", "enumValue"));
    expect(norm("e", "")).toEqual(ngv("", "enumValue"));
    expect(norm("e", ["x"])).toEqual(ngv(["x"], "jsonType"));
  });
  test("multiple：定義順に並べる", () => {
    expect(norm("em", ["z", "x"])).toEqual(okv(["x", "z"]));
    expect(norm("em", ["y", "z", "x"])).toEqual(okv(["x", "y", "z"]));
    expect(norm("em", [])).toEqual(okv([]));
  });
  test("multiple：enumRef の定義順・deprecated も有効", () => {
    expect(norm("er", ["blue", "red"])).toEqual(okv(["red", "blue"]));
  });
  test("multiple：入力の配列は書き換えない", () => {
    const input = ["z", "x"];
    norm("em", input);
    expect(input).toEqual(["z", "x"]);
  });
  test("multiple：未定義の値・重複・単一値は D10 で並べ替えない", () => {
    expect(norm("em", ["z", "w"])).toEqual(ngv(["z", "w"], "enumValue"));
    expect(norm("em", ["z", "x", "z"])).toEqual(ngv(["z", "x", "z"], "duplicate"));
    expect(norm("em", "x")).toEqual(ngv("x", "jsonType"));
    expect(norm("em", ["x", 1])).toEqual(ngv(["x", 1], "jsonType"));
  });
  test("enumRef が未解決なら所属を調べず並べ替えない", () => {
    const schema = JSON.parse(JSON.stringify(SCHEMA)) as typeof SCHEMA;
    (schema.types.T.fields.er as Record<string, unknown>)["enumRef"] = "nope";
    const loaded = loadSchema(JSON.stringify(schema));
    const f = loaded.model?.typeIndex.get("T")?.fieldIndex.get("er");
    if (f === undefined) throw new Error();
    expect(normalizeValue(f, ["b", "a"])).toEqual(okv(["b", "a"]));
    expect(normalizeValue(f, ["a", "a"])).toEqual(ngv(["a", "a"], "duplicate"));
  });
});

describe("ref", () => {
  test("単一：UUIDv4 はそのまま、それ以外は D10", () => {
    expect(norm("r", uuid(1))).toEqual(okv(uuid(1)));
    const upper = "ABCDEF00-0000-4000-8000-000000000000";
    expect(norm("r", upper.toLowerCase())).toEqual(okv(upper.toLowerCase()));
    expect(norm("r", upper)).toEqual(ngv(upper, "refFormat"));
    expect(norm("r", "x")).toEqual(ngv("x", "refFormat"));
    expect(norm("r", [uuid(1)])).toEqual(ngv([uuid(1)], "jsonType"));
  });
  test("multiple：id 昇順に並べる", () => {
    const ids = ["f0000000-0000-4000-8000-000000000000", uuid(2), "a0000000-0000-4000-8000-000000000000", uuid(1)];
    expect(norm("rm", ids)).toEqual(okv([uuid(1), uuid(2), "a0000000-0000-4000-8000-000000000000", "f0000000-0000-4000-8000-000000000000"]));
    expect(norm("rm", [])).toEqual(okv([]));
  });
  test("multiple：重複・形式違反は D10 で並べ替えない", () => {
    expect(norm("rm", [uuid(2), uuid(1), uuid(2)])).toEqual(ngv([uuid(2), uuid(1), uuid(2)], "duplicate"));
    expect(norm("rm", [uuid(2), "x"])).toEqual(ngv([uuid(2), "x"], "refFormat"));
  });
});

describe("doc", () => {
  test("文字列はそのまま（パスの検査は D18）、それ以外は D10", () => {
    expect(norm("doc", "docs/a/doc.md")).toEqual(okv("docs/a/doc.md"));
    expect(norm("doc", 1)).toEqual(ngv(1, "jsonType"));
  });
});

describe("normalizeValues（未設定と null の区別）", () => {
  test("キーの有無を変えず、null は null のまま、スキーマにないキーは残す", () => {
    const input = { s: "", n: null, em: ["z", "x"], unknown: { a: 1 } };
    const { values, violations } = normalizeValues(T, input);
    expect(values).toEqual({ s: null, n: null, em: ["x", "z"], unknown: { a: 1 } });
    expect(Object.keys(values)).toEqual(["s", "n", "em", "unknown"]);
    expect(Object.hasOwn(values, "b")).toBe(false);
    expect(violations).toEqual([]);
    expect(input).toEqual({ s: "", n: null, em: ["z", "x"], unknown: { a: 1 } });
  });
  test("違反は入力の順に返し、値は保持する", () => {
    const { values, violations } = normalizeValues(T, { d: "1.234", b: "yes", n: 1 });
    expect(values).toEqual({ d: "1.234", b: "yes", n: 1 });
    expect(violations).toEqual([
      { field: "d", value: "1.234", violation: "scale" },
      { field: "b", value: "yes", violation: "jsonType" },
    ]);
  });
  test("__proto__ のキーでもプロトタイプを変えない", () => {
    const input = JSON.parse('{"__proto__":{"polluted":true},"s":"a"}') as Record<string, unknown>;
    const { values } = normalizeValues(T, input);
    expect(Object.getPrototypeOf(values)).toBe(Object.prototype);
    expect(Object.hasOwn(values, "__proto__")).toBe(true);
    expect(values["s"]).toBe("a");
  });
  test("空のオブジェクト", () => {
    expect(normalizeValues(T, {})).toEqual({ values: {}, violations: [] });
  });
});
