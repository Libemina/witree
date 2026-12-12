// UPPER / LOWER の単純ケース変換（本体仕様 §10.2「大文字小文字」）。
//
// `String.prototype.toUpperCase` は完全ケース変換（ß → SS）で、Unicode の版が実行環境によって違うので使わない。
// 対応表（src/generated/case-map.ts）は UnicodeData.txt から生成したもので、版を固定している。
// 1 コードポイントを 1 コードポイントに写すだけなので、文脈（ギリシャ文字の語末のシグマなど）やロケールに依存しない。
import { SIMPLE_LOWER, SIMPLE_UPPER } from "../generated/case-map.ts";

/** 範囲表 [start, end, stride, delta]… から cp の写り先を引く。無ければ cp。 */
function lookup(table: readonly number[], cp: number): number {
  let lo = 0;
  let hi = table.length / 4 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = table[mid * 4] ?? 0;
    if (cp < start) {
      hi = mid - 1;
      continue;
    }
    const end = table[mid * 4 + 1] ?? 0;
    if (cp > end) {
      lo = mid + 1;
      continue;
    }
    const stride = table[mid * 4 + 2] ?? 1;
    return (cp - start) % stride === 0 ? cp + (table[mid * 4 + 3] ?? 0) : cp;
  }
  return cp;
}

function mapString(table: readonly number[], s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    // 孤立サロゲートは写り先が無いのでそのまま残る（fromCodePoint は孤立サロゲートも作れる）。
    out += String.fromCodePoint(lookup(table, cp));
  }
  return out;
}

/** `UPPER(s)`：Unicode の単純大文字変換。 */
export function simpleUpper(s: string): string {
  return mapString(SIMPLE_UPPER, s);
}

/** `LOWER(s)`：Unicode の単純小文字変換。 */
export function simpleLower(s: string): string {
  return mapString(SIMPLE_LOWER, s);
}
