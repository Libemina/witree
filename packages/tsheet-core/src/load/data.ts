// data.jsonl の読み込み（本体仕様 §11）：行ごとの構造検証（D01）と id の重複（D02）。
//
// - コンフリクトマーカーの行（D22）は D01 にせず、読めなかった行として残す。
// - 読み込み時にシステム項目（created / updated / createdBy / updatedBy）を補わない。あるものだけを持つ。
// - 読めなかった行も失わないよう、テキストのまま `invalidLines` に残す（保存時の扱いは serialize の役割）。
import type { Diagnostic, NodeId, Order, PartPath, TypeName, Values } from "../api.ts";
import { validateRecordLine } from "../structure.ts";
import { splitLines } from "./lines.ts";

/** data.jsonl の 1 レコード。値は読んだまま（正規化しない）。 */
export interface DataRecord {
  readonly id: NodeId;
  readonly type: TypeName;
  readonly parent: NodeId | null;
  readonly order: Order;
  readonly created?: string;
  readonly updated?: string;
  readonly createdBy?: string;
  readonly updatedBy?: string;
  readonly values: Readonly<Values>;
  /** data.jsonl での行番号（1 始まり）。 */
  readonly line: number;
}

/** レコードとして読めなかった行（D01 または D22）。 */
export interface InvalidLine {
  readonly line: number;
  readonly text: string;
  /** コンフリクトマーカーの行（D22）。false は D01 の行。 */
  readonly conflictMarker: boolean;
}

export interface ReadDataResult {
  /** D01 を除いたすべてのレコード（行順）。id が重複するもの（D02）も含む。 */
  records: DataRecord[];
  /** id ごとに最初に現れたレコード（行順）。構造検証はこれを対象にする。 */
  nodes: DataRecord[];
  invalidLines: InvalidLine[];
  diagnostics: Diagnostic[];
}

const SYSTEM_KEYS = ["created", "updated", "createdBy", "updatedBy"] as const;

function toRecord(obj: Readonly<Record<string, unknown>>, line: number): DataRecord {
  // メタスキーマ（meta/record.v0.1.json）に適合したオブジェクトだけを受け取るので、型は確定している。
  const record: { -readonly [K in keyof DataRecord]: DataRecord[K] } = {
    id: obj["id"] as NodeId,
    type: obj["type"] as TypeName,
    parent: obj["parent"] as NodeId | null,
    order: obj["order"] as Order,
    values: obj["values"] as Values,
    line,
  };
  for (const key of SYSTEM_KEYS) if (Object.hasOwn(obj, key)) record[key] = obj[key] as string;
  return record;
}

/**
 * data.jsonl を読む。
 * @param markerLines コンフリクトマーカーの行番号（D22 は呼び出し側が報告する）
 */
export function readData(text: string, part: PartPath, markerLines: readonly number[] = []): ReadDataResult {
  const markers = new Set(markerLines);
  const records: DataRecord[] = [];
  const nodes: DataRecord[] = [];
  const invalidLines: InvalidLine[] = [];
  const diagnostics: Diagnostic[] = [];
  const firstLine = new Map<NodeId, number>();

  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    const lineText = lines[i] ?? "";
    if (markers.has(line)) {
      invalidLines.push({ line, text: lineText, conflictMarker: true });
      continue;
    }
    const structural = validateRecordLine(lineText, line, part);
    if (structural.length > 0) {
      diagnostics.push(...structural);
      invalidLines.push({ line, text: lineText, conflictMarker: false });
      continue;
    }
    const record = toRecord(JSON.parse(lineText) as Record<string, unknown>, line);
    records.push(record);
    const first = firstLine.get(record.id);
    if (first === undefined) {
      firstLine.set(record.id, line);
      nodes.push(record);
    } else {
      diagnostics.push({
        code: "D02",
        severity: "error",
        message: `id ${record.id} が重複しています（最初の出現は ${first} 行目）`,
        at: { node: record.id, part, line },
        detail: { reason: "duplicateId", firstLine: first },
      });
    }
  }
  return { records, nodes, invalidLines, diagnostics };
}
