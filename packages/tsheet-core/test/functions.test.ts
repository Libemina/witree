// X-05：関数ライブラリ（本体仕様 §10.3）。すべての関数について、空値を含むケースと含まないケースを試す。
import { describe, expect, test } from "vitest";
import { parseDecimal } from "../src/decimal.ts";
import { DEFAULT_FISCAL, type FiscalSettings } from "../src/date.ts";
import { FUNCTIONS } from "../src/expr/functions.ts";
import { callFunction, FUNCTION_IMPLS, LIMIT_EXCEEDED, type FunctionEnv, type FunctionResult, type NodeContext } from "../src/eval/functions.ts";
import { binary, DECIMAL_GUARD_DIGITS } from "../src/eval/operators.ts";
import { bool, date, datetime, dec, num, str, textOf, type RtValue } from "../src/eval/value.ts";

const B = null;

function d(text: string): RtValue {
  const v = parseDecimal(text);
  if (v === undefined) throw new Error(text);
  return dec(v);
}

const NODE: NodeContext = {
  id: "11111111-1111-4111-8111-111111111111",
  depth: () => 2,
  outline: () => "1.3",
  created: "2026-01-02T03:04:05Z",
  updated: "2026-02-03T04:05:06Z",
  createdBy: "alice",
  updatedBy: "bob",
};

const ENV: FunctionEnv = {
  clock: { today: "2026-12-13", now: "2026-12-13T01:02:03Z" },
  fiscal: DEFAULT_FISCAL,
  node: NODE,
};

function call(name: string, args: RtValue[], env: Partial<FunctionEnv> = {}, resultType?: Parameters<typeof callFunction>[3]): FunctionResult {
  return callFunction(name, args, { ...ENV, ...env }, resultType);
}

/** 結果を比べやすい形にする（decimal は保存形式の文字列）。 */
function show(r: FunctionResult): unknown {
  if (r === LIMIT_EXCEEDED) return "LIMIT";
  if (r === null) return null;
  if (r.type === "decimal") return `dec:${textOf(r) ?? ""}`;
  if (r.type === "list") return r.value;
  return r.value;
}

function expectCall(name: string, args: RtValue[], expected: unknown, env: Partial<FunctionEnv> = {}): void {
  expect(show(call(name, args, env))).toEqual(expected);
}

describe("関数の表", () => {
  test("実装のある関数は FUNCTIONS（型検査の表）とちょうど同じ", () => {
    expect([...FUNCTION_IMPLS.keys()]).toEqual([...FUNCTIONS.keys()]);
  });

  test("未知の関数は空", () => {
    expect(call("NOPE", [])).toBeNull();
  });
});

describe("論理", () => {
  test("IF", () => {
    expectCall("IF", [bool(true), num(1), num(2)], 1);
    expectCall("IF", [bool(false), num(1), num(2)], 2);
    expectCall("IF", [B, num(1), num(2)], null);
    expectCall("IF", [bool(true), B, num(2)], null); // 選ばれた側が空
    expectCall("IF", [bool(false), B, num(2)], 2); // 選ばれなかった側の空は伝播しない
  });

  test("IF の結果型が number なら decimal を number にする", () => {
    expect(call("IF", [bool(true), d("1.50"), num(2)], {}, "number")).toEqual(num(1.5));
    expect(show(call("IF", [bool(true), d("1.50"), d("2")], {}, "decimal"))).toBe("dec:1.50");
  });

  test("AND：FALSE が 1 つでもあれば空があっても FALSE", () => {
    expectCall("AND", [bool(true), bool(true)], true);
    expectCall("AND", [bool(true), bool(false)], false);
    expectCall("AND", [B, bool(false)], false);
    expectCall("AND", [bool(true), B], null);
    expectCall("AND", [B], null);
  });

  test("OR：TRUE が 1 つでもあれば空があっても TRUE", () => {
    expectCall("OR", [bool(false), bool(false)], false);
    expectCall("OR", [bool(false), bool(true)], true);
    expectCall("OR", [B, bool(true)], true);
    expectCall("OR", [bool(false), B], null);
  });

  test("NOT", () => {
    expectCall("NOT", [bool(true)], false);
    expectCall("NOT", [bool(false)], true);
    expectCall("NOT", [B], null);
  });

  test("ISBLANK", () => {
    expectCall("ISBLANK", [B], true);
    expectCall("ISBLANK", [str("")], false); // 空文字は空値と区別する
    expectCall("ISBLANK", [num(0)], false);
    expectCall("ISBLANK", [{ type: "list", value: ["a"] }], false);
    expectCall("ISBLANK", [{ type: "list", value: [] }], true);
  });

  test("COALESCE：最初の空でない引数", () => {
    expectCall("COALESCE", [B, num(2), num(3)], 2);
    expectCall("COALESCE", [num(1), B], 1);
    expectCall("COALESCE", [B, B], null);
    expectCall("COALESCE", [{ type: "list", value: [] }, { type: "list", value: ["x"] }], ["x"]);
    expect(call("COALESCE", [B, d("2.5"), num(1)], {}, "number")).toEqual(num(2.5));
  });
});

