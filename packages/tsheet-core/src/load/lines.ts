// パートのテキストを行に分ける（本体仕様 §2.2 規則 1・§11.1 規則 1）。
import { stripBom } from "../structure.ts";

/**
 * 先頭の BOM を除き、CRLF を LF とみなして行に分ける。改行で終わる内容の末尾にできる空の断片は行と数えない
 * （structure.ts の `validateDataJsonl` と同じ数え方。行番号はこの配列の添字 + 1）。
 */
export function splitLines(text: string): string[] {
  const lines = stripBom(text).replaceAll("\r\n", "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}
