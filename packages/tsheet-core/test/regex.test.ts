import { describe, expect, test } from "vitest";
import { checkRegex, checkRegexFlags, compileRegex, EXPR_LIMITS, isRegexSyntaxValid } from "../src/index.ts";

/** 違反の理由（違反がなければ undefined）。 */
function reason(pattern: string, flags = ""): string | undefined {
  return checkRegex(pattern, flags)?.reason;
}

describe("正規表現の制約（本体仕様 §10.2）", () => {
  describe("長さ（tooLong）", () => {
    test("512 文字ちょうどは通り、513 文字は違反", () => {
      expect(EXPR_LIMITS.maxRegexLength).toBe(512);
      expect(reason("a".repeat(512))).toBeUndefined();
      expect(checkRegex("a".repeat(513))).toMatchObject({ reason: "tooLong" });
    });

    test("長さは UTF-16 コード単位で数える", () => {
      // サロゲートペアは 2 単位。
      expect(reason("😀".repeat(256))).toBeUndefined();
      expect(reason(`${"😀".repeat(256)}a`)).toBe("tooLong");
    });
  });

  describe("フラグ（flags）", () => {
    test("i・s・u とその組み合わせは使える", () => {
      for (const f of ["", "i", "s", "u", "is", "su", "isu", "usi"]) {
        expect(checkRegexFlags(f)).toBeUndefined();
        expect(reason("a", f)).toBeUndefined();
      }
    });

    test.each(["g", "y", "m", "d", "v", "x", "I"])("フラグ %s は使えない", (f) => {
      expect(checkRegexFlags(`i${f}`)).toMatchObject({ reason: "flags", position: 1, end: 2 });
      expect(reason("a", f)).toBe("flags");
    });

    test("重複したフラグは使えない", () => {
      expect(checkRegexFlags("isi")).toMatchObject({ reason: "flags", position: 2 });
      expect(reason("a", "uu")).toBe("flags");
    });

    test("checkRegex のフラグの誤りには位置を付けない（位置はフラグの文字列の中なので）", () => {
      const p = checkRegex("a", "g");
      expect(p?.position).toBeUndefined();
    });
  });

  describe("構文（syntax）", () => {
    test.each(["(", ")", "a**", "*a", "+", "?", "[a", "\\", "a{2,1}", "(?", "(?<a", "(?<=a)+", "{2}"])("%s は構文エラー", (p) => {
      expect(reason(p)).toBe("syntax");
    });

    test("u なしでは Annex B に従う", () => {
      for (const p of ["a{", "a{,2}", "{a}", "]", "}", "\\p{L}", "\\u{41}", "\\k<n>", "\\c", "\\8"]) {
        expect(reason(p)).toBeUndefined();
      }
    });

    test("u 付きでは Annex B の構文を使えない", () => {
      for (const p of ["a{", "]", "}", "\\k<n>"]) {
        expect(reason(p, "u")).toBe("syntax");
      }
    });

    test("u 付きの Unicode プロパティとコードポイントのエスケープは使える", () => {
      expect(reason("\\p{Script=Katakana}+", "u")).toBeUndefined();
      expect(reason("[\\p{L}\\P{N}]", "u")).toBeUndefined();
      expect(reason("\\u{1F600}", "u")).toBeUndefined();
      expect(reason("\\p{Nope}", "u")).toBe("syntax");
    });

    test("ES2022 までの構文は使える", () => {
      for (const p of ["(?<y>\\d{4})-\\k<y>", "(?<=a)b", "(?<!a)b", "(?=a)b", "(?!a)b", "(?:ab)", "[^a-z]", "[]", "[^]", "a|b|", "\\bword\\B", ".", "^$", "\\x41\\u0041", "[\\]]"]) {
        expect(reason(p)).toBeUndefined();
      }
    });
  });

  describe("ES2022 より後の構文（unsupportedSyntax）", () => {
    test.each(["(?i:a)", "(?-i:a)", "(?ims-:a)", "(?i-s:a)", "x(?i:a)y"])("修飾子 %s は使えない", (p) => {
      expect(reason(p)).toBe("unsupportedSyntax");
      expect(reason(p, "u")).toBe("unsupportedSyntax");
    });

    test("修飾子の位置", () => {
      expect(checkRegex("x(?i:a)")).toMatchObject({ position: 1, end: 5 });
    });

    test("名前付きグループの重複は使えない（選択肢が別でも）", () => {
      expect(checkRegex("(?<x>a)|(?<x>b)")).toMatchObject({ reason: "unsupportedSyntax", position: 8, end: 13 });
      expect(reason("(?<x>a)(?<x>b)")).toBe("unsupportedSyntax");
      expect(reason("(?<x>a)|(?<y>b)")).toBeUndefined();
    });
  });

  describe("ネストした量指定子（nestedQuantifier）", () => {
    test.each([
      ["(a+)+", 4, 5],
      ["(a*)*", 4, 5],
      ["(a+)+$", 4, 5],
      ["(a|b*)*", 6, 7],
      ["(.*a){20}", 5, 9],
      ["(a?){3}", 4, 7],
      ["((ab)*c)+", 8, 9],
      ["(a{1,2})+", 8, 9],
      ["(a+){2}", 4, 7],
      ["(?:a+)+?", 6, 8],
      ["(\\d{1,3}\\.){3}", 11, 14],
      ["([a-z]+)*", 8, 9],
      ["(a+)+", 4, 5],
    ] as const)("%s は使えない（位置 %i〜%i）", (p, position, end) => {
      expect(checkRegex(p)).toMatchObject({ reason: "nestedQuantifier", position, end });
    });

    test.each(["(\\d{3}-)+", "(ab)+", "(a+)?", "(a+){1}", "(a+){0,1}", "a+b*", "(a{2})*", "[(]+", "\\(a+\\)+", "(a|b)+", "(?:a+)", "x{2}(y)+"])("%s は使える", (p) => {
      expect(reason(p)).toBeUndefined();
    });

    test("u 付きでも同じ規則", () => {
      expect(reason("(\\p{L}+)+", "u")).toBe("nestedQuantifier");
      expect(reason("(\\p{L}{2})+", "u")).toBeUndefined();
    });

    test("構文エラーがあればネストした量指定子より優先する", () => {
      expect(reason("(a+)+(")).toBe("syntax");
    });
  });
});

