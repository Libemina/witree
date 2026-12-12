// Unicode の単純ケース変換の対応表 src/generated/case-map.ts を UnicodeData.txt から生成する（本体仕様 §10.2「大文字小文字」）。
//   node --experimental-strip-types scripts/generate-case-map.ts <UnicodeData.txt のパス>
// UnicodeData.txt はリポジトリに含めない。https://www.unicode.org/Public/<版>/ucd/UnicodeData.txt から取得する。
// 版を上げるときは UNICODE_VERSION を変え、仕様書（§10.3「関数・演算子の詳細」）の版も同時に変える。
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_VERSION = "17.0.0";

const source = process.argv[2];
if (source === undefined) {
  console.error("使い方: node --experimental-strip-types scripts/generate-case-map.ts <UnicodeData.txt>");
  process.exit(2);
}

const bytes = readFileSync(source);
const text = bytes.toString("utf8");
const sha256 = createHash("sha256").update(bytes).digest("hex");

/** 対応 [code, mapped]（code の昇順）。 */
const upper: [number, number][] = [];
const lower: [number, number][] = [];
for (const line of text.split("\n")) {
  if (line === "") continue;
  const f = line.split(";");
  const code = parseInt(f[0] ?? "", 16);
  const up = f[12] ?? "";
  const low = f[13] ?? "";
  if (up !== "") upper.push([code, parseInt(up, 16)]);
  if (low !== "") lower.push([code, parseInt(low, 16)]);
}

/**
 * 連続する対応を [start, end, stride, delta] の範囲にまとめる。範囲内の code は start から stride 刻みで、
 * mapped = code + delta。stride は 1 か 2（大文字と小文字が交互に並ぶ区間）。
 */
function compress(pairs: readonly [number, number][]): number[] {
  const out: number[] = [];
  let i = 0;
  for (;;) {
    const first = pairs[i];
    if (first === undefined) break;
    const [start, mapped] = first;
    const delta = mapped - start;
    let end = start;
    let stride = 1;
    let j = i + 1;
    const next = pairs[j];
    if (next !== undefined && next[1] - next[0] === delta && (next[0] - start === 1 || next[0] - start === 2)) {
      stride = next[0] - start;
      for (;;) {
        const p = pairs[j];
        if (p === undefined || p[0] - end !== stride || p[1] - p[0] !== delta) break;
        end = p[0];
        j++;
      }
    } else {
      j = i + 1;
    }
    out.push(start, end, stride, delta);
    i = j;
  }
  return out;
}

function format(name: string, ranges: readonly number[]): string {
  const rows: string[] = [];
  for (let k = 0; k < ranges.length; k += 4) rows.push(`  ${ranges.slice(k, k + 4).join(", ")},`);
  return `export const ${name}: readonly number[] = [\n${rows.join("\n")}\n];\n`;
}

const output = [
  "// このファイルは scripts/generate-case-map.ts が生成した。手で編集しない。",
  `// 元データ: Unicode ${UNICODE_VERSION} UnicodeData.txt（SHA-256 ${sha256}）`,
  "// 各範囲は [start, end, stride, delta]。start〜end の stride 刻みのコードポイントが code + delta に写る。start の昇順。",
  "",
  `export const UNICODE_VERSION = "${UNICODE_VERSION}";`,
  "",
  "/** 単純大文字変換（UnicodeData.txt の第 12 欄）。 */",
  format("SIMPLE_UPPER", compress(upper)),
  "/** 単純小文字変換（UnicodeData.txt の第 13 欄）。 */",
  format("SIMPLE_LOWER", compress(lower)),
].join("\n");

const target = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "generated", "case-map.ts");
writeFileSync(target, output);
console.log(`書き込みました: ${target}（大文字 ${upper.length} 件、小文字 ${lower.length} 件）`);