describe("数値", () => {
  test("ROUND（number）：最短表現の 10 進を half-up で丸める", () => {
    expectCall("ROUND", [num(2.675), num(2)], 2.68); // 2 進では 2.67499… だが Excel と同じく 2.68
    expectCall("ROUND", [num(2.5), num(0)], 3);
    expectCall("ROUND", [num(-2.5), num(0)], -3); // 0 から遠い方
    expectCall("ROUND", [num(1234.5678), num(-2)], 1200);
    expectCall("ROUND", [num(1.005), num(2)], 1.01);
    expectCall("ROUND", [num(1.25), num(1.9)], 1.3); // 桁数は 0 方向に切り捨て
    expectCall("ROUND", [num(-0.4), num(0)], 0); // −0 にしない
    expectCall("ROUND", [num(1e21), num(-20)], 1e21);
    expectCall("ROUND", [num(1.5e-7), num(7)], 2e-7);
    expectCall("ROUND", [num(123), num(1000)], 123);
    expectCall("ROUND", [num(123), num(-1000)], 0);
    expect(Object.is(show(call("ROUND", [num(-0.4), num(0)])), 0)).toBe(true);
  });

  test("ROUND（decimal）：結果も decimal", () => {
    expectCall("ROUND", [d("1.255"), num(2)], "dec:1.26");
    expectCall("ROUND", [d("-1.255"), num(2)], "dec:-1.26");
    expectCall("ROUND", [d("1234.5"), num(-2)], "dec:1200");
    expectCall("ROUND", [d("1.5"), num(3)], "dec:1.5"); // 桁を増やさない
  });

  test("ROUND の空", () => {
    expectCall("ROUND", [B, num(2)], null);
    expectCall("ROUND", [num(1.5), B], null);
  });

  test("ABS", () => {
    expectCall("ABS", [num(-3)], 3);
    expectCall("ABS", [d("-1.50")], "dec:1.50");
    expectCall("ABS", [d("2")], "dec:2");
    expectCall("ABS", [B], null);
  });

  test("MIN / MAX", () => {
    expectCall("MIN", [num(3), num(1), num(2)], 1);
    expectCall("MAX", [num(3), num(1), num(2)], 3);
    expectCall("MAX", [d("1.10"), d("1.2")], "dec:1.2");
    expectCall("MAX", [d("1.5"), num(1)], 1.5); // 混ざれば number
    expectCall("MIN", [date("2026-03-01"), date("2025-12-31")], "2025-12-31");
    // datetime は UTC に換算して比べる
    expectCall("MIN", [datetime("2026-01-01T09:00:00+09:00"), datetime("2026-01-01T00:30:00Z")], "2026-01-01T09:00:00+09:00");
    expectCall("MAX", [datetime("2026-01-01T09:00:00+09:00"), datetime("2026-01-01T00:30:00Z")], "2026-01-01T00:30:00Z");
    // 同じ時刻なら先の引数の表記
    expectCall("MAX", [datetime("2026-01-01T00:00:00Z"), datetime("2026-01-01T09:00:00+09:00")], "2026-01-01T00:00:00Z");
    expectCall("MIN", [num(1)], 1);
    expectCall("MIN", [num(1), B], null);
    expectCall("MAX", [B], null);
  });

  test("MOD：結果の符号は除数に合わせる", () => {
    expectCall("MOD", [num(7), num(3)], 1);
    expectCall("MOD", [num(-7), num(3)], 2);
    expectCall("MOD", [num(7), num(-3)], -2);
    expectCall("MOD", [num(-7), num(-3)], -1);
    expectCall("MOD", [num(6), num(3)], 0);
    expectCall("MOD", [num(5.5), num(2)], 1.5);
    expectCall("MOD", [d("-7.5"), d("2")], "dec:0.5");
    expectCall("MOD", [d("7.25"), d("-2")], "dec:-0.75");
    expectCall("MOD", [d("7.5"), num(2)], 1.5);
    expectCall("MOD", [num(1), num(0)], null);
    expectCall("MOD", [d("1"), d("0.00")], null);
    expectCall("MOD", [B, num(2)], null);
    expectCall("MOD", [num(2), B], null);
  });
});

