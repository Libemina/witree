// X-05：演算子の値レベルの実装（本体仕様 §10.1・§10.2・§10.4）。
import { describe, expect, test } from "vitest";
import { parseDecimal } from "../src/decimal.ts";
import { binary, compareValues, negate } from "../src/eval/operators.ts";
import { bool, date, datetime, dec, fromFieldValue, num, str, textOf, type RtValue } from "../src/eval/value.ts";
import type { FieldDef } from "../src/schema/model.ts";

function d(text: string): RtValue {
  const v = parseDecimal(text);
  if (v === undefined) throw new Error(text);
  return dec(v);
}

function show(v: RtValue): unknown {
  if (v === null) return null;
  if (v.type === "decimal") return `dec:${textOf(v) ?? ""}`;
  return v.value;
}

describe("算術", () => {
  test("number", () => {
    expect(show(binary("+", num(1), num(2)))).toBe(3);
    expect(show(binary("-", num(1), num(2)))).toBe(-1);
    expect(show(binary("*", num(1.5), num(2)))).toBe(3);
    expect(show(binary("/", num(1), num(4)))).toBe(0.25);
    expect(show(negate(num(2)))).toBe(-2);
    expect(Object.is(show(negate(num(0))), 0)).toBe(true); // −0 にしない
  });

  test("0 での除算と有限でない結果は空", () => {
    expect(binary("/", num(1), num(0))).toBeNull();
    expect(binary("*", num(1e308), num(10))).toBeNull();
  });

  test("decimal どうしは正確", () => {
    expect(show(binary("+", d("0.1"), d("0.2")))).toBe("dec:0.3");
    expect(show(binary("-", d("1.00"), d("0.1")))).toBe("dec:0.90");
    expect(show(binary("*", d("1.5"), d("1.5")))).toBe("dec:2.25");
    expect(show(negate(d("1.50")))).toBe("dec:-1.50");
  });

  test("decimal の除算は保存先の scale（無ければ大きい方）に half-up で文字列化される", () => {
    expect(show(binary("/", d("1"), d("3"), { decimalScale: 2 }))).toBe("dec:0.33");
    expect(show(binary("/", d("2"), d("3"), { decimalScale: 2 }))).toBe("dec:0.67");
    expect(show(binary("/", d("1.0"), d("3.00")))).toBe("dec:0.33");
    expect(show(binary("/", d("-1"), d("8"), { decimalScale: 2 }))).toBe("dec:-0.13");
    expect(binary("/", d("1"), d("0.0"))).toBeNull();
  });

  test("number と decimal が混ざれば number", () => {
    expect(binary("+", d("0.1"), num(0.2))).toEqual(num(0.1 + 0.2));
    expect(binary("/", num(1), d("4"))).toEqual(num(0.25));
  });

  test("date ± 数値", () => {
    expect(binary("+", date("2024-02-28"), num(1))).toEqual(date("2024-02-29"));
    expect(binary("+", num(1.9), date("2024-02-28"))).toEqual(date("2024-02-29")); // 小数部は切り捨て
    expect(binary("-", date("2026-01-01"), d("1"))).toEqual(date("2025-12-31"));
    expect(binary("+", date("9999-12-31"), num(1))).toBeNull(); // 範囲外
  });

  test("空値を含む算術は空", () => {
    for (const op of ["+", "-", "*", "/"] as const) {
      expect(binary(op, null, num(1))).toBeNull();
      expect(binary(op, num(1), null)).toBeNull();
    }
    expect(binary("+", date("2026-01-01"), null)).toBeNull();
    expect(negate(null)).toBeNull();
  });
});

