import { describe, expect, test } from "vitest";
import {
  add,
  avg,
  compareDecimal,
  div,
  formatDecimal,
  mul,
  neg,
  parseDecimal,
  parseDecimalLiteral,
  rescale,
  sub,
  sum,
  toNumber,
  wavg,
  type Decimal,
} from "../src/decimal.ts";

/** 保存形式の文字列から読む（テスト用。読めなければ失敗させる）。 */
function d(text: string): Decimal {
  const x = parseDecimal(text);
  if (x === undefined) throw new Error(`読めない: ${text}`);
  return x;
}

/** 値の桁数のまま文字列にする。 */
function s(x: Decimal | undefined): string | undefined {
  return x === undefined ? undefined : formatDecimal(x, x.scale);
}

describe("parseDecimal / formatDecimal", () => {
  test("保存形式を読み、小数桁を保つ", () => {
    expect(d("1234.50")).toEqual({ units: 123450n, scale: 2 });
    expect(d("-0.05")).toEqual({ units: -5n, scale: 2 });
    expect(d("0")).toEqual({ units: 0n, scale: 0 });
    expect(d("-12")).toEqual({ units: -12n, scale: 0 });
  });

  test("保存形式に合わない文字列は undefined", () => {
    for (const text of ["", "-", "+1", "01", "1.", ".5", "1e3", "1,000", " 1", "1 ", "NaN", "Infinity", "--1", "1.2.3", "１"]) {
      expect(parseDecimal(text), text).toBeUndefined();
    }
  });

  test("式の数値リテラルは先頭のゼロを許し、符号を許さない", () => {
    expect(parseDecimalLiteral("007.50")).toEqual({ units: 750n, scale: 2 });
    expect(parseDecimalLiteral("0")).toEqual({ units: 0n, scale: 0 });
    for (const text of ["-1", "+1", ".5", "1.", "1e3", ""]) {
      expect(parseDecimalLiteral(text), text).toBeUndefined();
    }
  });

  test("scale 桁に揃えて書き出す", () => {
    expect(formatDecimal(d("1234.5"), 2)).toBe("1234.50");
    expect(formatDecimal(d("0.05"), 2)).toBe("0.05");
    expect(formatDecimal(d("-0.05"), 4)).toBe("-0.0500");
    expect(formatDecimal(d("12"), 0)).toBe("12");
    expect(formatDecimal(d("12"), 3)).toBe("12.000");
  });

  test("ゼロに - を付けない（-0 を出さない）", () => {
    expect(formatDecimal(d("-0.00"), 2)).toBe("0.00");
    expect(formatDecimal(d("-0.004"), 2)).toBe("0.00");
    expect(formatDecimal(d("-0"), 0)).toBe("0");
  });

  test("読み書きを往復しても変わらない", () => {
    for (const text of ["0", "1", "-1", "0.5", "-0.5", "1234567890123456789012345678901234567890.123456789012345678"]) {
      expect(s(d(text))).toBe(text);
    }
  });
});

describe("加減乗は正確", () => {
  test("0.1 + 0.2 = 0.3（浮動小数点の誤差がない）", () => {
    expect(s(add(d("0.1"), d("0.2")))).toBe("0.3");
  });

  test("桁数の違う値どうし", () => {
    expect(s(add(d("1.5"), d("0.25")))).toBe("1.75");
    expect(s(sub(d("1"), d("0.001")))).toBe("0.999");
    expect(s(sub(d("0.25"), d("1.5")))).toBe("-1.25");
  });

  test("乗算の桁数は両辺の和", () => {
    expect(s(mul(d("1.5"), d("0.25")))).toBe("0.375");
    expect(s(mul(d("-1.10"), d("3")))).toBe("-3.30");
    expect(s(mul(d("-2"), d("-0.5")))).toBe("1.0");
  });

  test("Number.MAX_SAFE_INTEGER を超えても正確", () => {
    expect(s(add(d("9007199254740993"), d("0.01")))).toBe("9007199254740993.01");
    expect(s(mul(d("99999999999999999999.99"), d("99999999999999999999.99")))).toBe(
      "9999999999999999999998000000000000000000.0001",
    );
  });

  test("neg と sum", () => {
    expect(s(neg(d("1.20")))).toBe("-1.20");
    expect(s(neg(d("0")))).toBe("0");
    expect(s(sum([d("0.1"), d("0.2"), d("-0.05")]))).toBe("0.25");
    expect(s(sum([]))).toBe("0");
  });
});

