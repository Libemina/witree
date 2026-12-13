// L-07：string の format の受理・拒否・正規化と、minLength・maxLength・pattern（本体仕様 §6.2・§6.3・§10.2）。
import { describe, expect, test } from "vitest";
import { checkValues, loadSchema, normalizeFormat, normalizeValue, type FieldDef, type NormalizeResult, type TypeDef } from "../src/index.ts";

const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: { fields: {}, children: { T: { cardinality: "many" } } },
  types: {
    T: {
      fields: {
        hostname: { type: "string", format: "hostname" },
        fqdn: { type: "string", format: "fqdn" },
        host: { type: "string", format: "host" },
        ipv4: { type: "string", format: "ipv4" },
        ipv6: { type: "string", format: "ipv6" },
        cidr: { type: "string", format: "cidr" },
        mac: { type: "string", format: "mac" },
        email: { type: "string", format: "email" },
        uri: { type: "string", format: "uri" },
        len: { type: "string", minLength: 2, maxLength: 3 },
        code: { type: "string", pattern: "[A-Z]{3}" },
        ci: { type: "string", pattern: "[a-z]+", patternFlags: "i" },
        uni: { type: "string", pattern: "\\p{L}+", patternFlags: "u" },
        lowerHost: { type: "string", format: "hostname", pattern: "[a-z.]+", maxLength: 5 },
        v6len: { type: "string", format: "ipv6", maxLength: 3 },
      },
    },
  },
};

