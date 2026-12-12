// Git のコンフリクトマーカーの検出（D22、本体仕様 §12.2）。
//
// 行頭が `<<<<<<<`・`|||||||`・`>>>>>>>` で、その直後が空白または行末の行をマーカーとする。
// `=======` だけの行は、同じパートにほかのマーカーがある場合に限りマーカーとする（Markdown の見出しの下線と区別する）。
import type { Diagnostic, PartPath } from "../api.ts";
import { splitLines } from "./lines.ts";

const EDGE_MARKER = /^(?:<{7}|\|{7}|>{7})(?:[ \t]|$)/;
const SEPARATOR = "=======";

/** マーカーの行番号（1 始まり、昇順）。マーカーがなければ空。 */
export function conflictMarkerLines(text: string): number[] {
  const lines = splitLines(text);
  const edges: number[] = [];
  const separators: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (EDGE_MARKER.test(line)) edges.push(i + 1);
    else if (line === SEPARATOR) separators.push(i + 1);
  }
  if (edges.length === 0) return [];
  return [...edges, ...separators].sort((a, b) => a - b);
}

/** パートのマーカーの行ごとに D22 を返す。 */
export function conflictMarkerDiagnostics(text: string, part: PartPath): Diagnostic[] {
  return conflictMarkerLines(text).map((line) => ({
    code: "D22",
    severity: "error",
    message: "Git のコンフリクトマーカーがあります（マージの衝突を解消してください）",
    at: { part, line },
    detail: { reason: "conflictMarker" },
  }));
}