describe("&", () => {
  test("値を文字列にして連結する", () => {
    expect(binary("&", str("a"), num(1.5))).toEqual(str("a1.5"));
    expect(binary("&", num(1e21), str(""))).toEqual(str("1e+21"));
    expect(binary("&", d("1.50"), str("円"))).toEqual(str("1.50円"));
    expect(binary("&", bool(true), bool(false))).toEqual(str("TRUEFALSE"));
    expect(binary("&", date("2026-01-01"), datetime("2026-01-01T00:00:00Z"))).toEqual(str("2026-01-012026-01-01T00:00:00Z"));
  });

  test("空値を含めば空", () => {
    expect(binary("&", str("a"), null)).toBeNull();
    expect(binary("&", null, str("a"))).toBeNull();
  });
});

describe("比較", () => {
  test("文字列はコードポイント順・大文字小文字を区別する", () => {
    expect(binary("=", str("a"), str("A"))).toEqual(bool(false));
    expect(binary("<", str("Z"), str("a"))).toEqual(bool(true));
    // UTF-16 のコード単位順では U+FF5E > U+1F600 の上位サロゲートだが、コードポイント順では小さい
    expect(binary("<", str("～"), str("😀"))).toEqual(bool(true));
  });

  test("number と decimal を混ぜて比べられる", () => {
    expect(binary("=", d("1.50"), num(1.5))).toEqual(bool(true));
    expect(binary("=", d("1.50"), d("1.5"))).toEqual(bool(true));
    expect(binary(">=", d("2"), num(1))).toEqual(bool(true));
  });

  test("date・datetime", () => {
    expect(binary("<", date("2025-12-31"), date("2026-01-01"))).toEqual(bool(true));
    expect(binary("=", datetime("2026-01-01T09:00:00+09:00"), datetime("2026-01-01T00:00:00Z"))).toEqual(bool(true));
    expect(binary("<", datetime("2026-01-01T08:59:59+09:00"), datetime("2026-01-01T00:00:00Z"))).toEqual(bool(true));
  });

  test("boolean は = と <> だけ", () => {
    expect(binary("=", bool(true), bool(true))).toEqual(bool(true));
    expect(binary("<>", bool(true), bool(false))).toEqual(bool(true));
    expect(binary("<", bool(false), bool(true))).toBeNull();
  });

  test("各演算子", () => {
    const cases = [
      ["=", false],
      ["<>", true],
      ["<", true],
      ["<=", true],
      [">", false],
      [">=", false],
    ] as const;
    for (const [op, expected] of cases) expect(binary(op, num(1), num(2))).toEqual(bool(expected));
  });

  test("空値を含む比較は空", () => {
    expect(binary("=", null, num(1))).toBeNull();
    expect(binary("<>", str("a"), null)).toBeNull();
  });

  test("型が違えば比べない", () => {
    expect(compareValues(str("1"), { type: "number", value: 1 })).toBeUndefined();
    expect(binary("=", date("2026-01-01"), str("2026-01-01"))).toBeNull();
  });
});

describe("フィールドの値から式の値へ", () => {
  const base = { id: "f", raw: {} } as const;
  test("型ごとの写し方", () => {
    expect(fromFieldValue({ ...base, type: "decimal", scale: 2 } as FieldDef, "1.50")).toEqual(d("1.50"));
    expect(fromFieldValue({ ...base, type: "date" } as FieldDef, "2026-01-01")).toEqual(date("2026-01-01"));
    expect(fromFieldValue({ ...base, type: "enum", multiple: false } as FieldDef, "a")).toEqual(str("a"));
    expect(fromFieldValue({ ...base, type: "ref", multiple: true, target: [], onDelete: "clear" } as unknown as FieldDef, ["x"])).toEqual({ type: "list", value: ["x"] });
    expect(fromFieldValue({ ...base, type: "enum", multiple: true } as FieldDef, [])).toBeNull();
    expect(fromFieldValue({ ...base, type: "number", integer: false } as FieldDef, null)).toBeNull();
    expect(fromFieldValue({ ...base, type: "number", integer: false } as FieldDef, undefined)).toBeNull();
    expect(fromFieldValue({ ...base, type: "number", integer: false } as FieldDef, "1")).toBeNull(); // 保存形式に合わない
    expect(fromFieldValue({ ...base, type: "doc" } as FieldDef, "x")).toBeNull();
  });
});