const T: TypeDef = (() => {
  const loaded = loadSchema(JSON.stringify(SCHEMA));
  const t = loaded.model?.typeIndex.get("T");
  if (t === undefined) throw new Error(JSON.stringify(loaded.diagnostics));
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

/** 受理と正規化の結果。 */
function accepts(id: string, cases: readonly (readonly [string, string])[]): void {
  test.each(cases)("受理 %s → %s", (input, expected) => {
    expect(norm(id, input)).toEqual(okv(expected));
  });
}

/** 拒否（入力のまま format 違反）。 */
function rejects(id: string, cases: readonly string[]): void {
  test.each(cases.map((c) => [c]))("拒否 %j", (input) => {
    expect(norm(id, input)).toEqual(ngv(input, "format"));
  });
}

const label63 = "a".repeat(63);
const label64 = "a".repeat(64);
/** 63 文字のラベル 3 つ + 61 文字のラベルで 253 文字。 */
const name253 = `${label63}.${label63}.${label63}.${"b".repeat(61)}`;
const name254 = `${label63}.${label63}.${label63}.${"b".repeat(62)}`;

describe("hostname", () => {
  accepts("hostname", [
    ["localhost", "localhost"],
    ["Router-01", "router-01"],
    ["WWW.Example.COM", "www.example.com"],
    ["1host", "1host"], // RFC 1123 は先頭の数字を許す
    ["a", "a"],
    ["xn--bcher-kva.example", "xn--bcher-kva.example"],
    [label63, label63],
    [name253, name253],
    ["host.1a", "host.1a"],
  ]);
  rejects("hostname", [
    label64,
    name254,
    "example.com.", // 末尾のドットは fqdn だけ
    "-abc",
    "abc-",
    "a..b",
    ".a",
    "a_b",
    "a b",
    "bücher.example",
    "1.2.3.4", // 最後のラベルが数字だけ
    "999.1.1.1",
    "123",
  ]);
});

describe("fqdn", () => {
  accepts("fqdn", [
    ["Example.COM", "example.com"],
    ["example.com.", "example.com"],
    ["a.b.c.d", "a.b.c.d"],
    [name253, name253],
    [`${name253}.`, name253], // 末尾のドットを除いてから数える
  ]);
  rejects("fqdn", ["localhost", "localhost.", "example.com..", ".", name254, "a.-b", "a.123"]);
});

describe("host", () => {
  accepts("host", [
    ["010.0.0.1", "10.0.0.1"],
    ["2001:DB8::0001", "2001:db8::1"],
    ["NTP1", "ntp1"],
    ["ntp.Example.jp", "ntp.example.jp"],
  ]);
  rejects("host", ["999.1.1.1", "1.2.3", "[::1]", "example.com.", "a_b", "10.0.0.0/8"]);
});

describe("ipv4", () => {
  accepts("ipv4", [
    ["192.168.0.1", "192.168.0.1"],
    ["010.001.000.001", "10.1.0.1"],
    ["000.0.00.255", "0.0.0.255"],
  ]);
  rejects("ipv4", ["256.0.0.1", "1.2.3", "1.2.3.4.5", "1.2.3.0004", " 1.2.3.4", "::1", "localhost"]);
});

describe("ipv6（RFC 5952）", () => {
  accepts("ipv6", [
    ["2001:0DB8:0000:0000:0000:0000:0000:0001", "2001:db8::1"],
    ["::", "::"],
    ["0:0:0:0:0:0:0:1", "::1"],
    ["1:0:0:0:0:0:0:0", "1::"],
    // 0 が 1 グループだけなら :: にしない
    ["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],
    ["2001:db8::1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],
    // 最長の並びを圧縮する
    ["2001:0:0:1:0:0:0:1", "2001:0:0:1::1"],
    // 同じ長さなら先頭側
    ["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
    // IPv4 射影は混在表記
    ["::FFFF:192.0.2.1", "::ffff:192.0.2.1"],
    ["0:0:0:0:0:ffff:c000:0201", "::ffff:192.0.2.1"],
    // IPv4 射影以外は 16 進
    ["::192.0.2.1", "::c000:201"],
    ["64:ff9b::192.0.2.1", "64:ff9b::c000:201"],
    ["::ffff:0:192.0.2.1", "::ffff:0:c000:201"],
  ]);
  rejects("ipv6", ["1::2::3", "12345::", "1:2:3:4:5:6:7:8:9", "fe80::1%eth0", "192.168.0.1", "[::1]", "g::1"]);
});

describe("cidr", () => {
  accepts("cidr", [
    ["10.0.0.0/8", "10.0.0.0/8"],
    ["010.000.000.000/8", "10.0.0.0/8"],
    ["192.168.1.0/24", "192.168.1.0/24"],
    ["0.0.0.0/0", "0.0.0.0/0"],
    ["192.168.1.1/32", "192.168.1.1/32"],
    ["2001:DB8:0:0::/32", "2001:db8::/32"],
    ["::/0", "::/0"],
  ]);
  rejects("cidr", ["10.0.0.0", "10.0.0.0/33", "10.0.0.0/08", "::/129", "10.0.0.0/8/8", "example.com/8"]);

  test.each([["10.0.0.1/8"], ["192.168.1.128/24"], ["2001:db8::1/64"]])("ホスト部が 0 でない %s は cidrHostBits（入力のまま）", (input) => {
    expect(norm("cidr", input)).toEqual(ngv(input, "cidrHostBits"));
  });
});

describe("mac", () => {
  accepts("mac", [
    ["aa:bb:cc:dd:ee:ff", "aa:bb:cc:dd:ee:ff"],
    ["AA-BB-CC-DD-EE-FF", "aa:bb:cc:dd:ee:ff"],
    ["AABB.CCDD.EEFF", "aa:bb:cc:dd:ee:ff"],
    ["00:1A:2b:3C:4d:5E", "00:1a:2b:3c:4d:5e"],
  ]);
  rejects("mac", [
    "aa:bb:cc:dd:ee",
    "aa:bb:cc:dd:ee:ff:00",
    "aa:bb-cc:dd:ee:ff", // 区切りの混在
    "a:bb:cc:dd:ee:ff",
    "aabbccddeeff",
    "aabb.ccdd.eef",
    "gg:bb:cc:dd:ee:ff",
    "aa:bb:cc:dd:ee:ff:00:11", // EUI-64 は不可
  ]);
});

describe("email", () => {
  accepts("email", [
    ["user@example.com", "user@example.com"],
    ["First.Last+tag@Example.COM", "First.Last+tag@Example.COM"], // 正規化しない
    ["a!#$%&'*/=?^_`{|}~-@example.jp", "a!#$%&'*/=?^_`{|}~-@example.jp"],
    [`${"x".repeat(64)}@example.com`, `${"x".repeat(64)}@example.com`],
  ]);
  rejects("email", [
    "user",
    "@example.com",
    "user@",
    "user@localhost", // ドメインは 2 ラベル以上
    "user@example.com.",
    "user@[192.0.2.1]",
    '"quoted"@example.com',
    ".user@example.com",
    "user.@example.com",
    "us..er@example.com",
    "a@b@example.com",
    "user name@example.com",
    "ユーザー@example.com",
    `${"x".repeat(65)}@example.com`,
  ]);

  test("全体は 254 文字以下", () => {
    const local = "x".repeat(64);
    const e254 = `${local}@${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(61)}`;
    const e255 = `${local}@${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(62)}`;
    expect(e254.length).toBe(254);
    expect(e255.length).toBe(255);
    expect(norm("email", e254)).toEqual(okv(e254));
    expect(norm("email", e255)).toEqual(ngv(e255, "format"));
  });
});

describe("uri", () => {
  const valid = [
    "https://example.com",
    "https://example.com/",
    "HTTP://Example.COM:8080/a/b?x=1&y=2#top",
    "https://user:pass@example.com/path",
    "http://192.0.2.1/",
    "http://[2001:db8::1]:80/",
    "http://[v1.fe80::a+en1]/",
    "https://example.com/%E3%81%82",
    "https://example.com:/",
    "file:///C:/work/a.txt",
    "mailto:user@example.com",
    "urn:isbn:0451450523",
    "tel:+81-3-1234-5678",
    "a:",
    "news:comp.infosystems.www",
    "https://example.com/?q=a/b?c#frag/x?y",
  ];
  accepts(
    "uri",
    valid.map((u) => [u, u] as const),
  );
  rejects("uri", [
    "example.com",
    "//example.com/path",
    "/path/only",
    "1http://example.com",
    "ht tp://example.com",
    "https://example.com/a b",
    "https://example.com/あ",
    "https://example.com/%E3%8",
    "https://example.com/%zz",
    "https://exa mple.com/",
    "https://example.com:80a/",
    "http://[::1/",
    "http://[::g]/",
    "http://[::1]x/",
    "https://a@b@example.com/",
    "https://example.com/#a#b",
    "https://example.com/<x>",
    "https://example.com/\\x",
  ]);
});

describe("format のない string", () => {
  test("任意の文字列をそのまま受理する", () => {
    expect(norm("len", "ab")).toEqual(okv("ab"));
    expect(normalizeValue(field("code"), "ABC")).toEqual(okv("ABC"));
  });
});

describe("normalizeFormat（直接呼び出し）", () => {
  test("format ごとの結果", () => {
    expect(normalizeFormat("fqdn", "A.B.")).toEqual({ ok: true, value: "a.b" });
    expect(normalizeFormat("ipv4", "1.2.3")).toEqual({ ok: false, violation: "format" });
    expect(normalizeFormat("cidr", "10.0.0.1/8")).toEqual({ ok: false, violation: "cidrHostBits" });
  });
});

describe("minLength・maxLength", () => {
  test("範囲内は適合", () => {
    expect(norm("len", "ab")).toEqual(okv("ab"));
    expect(norm("len", "abc")).toEqual(okv("abc"));
  });
  test("範囲外は違反（値はそのまま）", () => {
    expect(norm("len", "a")).toEqual(ngv("a", "minLength"));
    expect(norm("len", "abcd")).toEqual(ngv("abcd", "maxLength"));
  });
  test("コードポイント数で数える（サロゲートペアは 1 文字）", () => {
    expect(norm("len", "😀😀😀")).toEqual(okv("😀😀😀"));
    expect(norm("len", "😀")).toEqual(ngv("😀", "minLength"));
  });
  test("空文字は null に正規化され、minLength を見ない", () => {
    expect(norm("len", "")).toEqual(okv(null));
  });
});

describe("pattern", () => {
  test("全体一致で検査する", () => {
    expect(norm("code", "ABC")).toEqual(okv("ABC"));
    expect(norm("code", "ABCD")).toEqual(ngv("ABCD", "pattern"));
    expect(norm("code", "xABC")).toEqual(ngv("xABC", "pattern"));
    expect(norm("code", "abc")).toEqual(ngv("abc", "pattern"));
  });
  test("patternFlags を使う", () => {
    expect(norm("ci", "AbC")).toEqual(okv("AbC"));
    expect(norm("ci", "Ab1")).toEqual(ngv("Ab1", "pattern"));
    expect(norm("uni", "あいう")).toEqual(okv("あいう"));
    expect(norm("uni", "あ1")).toEqual(ngv("あ1", "pattern"));
  });
  test("正規表現の制約に違反する pattern（S15）は検査しない", () => {
    const loaded = loadSchema(
      JSON.stringify({ ...SCHEMA, types: { T: { fields: { bad: { type: "string", pattern: "(a+)+" } } } } }),
    );
    const bad = loaded.model?.typeIndex.get("T")?.fieldIndex.get("bad");
    if (bad === undefined) throw new Error("bad がない");
    expect(normalizeValue(bad, "zzz")).toEqual(okv("zzz"));
  });
});

describe("format の正規化と制約の順序", () => {
  test("pattern・maxLength は正規化した後の値で検査する", () => {
    // pattern は小文字だけだが、正規化（小文字化）した後なら一致する
    expect(norm("lowerHost", "ABC")).toEqual(okv("abc"));
    // 正規化した後の値で長さを数える（"::0:0:1" は 7 文字だが "::1" は 3 文字）
    expect(norm("v6len", "::0:0:1")).toEqual(okv("::1"));
  });
  test("制約の違反は正規化した値に付ける", () => {
    expect(norm("lowerHost", "ABCDEF")).toEqual(ngv("abcdef", "maxLength"));
    expect(norm("lowerHost", "A-B")).toEqual(ngv("a-b", "pattern"));
    expect(norm("v6len", "2001:DB8::1")).toEqual(ngv("2001:db8::1", "maxLength"));
  });
  test("format に合わなければ制約は見ずに入力のまま返す", () => {
    expect(norm("lowerHost", "A_B_C_D")).toEqual(ngv("A_B_C_D", "format"));
  });
  test("孤立サロゲートは format より先に報告する", () => {
    expect(norm("hostname", "a\ud83d")).toEqual(ngv("a\ud83d", "loneSurrogate"));
  });
  test("正規化は冪等", () => {
    for (const [id, input] of [
      ["hostname", "WWW.Example.COM"],
      ["fqdn", "Example.COM."],
      ["ipv6", "0:0:0:0:0:FFFF:C000:0201"],
      ["cidr", "2001:DB8:0:0::/32"],
      ["mac", "AABB.CCDD.EEFF"],
      ["lowerHost", "ABC"],
    ] as const) {
      const once = norm(id, input);
      expect(once.ok).toBe(true);
      expect(norm(id, once.value)).toEqual(once);
    }
  });
});

describe("D10（checkValues）", () => {
  const check = (values: Record<string, unknown>) => checkValues(T, { values, node: "n1", line: 1 }, "data.jsonl");

  test.each([
    ["hostname", "a_b", "format"],
    ["ipv4", "256.0.0.1", "format"],
    ["cidr", "10.0.0.1/8", "cidrHostBits"],
    ["len", "a", "minLength"],
    ["len", "abcd", "maxLength"],
    ["code", "abc", "pattern"],
  ])("%s = %j は D10（%s）", (id, value, reason) => {
    const diagnostics = check({ [id]: value });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ code: "D10", severity: "error", at: { node: "n1", field: id, part: "data.jsonl", line: 1 }, detail: { reason, value } });
  });

  test("適合する値・正規化できる値は D10 にならない", () => {
    expect(
      check({
        hostname: "Router-01",
        ipv4: "010.0.0.1",
        cidr: "10.0.0.0/8",
        mac: "AABB.CCDD.EEFF",
        email: "user@example.com",
        uri: "https://example.com/",
        len: "abc",
        code: "ABC",
        lowerHost: "ABC",
      }),
    ).toEqual([]);
  });
});
