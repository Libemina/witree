// string の format の受理と正規化（本体仕様 §6.3、L-07）。
//
// 受理する範囲（仕様が「一般的な形式」とだけ書いているものは、ここで決めた範囲。PR にも記載）：
//  - hostname：RFC 1123 のホスト名。ASCII のみ。各ラベルは英数字とハイフンの 1〜63 文字で、先頭と末尾はハイフン不可。
//    全体は 253 文字以下。単一ラベル可、末尾のドットは不可。最後のラベルが数字だけのもの（`1.2.3.4`・`999.1.1.1`・`123`）は
//    IPv4 と紛れるので拒否する（RFC 1123 §2.1）。正規化は小文字化。
//  - fqdn：hostname と同じラベルの規則で 2 ラベル以上。末尾のドットは 1 個まで許し、正規化で除く（253 文字は除いた後で数える）。
//  - host：ipv4 → ipv6 → hostname の順に試し、一致した形式の規則で正規化する。
//  - ipv4 / ipv6 / cidr：net.ts の解析に従う。ipv4 は先頭のゼロを除き、ipv6 は RFC 5952 の表記にする。
//    cidr はアドレスを同じく正規化して `/プレフィックス長` を付け、ホスト部が 0 でなければ cidrHostBits。
//  - mac：EUI-48（6 バイト）。`aa:bb:cc:dd:ee:ff`・`aa-bb-cc-dd-ee-ff`・`aabb.ccdd.eeff`。大文字小文字を問わず、
//    `aa:bb:cc:dd:ee:ff`（小文字）に正規化する。
//  - email：ローカル部は RFC 5322 の dot-atom（ASCII。引用符付き文字列・コメントは不可）で 64 文字以下、ドメイン部は
//    fqdn の規則（末尾のドットは不可）。全体は 254 文字以下。正規化しない。
//  - uri：RFC 3986 の `URI`（scheme 必須。`?query`・`#fragment` 可、相対参照は不可）。ASCII のみ（IRI は不可）。
//    authority のホストは reg-name・IPv4・`[IPv6]`・`[vX.…]`、ポートは数字のみ。正規化しない。
import type { StringFormat } from "../schema/model.ts";
import { formatIpv4, formatIpv6, parseCidr, parseIpv4, parseIpv6 } from "../net.ts";

/** format の違反の種類（D10 の `detail.reason`）。 */
export type FormatViolation = "format" | "cidrHostBits";

export type FormatResult = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly violation: FormatViolation };

const FORMAT_ERROR: FormatResult = { ok: false, violation: "format" };

function ok(value: string): FormatResult {
  return { ok: true, value };
}

const MAX_HOSTNAME_LENGTH = 253;
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const DIGITS = /^[0-9]+$/;

/** ドット区切りのホスト名として正しいか（末尾のドットなし）。`minLabels` は必要なラベルの数。 */
function isHostname(text: string, minLabels: number): boolean {
  if (text.length > MAX_HOSTNAME_LENGTH) return false;
  const labels = text.split(".");
  if (labels.length < minLabels) return false;
  if (!labels.every((label) => LABEL.test(label))) return false;
  return !DIGITS.test(labels[labels.length - 1] ?? "");
}

function normalizeHostname(text: string): FormatResult {
  return isHostname(text, 1) ? ok(text.toLowerCase()) : FORMAT_ERROR;
}

function normalizeFqdn(text: string): FormatResult {
  const name = text.endsWith(".") ? text.slice(0, -1) : text;
  return isHostname(name, 2) ? ok(name.toLowerCase()) : FORMAT_ERROR;
}

function normalizeIpv4(text: string): FormatResult {
  const v = parseIpv4(text);
  return v === undefined ? FORMAT_ERROR : ok(formatIpv4(v));
}

function normalizeIpv6(text: string): FormatResult {
  const v = parseIpv6(text);
  return v === undefined ? FORMAT_ERROR : ok(formatIpv6(v));
}

function normalizeHost(text: string): FormatResult {
  const v4 = normalizeIpv4(text);
  if (v4.ok) return v4;
  const v6 = normalizeIpv6(text);
  if (v6.ok) return v6;
  return normalizeHostname(text);
}

function normalizeCidr(text: string): FormatResult {
  const cidr = parseCidr(text);
  if (cidr === undefined) return FORMAT_ERROR;
  if (!cidr.hostBitsZero) return { ok: false, violation: "cidrHostBits" };
  const address = cidr.family === 4 ? formatIpv4(cidr.value) : formatIpv6(cidr.value);
  return ok(`${address}/${String(cidr.prefix)}`);
}

const MAC_COLON = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;
const MAC_HYPHEN = /^[0-9A-Fa-f]{2}(?:-[0-9A-Fa-f]{2}){5}$/;
const MAC_DOT = /^[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}$/;