describe("文字列", () => {
  test("LEN はコードポイントで数える", () => {
    expectCall("LEN", [str("abc")], 3);
    expectCall("LEN", [str("日本語")], 3);
    expectCall("LEN", [str("😀a")], 2);
    expectCall("LEN", [str("")], 0);
    expectCall("LEN", [B], null);
  });

  test("LEFT / RIGHT", () => {
    expectCall("LEFT", [str("abcdef"), num(2)], "ab");
    expectCall("RIGHT", [str("abcdef"), num(2)], "ef");
    expectCall("LEFT", [str("😀😁😂"), num(2)], "😀😁");
    expectCall("RIGHT", [str("😀😁😂"), num(1)], "😂");
    expectCall("LEFT", [str("abc"), num(10)], "abc");
    expectCall("RIGHT", [str("abc"), num(0)], "");
    expectCall("LEFT", [str("abc"), num(1.9)], "a"); // 0 方向に切り捨て
    expectCall("LEFT", [str("abc"), d("2.0")], "ab");
    expectCall("LEFT", [str("abc"), num(-1)], null);
    expectCall("RIGHT", [str("abc"), num(-1)], null);
    expectCall("LEFT", [B, num(1)], null);
    expectCall("RIGHT", [str("abc"), B], null);
  });

  test("UPPER / LOWER は単純ケース変換", () => {
    expectCall("UPPER", [str("abc xyz")], "ABC XYZ");
    expectCall("LOWER", [str("ABC Xyz")], "abc xyz");
    expectCall("UPPER", [str("straße")], "STRAßE"); // ß は単純大文字変換を持たない（SS にしない）
    expectCall("LOWER", [str("İ")], "i"); // U+0130 の単純小文字変換は i（完全変換の i̇ ではない）
    expectCall("LOWER", [str("ΟΔΟΣ")], "οδοσ"); // 語末のシグマも σ（文脈に依存しない）
    expectCall("UPPER", [str("ǆ")], "Ǆ");
    expectCall("UPPER", [str("𐐨")], "𐐀"); // U+10428 → U+10400（サロゲートペア）
    expectCall("UPPER", [str("ｱｲｳ日本")], "ｱｲｳ日本");
    expectCall("UPPER", [str("ｆｕｌｌ")], "ＦＵＬＬ");
    expectCall("UPPER", [B], null);
    expectCall("LOWER", [B], null);
  });

  test("TRIM は半角スペースだけを Excel と同じく処理する", () => {
    expectCall("TRIM", [str("  a   b  ")], "a b");
    expectCall("TRIM", [str("a b")], "a b");
    expectCall("TRIM", [str("   ")], "");
    expectCall("TRIM", [str("\ta\t")], "\ta\t"); // タブは対象外
    expectCall("TRIM", [str("　a　")], "　a　"); // 全角スペースは対象外
    expectCall("TRIM", [B], null);
  });

  test("REGEXMATCH は部分一致", () => {
    expectCall("REGEXMATCH", [str("Te1/0/1"), str("^Te[0-9]")], true);
    expectCall("REGEXMATCH", [str("ge-0/0/1"), str("^Te")], false);
    expectCall("REGEXMATCH", [str("abc"), str("B")], false);
    expectCall("REGEXMATCH", [str("abc"), str("B"), str("i")], true);
    expectCall("REGEXMATCH", [B, str("a")], null);
    expectCall("REGEXMATCH", [str("a"), B], null);
    expectCall("REGEXMATCH", [str("a"), str("a"), B], null);
  });

  test("REGEXMATCH の制約違反（リテラルでないパターン）は E20 の印", () => {
    expectCall("REGEXMATCH", [str("aaa"), str("(a+)+")], "LIMIT");
    expectCall("REGEXMATCH", [str("aaa"), str("a"), str("g")], "LIMIT");
    expectCall("REGEXMATCH", [str("aaa"), str("(")], "LIMIT");
  });
});

