// X-05：IPv4・IPv6・CIDR の解析（本体仕様 §6.3・§10.3）。
import { describe, expect, test } from "vitest";
import { cidrContains, formatIpv4, formatIpv6, parseCidr, parseIp, parseIpv4, parseIpv6 } from "../src/net.ts";

describe("IPv4", () => {
  test.each([
    ["0.0.0.0", 0n],
    ["255.255.255.255", 0xffffffffn],
    ["192.168.0.1", 0xc0a80001n],
    ["010.001.000.001", 0x0a010001n], // 先頭のゼロは 10 進として読む
  ])("受理する %s", (text, value) => {
    expect(parseIpv4(text)).toBe(value);
  });

  test.each(["256.0.0.1", "1.2.3", "1.2.3.4.5", "1.2.3.0004", "1..2.3", " 1.2.3.4", "1.2.3.4 ", "١.2.3.4", "a.b.c.d", "1.2.3.-4", ""])("拒否する %s", (text) => {
    expect(parseIpv4(text)).toBeUndefined();
  });
});

describe("IPv6", () => {
  test.each([
    ["::", 0n],
    ["::1", 1n],
    ["1::", 1n << 112n],
    ["2001:db8::1", 0x20010db8000000000000000000000001n],
    ["2001:DB8:0:0:0:0:0:1", 0x20010db8000000000000000000000001n],
    ["ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", (1n << 128n) - 1n],
    ["::ffff:192.0.2.1", 0xffffc0000201n],
    ["1:2:3:4:5:6:1.2.3.4", 0x00010002000300040005000601020304n],
    ["1:2:3:4:5:6:7::", 0x00010002000300040005000600070000n], // :: が 1 グループを表す
    ["1:0002:3:4:5:6:7:8", 0x00010002000300040005000600070008n],
  ])("受理する %s", (text, value) => {
    expect(parseIpv6(text)).toBe(value);
  });

  test.each([
    "",
    ":",
    ":::",
    "1::2::3",
    ":1::",
    "1::2:",
    "1:2:3:4:5:6:7",
    "1:2:3:4:5:6:7:8:9",
    "1:2:3:4:5:6:7:8::", // 8 グループと :: は両立しない
    "12345::",
    "g::",
    "fe80::1%eth0", // ゾーン ID は不可
    "1.2.3.4::",
    "::1.2.3.4:5",
    "::256.0.0.1",
    "1:2:3:4:5:6:7:1.2.3.4",
  ])("拒否する %s", (text) => {
    expect(parseIpv6(text)).toBeUndefined();
  });

  test("parseIp はファミリーを返す", () => {
    expect(parseIp("10.0.0.1")?.family).toBe(4);
    expect(parseIp("::1")?.family).toBe(6);
    expect(parseIp("host")).toBeUndefined();
  });
});

describe("CIDR", () => {
  test("解析とホスト部", () => {
    expect(parseCidr("10.0.0.0/8")).toEqual({ family: 4, value: 0x0a000000n, prefix: 8, hostBitsZero: true });
    expect(parseCidr("10.0.0.1/8")?.hostBitsZero).toBe(false);
    expect(parseCidr("0.0.0.0/0")?.hostBitsZero).toBe(true);
    expect(parseCidr("10.0.0.1/32")?.hostBitsZero).toBe(true);
    expect(parseCidr("2001:db8::/32")?.prefix).toBe(32);
    expect(parseCidr("::1/128")?.hostBitsZero).toBe(true);
  });

  test.each(["10.0.0.0", "10.0.0.0/33", "::/129", "10.0.0.0/08", "10.0.0.0/", "10.0.0.0/8/8", "/8", "10.0.0.0/-1", "host/8"])("拒否する %s", (text) => {
    expect(parseCidr(text)).toBeUndefined();
  });

  test("cidrContains", () => {
    expect(cidrContains("192.168.0.0/24", "192.168.0.255")).toBe(true);
    expect(cidrContains("192.168.0.0/24", "192.168.1.0")).toBe(false);
    expect(cidrContains("0.0.0.0/0", "8.8.8.8")).toBe(true);
    expect(cidrContains("10.0.0.5/32", "10.0.0.5")).toBe(true);
    expect(cidrContains("10.0.0.5/32", "10.0.0.6")).toBe(false);
    expect(cidrContains("2001:db8::/32", "2001:db9::1")).toBe(false);
    expect(cidrContains("::/0", "::1")).toBe(true);
    expect(cidrContains("::/0", "1.2.3.4")).toBe(false);
    expect(cidrContains("bad", "1.2.3.4")).toBeUndefined();
    expect(cidrContains("10.0.0.0/8", "bad")).toBeUndefined();
  });
});

describe("formatIpv4", () => {
  test.each([
    [0n, "0.0.0.0"],
    [0xffffffffn, "255.255.255.255"],
    [0x0a010001n, "10.1.0.1"],
  ])("%s → %s", (value, text) => {
    expect(formatIpv4(value)).toBe(text);
  });
});

describe("formatIpv6（RFC 5952）", () => {
  test.each([
    ["::", "::"],
    ["::1", "::1"],
    ["1::", "1::"],
    ["2001:DB8:0:0:0:0:0:1", "2001:db8::1"],
    ["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1"], // 0 が 1 グループだけなら圧縮しない
    ["2001:0:0:1:0:0:0:1", "2001:0:0:1::1"], // 最長の並び
    ["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"], // 同じ長さなら先頭側
    ["0:1:0:1:0:1:0:1", "0:1:0:1:0:1:0:1"],
    ["1:0:0:2:0:0:0:0", "1:0:0:2::"],
    ["ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"],
    ["::ffff:192.0.2.1", "::ffff:192.0.2.1"], // IPv4 射影は混在表記
    ["::ffff:0:0", "::ffff:0.0.0.0"],
    ["::192.0.2.1", "::c000:201"], // IPv4 互換（廃止）は 16 進
    ["::1:ffff:c000:201", "::1:ffff:c000:201"],
  ])("%s → %s", (text, expected) => {
    const value = parseIpv6(text);
    if (value === undefined) throw new Error(text);
    expect(formatIpv6(value)).toBe(expected);
    expect(parseIpv6(expected)).toBe(value);
  });
});
