// X-05：単純ケース変換の対応表（本体仕様 §10.2「大文字小文字」）。
import { describe, expect, test } from "vitest";
import { simpleLower, simpleUpper } from "../src/eval/casemap.ts";
import { SIMPLE_LOWER, SIMPLE_UPPER, UNICODE_VERSION } from "../src/generated/case-map.ts";

describe("対応表", () => {
  test("Unicode 17.0.0 に固定している", () => {
    expect(UNICODE_VERSION).toBe("17.0.0");
  });

  test.each([
    ["SIMPLE_UPPER", SIMPLE_UPPER],
    ["SIMPLE_LOWER", SIMPLE_LOWER],
  ])("%s は 4 個組で、範囲が重ならずに昇順", (_name, table) => {
    expect(table.length % 4).toBe(0);
    let prevEnd = -1;
    for (let i = 0; i < table.length; i += 4) {
      const [start, end, stride] = table.slice(i, i + 3) as [number, number, number];
      expect(start).toBeGreaterThan(prevEnd);
      expect(end).toBeGreaterThanOrEqual(start);
      expect([1, 2]).toContain(stride);
      expect((end - start) % stride).toBe(0);
      prevEnd = end;
    }
  });
});

describe("simpleUpper / simpleLower", () => {
  test.each([
    ["a", "A"],
    ["z", "Z"],
    ["é", "É"],
    ["ā", "Ā"], // 大文字小文字が交互に並ぶ区間（stride 2）
    ["ÿ", "Ÿ"],
    ["ß", "ß"], // 単純変換を持たない
    ["ŉ", "ŉ"],
    ["ǅ", "Ǆ"], // タイトルケース文字
    ["ω", "Ω"],
    ["ς", "Σ"],
    ["ᾳ", "ᾼ"], // 完全変換なら ΑΙ（2 文字）
    ["ⓐ", "Ⓐ"],
    ["ａ", "Ａ"],
    ["𞤢", "𞤀"], // アドラム文字（補助面）
    ["1", "1"],
    ["あ", "あ"],
  ])("UPPER(%s) = %s", (input, expected) => {
    expect(simpleUpper(input)).toBe(expected);
  });

  test.each([
    ["A", "a"],
    ["Σ", "σ"],
    ["İ", "i"],
    ["K", "k"], // ケルビン記号
    ["Ω", "ω"], // オーム記号
    ["ẞ", "ß"],
    ["Ǆ", "ǆ"],
    ["ǅ", "ǆ"],
    ["𐐀", "𐐨"],
  ])("LOWER(%s) = %s", (input, expected) => {
    expect(simpleLower(input)).toBe(expected);
  });

  test("孤立サロゲートはそのまま残す", () => {
    expect(simpleUpper("a\ud800b")).toBe("A\ud800B");
    expect(simpleLower("\udc00X")).toBe("\udc00x");
  });

  test("文字数（コードポイント数）は変わらない", () => {
    const s = "Straße İstanbul ΟΔΟΣ ﬁ";
    expect(Array.from(simpleUpper(s)).length).toBe(Array.from(s).length);
    expect(Array.from(simpleLower(s)).length).toBe(Array.from(s).length);
  });
});