describe("丸め（half-up。負数は 0 から遠い方へ）", () => {
  test("rescale：ちょうど .5 は切り上げ、.4999… は切り捨て", () => {
    expect(s(rescale(d("2.5"), 0))).toBe("3");
    expect(s(rescale(d("2.4999999"), 0))).toBe("2");
    expect(s(rescale(d("1.005"), 2))).toBe("1.01");
    expect(s(rescale(d("1.0049"), 2))).toBe("1.00");
  });

  test("rescale：負数の .5 は 0 から遠い方へ", () => {
    expect(s(rescale(d("-2.5"), 0))).toBe("-3");
    expect(s(rescale(d("-2.4999999"), 0))).toBe("-2");
    expect(s(rescale(d("-1.005"), 2))).toBe("-1.01");
    expect(s(rescale(d("-0.5"), 0))).toBe("-1");
  });

  test("rescale：桁を増やすのは正確", () => {
    expect(s(rescale(d("1.5"), 3))).toBe("1.500");
  });

  test("div：scale 桁に四捨五入する", () => {
    expect(s(div(d("1"), d("3"), 2))).toBe("0.33");
    expect(s(div(d("2"), d("3"), 2))).toBe("0.67");
    expect(s(div(d("1"), d("8"), 2))).toBe("0.13"); // 0.125 → 0.13
    expect(s(div(d("-1"), d("8"), 2))).toBe("-0.13");
    expect(s(div(d("1"), d("-8"), 2))).toBe("-0.13");
    expect(s(div(d("-1"), d("-8"), 2))).toBe("0.13");
    expect(s(div(d("10.00"), d("0.4"), 0))).toBe("25");
  });

  test("div：丸めは 1 回だけ（途中で丸めない）", () => {
    // 0.1449… を 1 桁目→2 桁目と二度丸めると 0.15 になるが、一度なら 0.14
    expect(s(div(d("1.449"), d("10"), 2))).toBe("0.14");
  });

  test("div：scale 0 と 18", () => {
    expect(s(div(d("7"), d("2"), 0))).toBe("4");
    expect(s(div(d("1"), d("3"), 18))).toBe("0.333333333333333333");
    expect(s(div(d("2"), d("3"), 18))).toBe("0.666666666666666667");
  });

  test("div：0 で割ると undefined", () => {
    expect(div(d("1"), d("0"), 2)).toBeUndefined();
    expect(div(d("1"), d("0.00"), 2)).toBeUndefined();
    expect(div(d("0"), d("0"), 0)).toBeUndefined();
  });

  test("0 でない値で割るなら undefined にならない", () => {
    expect(s(div(d("0"), d("5"), 2))).toBe("0.00");
  });
});

describe("avg / wavg", () => {
  test("avg は scale 桁に四捨五入する", () => {
    expect(s(avg([d("1"), d("2")], 0))).toBe("2"); // 1.5 → 2
    expect(s(avg([d("-1"), d("-2")], 0))).toBe("-2"); // -1.5 → -2
    expect(s(avg([d("1.00"), d("2.00"), d("2.00")], 2))).toBe("1.67");
    expect(s(avg([d("0.1"), d("0.2")], 3))).toBe("0.150");
  });

  test("avg は空なら undefined", () => {
    expect(avg([], 2)).toBeUndefined();
  });

  test("wavg は Σ(値×重み) ÷ Σ重み を scale 桁に四捨五入する", () => {
    // (10×1 + 20×2) / 3 = 16.666… → 16.67
    expect(s(wavg([[d("10"), d("1")], [d("20"), d("2")]], 2))).toBe("16.67");
    // (0.5×1 + 0.25×3) / 4 = 0.3125 → 0.313
    expect(s(wavg([[d("0.5"), d("1")], [d("0.25"), d("3")]], 3))).toBe("0.313");
    expect(s(wavg([[d("-0.5"), d("1")], [d("-0.25"), d("3")]], 3))).toBe("-0.313");
  });

  test("wavg は重みの合計が 0 なら undefined", () => {
    expect(wavg([[d("10"), d("0")], [d("20"), d("0.00")]], 2)).toBeUndefined();
    expect(wavg([[d("10"), d("1")], [d("20"), d("-1")]], 2)).toBeUndefined();
    expect(wavg([], 2)).toBeUndefined();
  });

  test("wavg は重みの合計が 0 でなければ undefined にならない", () => {
    expect(s(wavg([[d("10"), d("0")], [d("20"), d("1")]], 0))).toBe("20");
  });
});