describe("isRegexSyntaxValid（メタスキーマの format: regex）", () => {
  test("構文エラーだけを不正とする", () => {
    expect(isRegexSyntaxValid("(")).toBe(false);
    expect(isRegexSyntaxValid("a{", "u")).toBe(false);
    expect(isRegexSyntaxValid("a{")).toBe(true);
    expect(isRegexSyntaxValid("a", "g")).toBe(false);
  });

  test("ES2022 より後の構文・長さ・ネストした量指定子は問わない（実行環境に依存せず同じ結果）", () => {
    for (const p of ["(?i:a)", "(?<x>a)|(?<x>b)", "(a+)+", "a".repeat(600)]) expect(isRegexSyntaxValid(p)).toBe(true);
  });
});

describe("compileRegex", () => {
  test("full は全体一致、partial は部分一致", () => {
    expect(compileRegex("b", "", "full")?.test("abc")).toBe(false);
    expect(compileRegex("b", "", "partial")?.test("abc")).toBe(true);
    expect(compileRegex("abc", "", "full")?.test("abc")).toBe(true);
    // 選択は全体を囲んでから一致させる（`^(?:a|b)$`）。
    expect(compileRegex("a|b", "", "full")?.test("ab")).toBe(false);
  });

  test("フラグが効く", () => {
    expect(compileRegex("abc", "i", "full")?.test("ABC")).toBe(true);
    expect(compileRegex("a.c", "", "full")?.test("a\nc")).toBe(false);
    expect(compileRegex("a.c", "s", "full")?.test("a\nc")).toBe(true);
    expect(compileRegex("^.$", "u", "partial")?.test("😀")).toBe(true);
    expect(compileRegex("^.$", "", "partial")?.test("😀")).toBe(false);
  });

  test("制約に違反するパターンは undefined", () => {
    expect(compileRegex("(a+)+", "", "full")).toBeUndefined();
    expect(compileRegex("a", "g", "partial")).toBeUndefined();
    expect(compileRegex("(", "", "partial")).toBeUndefined();
  });

  test("同じ引数なら同じ結果を返す（キャッシュ）", () => {
    const a = compileRegex("x+", "i", "full");
    expect(compileRegex("x+", "i", "full")).toBe(a);
    expect(compileRegex("x+", "i", "partial")).not.toBe(a);
  });
});