describe("日付", () => {
  test("TODAY / NOW は Host から読んだ値", () => {
    expect(call("TODAY", [])).toEqual(date("2026-12-13"));
    expect(call("NOW", [])).toEqual(datetime("2026-12-13T01:02:03Z"));
    expect(call("TODAY", [], { clock: { today: null, now: null } })).toBeNull();
    expect(call("NOW", [], { clock: { today: null, now: null } })).toBeNull();
  });

  test("DATE", () => {
    expect(call("DATE", [num(2026), num(13), num(1)])).toEqual(date("2027-01-01"));
    expect(call("DATE", [num(2024), num(2), num(29)])).toEqual(date("2024-02-29"));
    expect(call("DATE", [d("2026.9"), num(3), num(0)])).toEqual(date("2026-02-28"));
    expectCall("DATE", [num(10000), num(1), num(1)], null);
    expectCall("DATE", [B, num(1), num(1)], null);
    expectCall("DATE", [num(2026), B, num(1)], null);
    expectCall("DATE", [num(2026), num(1), B], null);
  });

  test("DAYS", () => {
    expectCall("DAYS", [date("2024-03-01"), date("2024-02-01")], 29);
    expectCall("DAYS", [date("2026-01-01"), date("2026-01-31")], -30);
    expectCall("DAYS", [B, date("2026-01-01")], null);
    expectCall("DAYS", [date("2026-01-01"), B], null);
  });

  test("FORMAT", () => {
    const april: FiscalSettings = { start: 4, label: "start" };
    expectCall("FORMAT", [date("2026-04-01"), str("YYYY/MM/DD FYQ")], "2026/04/01 2026Q1", { fiscal: april });
    expectCall("FORMAT", [datetime("2026-04-01T23:30:00+09:00"), str("DD HH:mm")], "01 23:30");
    expectCall("FORMAT", [str("2026-03"), str("YYYY年M月")], "2026年3月");
    expectCall("FORMAT", [str("2026-03"), str("DD")], null);
    expectCall("FORMAT", [str("abc"), str("YYYY")], null);
    expectCall("FORMAT", [B, str("YYYY")], null);
    expectCall("FORMAT", [date("2026-04-01"), B], null);
  });

  test("FISCAL_YEAR / FISCAL_QUARTER", () => {
    const aprilEnd: FiscalSettings = { start: 4, label: "end" };
    expectCall("FISCAL_YEAR", [date("2026-03-31")], 2026, { fiscal: aprilEnd });
    expectCall("FISCAL_YEAR", [date("2026-04-01")], 2027, { fiscal: aprilEnd });
    expectCall("FISCAL_QUARTER", [date("2026-03-31")], 4, { fiscal: aprilEnd });
    expectCall("FISCAL_QUARTER", [date("2026-04-01")], 1, { fiscal: aprilEnd });
    expectCall("FISCAL_YEAR", [B], null);
    expectCall("FISCAL_QUARTER", [B], null);
  });
});