function normalizeMac(text: string): FormatResult {
  if (!MAC_COLON.test(text) && !MAC_HYPHEN.test(text) && !MAC_DOT.test(text)) return FORMAT_ERROR;
  const hex = text.replace(/[:.-]/g, "").toLowerCase();
  const bytes: string[] = [];
  for (let i = 0; i < hex.length; i += 2) bytes.push(hex.slice(i, i + 2));
  return ok(bytes.join(":"));
}

const MAX_EMAIL_LENGTH = 254;
const MAX_LOCAL_PART_LENGTH = 64;
/** RFC 5322 の dot-atom（atext をドットで区切ったもの）。 */
const DOT_ATOM = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;

function isEmail(text: string): boolean {
  if (text.length > MAX_EMAIL_LENGTH) return false;
  const at = text.lastIndexOf("@");
  if (at < 0) return false;
  const local = text.slice(0, at);
  const domain = text.slice(at + 1);
  return local.length <= MAX_LOCAL_PART_LENGTH && DOT_ATOM.test(local) && isHostname(domain, 2);
}

// RFC 3986 の文字クラス。pct-encoded は `%HH`。
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/;
/** userinfo：unreserved / pct-encoded / sub-delims / ":" */
const USERINFO = /^(?:[A-Za-z0-9._~!$&'()*+,;=:-]|%[0-9A-Fa-f]{2})*$/;
/** reg-name：unreserved / pct-encoded / sub-delims（IPv4address もこれに含まれる） */
const REG_NAME = /^(?:[A-Za-z0-9._~!$&'()*+,;=-]|%[0-9A-Fa-f]{2})*$/;
const PORT = /^[0-9]*$/;
/** IPvFuture：`v` 1*HEXDIG `.` 1*( unreserved / sub-delims / ":" ) */
const IPV_FUTURE = /^[vV][0-9A-Fa-f]+\.[A-Za-z0-9._~!$&'()*+,;=:-]+$/;
/** path：pchar と "/"（pchar = unreserved / pct-encoded / sub-delims / ":" / "@"） */
const PATH = /^(?:[A-Za-z0-9._~!$&'()*+,;=:@/-]|%[0-9A-Fa-f]{2})*$/;
/** query / fragment：pchar と "/" "?" */
const QUERY = /^(?:[A-Za-z0-9._~!$&'()*+,;=:@/?-]|%[0-9A-Fa-f]{2})*$/;

function isAuthority(authority: string): boolean {
  const at = authority.indexOf("@");
  const hostPort = at < 0 ? authority : authority.slice(at + 1);
  if (at >= 0 && !USERINFO.test(authority.slice(0, at))) return false;
  let host: string;
  let port: string;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close < 0) return false;
    const literal = hostPort.slice(1, close);
    if (parseIpv6(literal) === undefined && !IPV_FUTURE.test(literal)) return false;
    const rest = hostPort.slice(close + 1);
    if (rest !== "" && !rest.startsWith(":")) return false;
    host = "";
    port = rest.slice(1);
  } else {
    const colon = hostPort.lastIndexOf(":");
    host = colon < 0 ? hostPort : hostPort.slice(0, colon);
    port = colon < 0 ? "" : hostPort.slice(colon + 1);
  }
  return REG_NAME.test(host) && PORT.test(port);
}

function isUri(text: string): boolean {
  const colon = text.indexOf(":");
  if (colon < 0 || !SCHEME.test(text.slice(0, colon))) return false;
  let rest = text.slice(colon + 1);
  const hash = rest.indexOf("#");
  if (hash >= 0) {
    if (!QUERY.test(rest.slice(hash + 1))) return false;
    rest = rest.slice(0, hash);
  }
  const question = rest.indexOf("?");
  if (question >= 0) {
    if (!QUERY.test(rest.slice(question + 1))) return false;
    rest = rest.slice(0, question);
  }
  // hier-part = "//" authority path-abempty / path-absolute / path-rootless / path-empty
  let path = rest;
  if (rest.startsWith("//")) {
    const slash = rest.indexOf("/", 2);
    const authority = slash < 0 ? rest.slice(2) : rest.slice(2, slash);
    if (!isAuthority(authority)) return false;
    path = slash < 0 ? "" : rest.slice(slash);
  }
  return PATH.test(path);
}

/** 文字列を format に従って検査し、保存形式に正規化する。`text` は空でない文字列であること。 */
export function normalizeFormat(format: StringFormat, text: string): FormatResult {
  switch (format) {
    case "hostname":
      return normalizeHostname(text);
    case "fqdn":
      return normalizeFqdn(text);
    case "host":
      return normalizeHost(text);
    case "ipv4":
      return normalizeIpv4(text);
    case "ipv6":
      return normalizeIpv6(text);
    case "cidr":
      return normalizeCidr(text);
    case "mac":
      return normalizeMac(text);
    case "email":
      return isEmail(text) ? ok(text) : FORMAT_ERROR;
    case "uri":
      return isUri(text) ? ok(text) : FORMAT_ERROR;
  }
}