describe("compareDecimal / toNumber", () => {
  test("桁数が違っても値で比べる", () => {
    expect(compareDecimal(d("1.0"), d("1.00"))).toBe(0);
    expect(compareDecimal(d("1.01"), d("1.1"))).toBe(-1);
    expect(compareDecimal(d("-1.1"), d("-1.01"))).toBe(-1);
    expect(compareDecimal(d("10"), d("9.999"))).toBe(1);
    expect(compareDecimal(d("-0"), d("0.00"))).toBe(0);
  });

  test("toNumber は 10 進文字列から変換し、-0 を出さない", () => {
    expect(toNumber(d("1234.50"))).toBe(1234.5);
    expect(toNumber(d("-0.1"))).toBe(-0.1);
    expect(Object.is(toNumber(d("-0.00")), 0)).toBe(true);
  });
});

describe("乱数による性質の確認（固定シード）", () => {
  // 依存を増やさないため、固定シードの xorshift32 をテスト内に持つ。
  function xorshift32(seed: number): () => number {
    let x = seed >>> 0 || 1;
    return () => {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      return x;
    };
  }
  const next = xorshift32(0x2545f491);
  const randomDecimal = (): Decimal => {
    const digits = 1 + (next() % 25);
    let text = "";
    for (let i = 0; i < digits; i++) text += String(next() % 10);
    const scale = next() % 8;
    const units = BigInt(text) * (next() % 2 === 0 ? 1n : -1n);
    return { units, scale };
  };
  const absBig = (n: bigint): bigint => (n < 0n ? -n : n);

  test("div の結果 q は真の商との差が 0.5 単位以内で、ちょうど半分なら 0 から遠い方", () => {
    for (let i = 0; i < 2000; i++) {
      const a = randomDecimal();
      const b = randomDecimal();
      if (b.units === 0n) continue;
      const scale = next() % 19;
      const q = div(a, b, scale);
      expect(q).toBeDefined();
      if (q === undefined) continue;
      expect(q.scale).toBe(scale);
      // 真の商 × 10^scale = N / D
      const n = a.units * 10n ** BigInt(b.scale + scale);
      const dd = b.units * 10n ** BigInt(a.scale);
      const twiceError = absBig(2n * (n - q.units * dd)); // |2(N − qD)|
      expect(twiceError <= absBig(dd)).toBe(true);
      if (twiceError === absBig(dd)) {
        // 半分ちょうど：|q| は |N/D| より大きい側
        expect(absBig(q.units * dd) > absBig(n)).toBe(true);
      }
    }
  });

  test("加減は逆演算で元に戻り、乗算は可換で、比較は差の符号と一致する", () => {
    for (let i = 0; i < 2000; i++) {
      const a = randomDecimal();
      const b = randomDecimal();
      expect(compareDecimal(sub(add(a, b), b), a)).toBe(0);
      expect(compareDecimal(mul(a, b), mul(b, a))).toBe(0);
      const diff = sub(a, b).units;
      expect(compareDecimal(a, b)).toBe(diff < 0n ? -1 : diff > 0n ? 1 : 0);
      expect(compareDecimal(d(formatDecimal(a, a.scale)), a)).toBe(0);
    }
  });
});

describe("scale の前提違反", () => {
  test("負数や整数でない scale は RangeError", () => {
    expect(() => rescale(d("1"), -1)).toThrow(RangeError);
    expect(() => div(d("1"), d("2"), 1.5)).toThrow(RangeError);
    expect(() => formatDecimal(d("1"), Number.NaN)).toThrow(RangeError);
  });
});