describe("ネットワーク", () => {
  test("CIDR_CONTAINS", () => {
    expectCall("CIDR_CONTAINS", [str("10.0.0.0/8"), str("10.1.2.3")], true);
    expectCall("CIDR_CONTAINS", [str("10.0.0.0/8"), str("11.0.0.1")], false);
    expectCall("CIDR_CONTAINS", [str("10.1.2.3/8"), str("10.200.0.1")], true); // ホスト部は無視
    expectCall("CIDR_CONTAINS", [str("2001:db8::/32"), str("2001:DB8:1::1")], true);
    expectCall("CIDR_CONTAINS", [str("10.0.0.0/8"), str("::ffff:10.0.0.1")], false); // ファミリーが違う
    expectCall("CIDR_CONTAINS", [str("10.0.0.0/33"), str("10.0.0.1")], null); // 不正な形式
    expectCall("CIDR_CONTAINS", [str("10.0.0.0/8"), str("host")], null);
    expectCall("CIDR_CONTAINS", [B, str("10.0.0.1")], null);
    expectCall("CIDR_CONTAINS", [str("10.0.0.0/8"), B], null);
  });

  test("IS_IPV4 / IS_IPV6", () => {
    expectCall("IS_IPV4", [str("192.168.0.1")], true);
    expectCall("IS_IPV4", [str("192.168.000.001")], true); // 先頭のゼロを許す（§6.3）
    expectCall("IS_IPV4", [str("256.0.0.1")], false);
    expectCall("IS_IPV4", [str("::1")], false);
    expectCall("IS_IPV6", [str("::1")], true);
    expectCall("IS_IPV6", [str("192.168.0.1")], false);
    expectCall("IS_IPV4", [B], null);
    expectCall("IS_IPV6", [B], null);
  });
});

describe("ノード", () => {
  test("ID / DEPTH / OUTLINE / システム項目", () => {
    expectCall("ID", [], NODE.id);
    expectCall("DEPTH", [], 2);
    expectCall("OUTLINE", [], "1.3");
    expect(call("CREATED", [])).toEqual(datetime("2026-01-02T03:04:05Z"));
    expect(call("UPDATED", [])).toEqual(datetime("2026-02-03T04:05:06Z"));
    expectCall("CREATED_BY", [], "alice");
    expectCall("UPDATED_BY", [], "bob");
  });

  test("未記録のシステム項目、位置が決まらないノードは空", () => {
    const bare: NodeContext = { id: NODE.id, depth: () => null, outline: () => null };
    for (const name of ["DEPTH", "OUTLINE", "CREATED", "UPDATED", "CREATED_BY", "UPDATED_BY"]) {
      expectCall(name, [], null, { node: bare });
    }
    expectCall("CREATED", [], null, { node: { ...bare, created: "not-a-datetime" } });
  });

  test("ノードの文脈が無ければ空", () => {
    for (const name of ["ID", "DEPTH", "OUTLINE", "CREATED", "UPDATED", "CREATED_BY", "UPDATED_BY"]) {
      expect(callFunction(name, [], { clock: ENV.clock, fiscal: DEFAULT_FISCAL })).toBeNull();
    }
  });
});

describe("decimal の除算と ROUND", () => {
  test("割り切れる除算はそのまま丸める", () => {
    const q = binary("/", d("0.375"), d("3"), { decimalScale: 2 }); // 0.125 ちょうど
    expect(show(call("ROUND", [q, num(2)]))).toBe("dec:0.13");
  });

  test("予備桁でちょうど半分に見える値も、真の値を 1 回だけ丸めたのと同じになる", () => {
    // 1.00000000002 ÷ 2 = 0.50000000001。scale 0 + 予備桁 10 で切り捨てると 0.5000000000（真の値はこれより大きい）
    const q = binary("/", d("1.00000000002"), d("2"), { decimalScale: 0 });
    expect(show(call("ROUND", [q, num(0)]))).toBe("dec:1");
    // 1 − q の真の値は 0.49999999999 なので 0。予備桁の値だけを half-up すると 1 になってしまう
    const r = binary("-", d("1"), q);
    expect(show(call("ROUND", [r, num(0)]))).toBe("dec:0");
    // 負の側も同じ
    const nq = binary("/", d("-1.00000000002"), d("2"), { decimalScale: 0 });
    expect(show(call("ROUND", [nq, num(0)]))).toBe("dec:-1");
    expect(show(call("ROUND", [binary("-", d("-1"), nq), num(0)]))).toBe("dec:0");
    // & での文字列化も名目の scale に同じ規則で丸める
    expect(textOf(binary("-", d("1"), q))).toBe("0");
    expect(DECIMAL_GUARD_DIGITS).toBe(10);
  });
});
