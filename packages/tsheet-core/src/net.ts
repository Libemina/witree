// IPv4・IPv6・CIDR の解析（本体仕様 §6.3 の format と §10.3 のネットワーク関数）。
//
// 受理する範囲は §6.3 の format と同じにする（format の検証 value/format.ts もこのモジュールを使う）。
//  - IPv4：ドット 10 進表記。各部は 1〜3 桁の 0〜255 で、先頭のゼロを許す（10 進として読む。8 進ではない）。
//  - IPv6：RFC 4291 のテキスト表記。16 進 1〜4 桁の 8 グループ、`::` による 1 グループ以上の省略（1 回まで）、
//    末尾 2 グループの代わりに IPv4 のドット 10 進表記を書く形。大文字小文字を問わない。ゾーン ID（`%eth0`）は不可。
//  - CIDR：アドレス `/` プレフィックス長（IPv4 は 0〜32、IPv6 は 0〜128。10 進で先頭のゼロは不可）。
//    ホスト部が 0 でないものも解析はする（`hostBitsZero` で区別する。§6.3 の format では D10）。
// 数字・16 進は ASCII だけを受け付ける。

export type IpFamily = 4 | 6;

/** 解析したアドレス。`value` は IPv4 なら 32 ビット、IPv6 なら 128 ビットの符号なし整数。 */
export interface IpAddress {
  readonly family: IpFamily;
  readonly value: bigint;
}

export interface Cidr {
  readonly family: IpFamily;
  readonly value: bigint;
  readonly prefix: number;
  /** プレフィックスより下のビットがすべて 0 か。 */
  readonly hostBitsZero: boolean;
}

const IPV4 = /^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/;
const HEX_GROUP = /^[0-9A-Fa-f]{1,4}$/;
const PREFIX = /^(?:0|[1-9][0-9]{0,2})$/;

/** IPv4 を 32 ビットの整数にする。形式に合わなければ undefined。 */
export function parseIpv4(text: string): bigint | undefined {
  const m = IPV4.exec(text);
  if (m === null) return undefined;
  let value = 0n;
  for (let i = 1; i <= 4; i++) {
    const octet = Number(m[i]);
    if (octet > 255) return undefined;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

/** グループの並び（IPv4 の末尾を含みうる）を 16 ビットの値の配列にする。不正なら undefined。 */
function groupsOf(parts: readonly string[], allowIpv4Tail: boolean): number[] | undefined {
  const out: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    if (allowIpv4Tail && i === parts.length - 1 && part.includes(".")) {
      const v4 = parseIpv4(part);
      if (v4 === undefined) return undefined;
      out.push(Number(v4 >> 16n), Number(v4 & 0xffffn));
      continue;
    }
    if (!HEX_GROUP.test(part)) return undefined;
    out.push(parseInt(part, 16));
  }
  return out;
}

/** IPv6 を 128 ビットの整数にする。形式に合わなければ undefined。 */
export function parseIpv6(text: string): bigint | undefined {
  const gap = text.indexOf("::");
  let groups: number[];
  if (gap === -1) {
    const all = groupsOf(text.split(":"), true);
    if (all?.length !== 8) return undefined;
    groups = all;
  } else {
    if (text.includes("::", gap + 1)) return undefined; // `::` は 1 回まで（`:::` もここで拒否）
    const left = text.slice(0, gap);
    const right = text.slice(gap + 2);
    const head = left === "" ? [] : groupsOf(left.split(":"), false);
    const tail = right === "" ? [] : groupsOf(right.split(":"), true);
    if (head === undefined || tail === undefined) return undefined;
    // `::` は 1 グループ以上の 0 を表す（RFC 4291 §2.2）。
    if (head.length + tail.length > 7) return undefined;
    groups = [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
  }
  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt(g);
  return value;
}

/** 32 ビットの整数を IPv4 のドット 10 進表記（先頭のゼロなし）にする。 */
export function formatIpv4(value: bigint): string {
  return [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 0xffn)).join(".");
}

/**
 * 128 ビットの整数を RFC 5952 の表記にする（§6.3 の ipv6 の正規化）。
 *  - 16 進は小文字で、各グループの先頭のゼロを除く。
 *  - 2 グループ以上続く 0 のうち最も長い並びを `::` にする。同じ長さなら先頭側（§4.2.3）。1 グループだけの 0 は `::` にしない（§4.2.2）。
 *  - IPv4 射影アドレス（`::ffff:0:0/96`）だけは末尾 32 ビットをドット 10 進で書く（§5）。
 */
export function formatIpv6(value: bigint): string {
  if (value >> 32n === 0xffffn) return `::ffff:${formatIpv4(value & 0xffffffffn)}`;
  const groups: number[] = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n) groups.push(Number((value >> shift) & 0xffffn));
  let bestStart = -1;
  let bestLength = 1; // 2 グループ以上だけを圧縮する
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLength) [bestStart, bestLength] = [i, j - i];
    i = j;
  }
  const hex = (gs: readonly number[]): string => gs.map((g) => g.toString(16)).join(":");
  if (bestStart < 0) return hex(groups);
  return `${hex(groups.slice(0, bestStart))}::${hex(groups.slice(bestStart + bestLength))}`;
}

/** IPv4 か IPv6 のアドレスを読む。 */
export function parseIp(text: string): IpAddress | undefined {
  const v4 = parseIpv4(text);
  if (v4 !== undefined) return { family: 4, value: v4 };
  const v6 = parseIpv6(text);
  if (v6 !== undefined) return { family: 6, value: v6 };
  return undefined;
}

function bitsOf(family: IpFamily): number {
  return family === 4 ? 32 : 128;
}

/** CIDR を読む。形式に合わなければ undefined。ホスト部が 0 でなくても読む。 */
export function parseCidr(text: string): Cidr | undefined {
  const slash = text.indexOf("/");
  if (slash === -1 || text.includes("/", slash + 1)) return undefined;
  const prefixText = text.slice(slash + 1);
  if (!PREFIX.test(prefixText)) return undefined;
  const address = parseIp(text.slice(0, slash));
  if (address === undefined) return undefined;
  const prefix = Number(prefixText);
  const bits = bitsOf(address.family);
  if (prefix > bits) return undefined;
  const hostMask = (1n << BigInt(bits - prefix)) - 1n;
  return { family: address.family, value: address.value, prefix, hostBitsZero: (address.value & hostMask) === 0n };
}

/**
 * `CIDR_CONTAINS(cidr, ip)`（§10.3）。cidr のネットワークに ip が含まれるか。ホスト部は無視してプレフィックスだけで比べる。
 * どちらかの形式が不正なら undefined（空）、アドレスファミリーが違えば false。
 */
export function cidrContains(cidr: string, ip: string): boolean | undefined {
  const net = parseCidr(cidr);
  const address = parseIp(ip);
  if (net === undefined || address === undefined) return undefined;
  if (net.family !== address.family) return false;
  const shift = BigInt(bitsOf(net.family) - net.prefix);
  return net.value >> shift === address.value >> shift;
}
