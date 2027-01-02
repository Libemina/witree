// ワークブックの読み込み（本体仕様 §2.3・§12 の手順 1・2、エンジン API 仕様 §4）。
//
// 手順：
//  1. 単一ファイルの構造不正（D21）を `opts.unpackDiagnostics` から引き継ぐ。
//  2. すべてのパートのコンフリクトマーカーを検出する（D22）。
//  3. workbook.json の欠落・構造違反（D24）。D24 があれば開けない（ok: false）。
//  4. マニフェストの `schema` が指すパートを読み、意味検証する（S 系。欠落は S14）。
//  5. `dataSchemaVersion` とスキーマの `schemaVersion` の不一致（D19）。スキーマを読めた場合だけ検査する。
//  6. マニフェストの `data` が指すパートを読む（D01・D02。欠落は 0 件のデータ）。
//  7. 木構造の検証（D03〜D09）。
//  7a. 保存値の検査（D10。params → レコードの順）と、レコードのスキーマにないフィールド（D15）。スキーマを読めた場合だけ。
//  7b. doc の値のパスの検査（D18。params → レコードの順）。スキーマを読めた場合だけ。
//  7c. 未正規化の行（D20。スキーマを読めた場合だけ）と、recordActors: false のときの識別子（D23）。
//  8. 読み取り専用の判定。理由は truncated → conflictMarkers → schemaError → versionMismatch の順で最初のもの。
//
// 実効値の計算・保存値以外の値の検証（D11〜D14・D16・D17）・View の検証（V 系）はここでは行わない（engine/state.ts がこの結果に重ねる）。
import type { Diagnostic, FieldId, LoadResult, PartMap, PartPath, Result } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import { hasSchemaError, loadSchema, type SchemaModel } from "../schema/index.ts";
import { stripBom, validateWorkbookJson, type StructureErrorReason } from "../structure.ts";
import { actorDiagnostics, normalizationDiagnostics, shouldStripActors } from "../serialize/data.ts";
import { validateDocPaths } from "../value/doc.ts";
import { validateStoredValues, validateUnknownFields } from "../value/validate.ts";
import { conflictMarkerDiagnostics, conflictMarkerLines } from "./conflict.ts";
import { readData, type DataRecord, type InvalidLine } from "./data.ts";
import { validateTree } from "./tree.ts";

export type { DataRecord, InvalidLine } from "./data.ts";

export const MANIFEST_PART: PartPath = "workbook.json";

/** マニフェスト（本体仕様 §2.3）。メタスキーマに適合したものだけを表す。 */
export interface Manifest {
  specVersion: "0.1";
  schema: PartPath;
  data: PartPath;
  views: readonly PartPath[];
  marks: readonly PartPath[];
  docsDir: string;
  dataSchemaVersion: number;
  /** 省略時は空のオブジェクト。既定値は補わない。 */
  settings: Readonly<Record<string, unknown>>;
  /** ルートノードのフィールドの保存値（キー無し＝未設定）。省略時は空のオブジェクト。D10 は loadWorkbook が報告する（D11 はここでは行わない）。 */
  params: Readonly<Record<FieldId, unknown>>;
  /** 元の JSON。 */
  raw: Readonly<Record<string, unknown>>;
}

/** 読み込んだワークブック。`LoadResult` に、後続の処理（実効値・serialize など）が使う内容を足したもの。 */
export interface LoadedWorkbook extends LoadResult {
  /** 読み込んだパート（入力そのまま）。serialize が正規化の対象外のパートを書き出すのに使う。 */
  parts: Readonly<PartMap>;
  manifest: Manifest;
  /** スキーマのパートが欠落している、または構造検証（S14）を通らなかった場合は無い。 */
  schema?: SchemaModel;
  /** D01 の行を除くすべてのレコード（行順）。id が重複するもの（D02）も含む。 */
  records: readonly DataRecord[];
  /** id ごとに最初に現れたレコード（行順）。構造検証と評価はこれを対象にする。 */
  nodes: readonly DataRecord[];
  /** レコードとして読めなかった data.jsonl の行（D01・D22）。 */
  invalidLines: readonly InvalidLine[];
}

export interface LoadWorkbookOptions {
  /** 単一ファイルから開くときの `unpack` の診断（D21）。 */
  unpackDiagnostics?: readonly Diagnostic[];
}

function toManifest(raw: Record<string, unknown>): Manifest {
  const obj = (v: unknown): Record<string, unknown> => (v ?? {}) as Record<string, unknown>;
  return {
    specVersion: "0.1",
    schema: raw["schema"] as string,
    data: raw["data"] as string,
    views: raw["views"] as string[],
    marks: (raw["marks"] ?? []) as string[],
    docsDir: raw["docsDir"] as string,
    dataSchemaVersion: raw["dataSchemaVersion"] as number,
    settings: obj(raw["settings"]),
    params: obj(raw["params"]),
    raw,
  };
}

function missing(code: "D24" | "S14", part: PartPath, label: string): Diagnostic {
  return {
    code,
    severity: "error",
    message: `${label}（${part}）がありません`,
    at: { part },
    detail: { reason: "missing" satisfies StructureErrorReason },
  };
}

/** D22 を検出する順序：マニフェスト → スキーマ → データ → その他（コードポイント順）。 */
function markerScanOrder(parts: PartMap, schemaPart: PartPath | undefined, dataPart: PartPath | undefined): PartPath[] {
  const first = [MANIFEST_PART, schemaPart, dataPart].filter((p): p is PartPath => p !== undefined);
  const seen = new Set<PartPath>();
  const out: PartPath[] = [];
  for (const p of first) {
    if (!seen.has(p) && Object.hasOwn(parts, p)) {
      seen.add(p);
      out.push(p);
    }
  }
  const rest = Object.keys(parts)
    .filter((p) => !seen.has(p))
    .sort(compareCodePoints);
  return [...out, ...rest];
}

/**
 * パートの集合からワークブックを読み込む。`workbook.json` に D24（欠落を含む）があれば `ok: false` を返し、
 * `errors` に D21・`workbook.json` の D22・D24 をこの順に入れる。それ以外は `ok: true` で、診断はすべて
 * `value.diagnostics` に入れる（エンジン API 仕様 §4）。
 */
export function loadWorkbook(parts: PartMap, opts: LoadWorkbookOptions = {}): Result<LoadedWorkbook> {
  const truncated = [...(opts.unpackDiagnostics ?? [])];
  const hasTruncation = truncated.some((d) => d.code === "D21");

  // マニフェスト
  if (!Object.hasOwn(parts, MANIFEST_PART)) {
    return { ok: false, errors: [...truncated, missing("D24", MANIFEST_PART, "マニフェスト")] };
  }
  const manifestText = parts[MANIFEST_PART] ?? "";
  const manifestMarkers = conflictMarkerDiagnostics(manifestText, MANIFEST_PART);
  const manifestErrors = validateWorkbookJson(manifestText, MANIFEST_PART);
  if (manifestErrors.length > 0) {
    return { ok: false, errors: [...truncated, ...manifestMarkers, ...manifestErrors] };
  }
  const manifest = toManifest(JSON.parse(stripBom(manifestText)) as Record<string, unknown>);

  // コンフリクトマーカー（マニフェストのものは上で済み。適合したマニフェストにマーカーの行はありえないが、順序のため含める）
  const markers: Diagnostic[] = [];
  const dataMarkerLines = Object.hasOwn(parts, manifest.data) ? conflictMarkerLines(parts[manifest.data] ?? "") : [];
  for (const path of markerScanOrder(parts, manifest.schema, manifest.data)) {
    markers.push(...conflictMarkerDiagnostics(parts[path] ?? "", path));
  }

  // スキーマ
  const schemaDiagnostics: Diagnostic[] = [];
  let schema: SchemaModel | undefined;
  if (Object.hasOwn(parts, manifest.schema)) {
    const loaded = loadSchema(parts[manifest.schema] ?? "", { part: manifest.schema, paramKeys: Object.keys(manifest.params) });
    schema = loaded.model;
    schemaDiagnostics.push(...loaded.diagnostics);
  } else {
    schemaDiagnostics.push(missing("S14", manifest.schema, "スキーマ"));
  }
  const schemaError = schema === undefined || hasSchemaError(schemaDiagnostics);

  // バージョン
  const versionDiagnostics: Diagnostic[] = [];
  if (schema !== undefined && schema.schemaVersion !== manifest.dataSchemaVersion) {
    versionDiagnostics.push({
      code: "D19",
      severity: "error",
      message: `データのスキーマバージョン（dataSchemaVersion: ${manifest.dataSchemaVersion}）がスキーマの schemaVersion（${schema.schemaVersion}）と一致しません`,
      at: { part: MANIFEST_PART },
      detail: { reason: "versionMismatch", dataSchemaVersion: manifest.dataSchemaVersion, schemaVersion: schema.schemaVersion },
    });
  }

  // データ
  const data = Object.hasOwn(parts, manifest.data)
    ? readData(parts[manifest.data] ?? "", manifest.data, dataMarkerLines)
    : { records: [], nodes: [], invalidLines: [], diagnostics: [] };
  const treeDiagnostics = validateTree(data.nodes, schema, manifest.data);

  // 保存値（params とレコード）の検査（D10）。スキーマを読めた場合だけ行う。値は書き換えない。
  const valueDiagnostics =
    schema === undefined ? [] : validateStoredValues(schema, { params: manifest.params, paramsPart: MANIFEST_PART, records: data.nodes, dataPart: manifest.data });

  // スキーマにないフィールド（D15）。値は残す。
  const unknownFieldDiagnostics = schema === undefined ? [] : validateUnknownFields(schema, { records: data.nodes, dataPart: manifest.data });

  // doc の値のパス（D18）。スキーマを読めた場合だけ行う。
  const docDiagnostics =
    schema === undefined
      ? []
      : validateDocPaths(schema, { params: manifest.params, paramsPart: MANIFEST_PART, records: data.nodes, dataPart: manifest.data, docsDir: manifest.docsDir, parts });

  // 未正規化（D20）と識別子（D23）。
  const normalizeDiagnostics =
    schema !== undefined && Object.hasOwn(parts, manifest.data)
      ? normalizationDiagnostics(parts[manifest.data] ?? "", manifest.data, { records: data.records, invalidLines: data.invalidLines, schema, stripActors: false })
      : [];
  const actorsDiagnostics = shouldStripActors(manifest.settings) ? actorDiagnostics(data.records, manifest.data) : [];

  const readOnlyReason: LoadResult["readOnlyReason"] = hasTruncation
    ? "truncated"
    : markers.length > 0
      ? "conflictMarkers"
      : schemaError
        ? "schemaError"
        : versionDiagnostics.length > 0
          ? "versionMismatch"
          : undefined;

  const value: LoadedWorkbook = {
    diagnostics: [...truncated, ...markers, ...schemaDiagnostics, ...versionDiagnostics, ...data.diagnostics, ...treeDiagnostics, ...valueDiagnostics, ...unknownFieldDiagnostics, ...docDiagnostics, ...normalizeDiagnostics, ...actorsDiagnostics],
    readOnly: readOnlyReason !== undefined,
    parts,
    manifest,
    records: data.records,
    nodes: data.nodes,
    invalidLines: data.invalidLines,
  };
  if (readOnlyReason !== undefined) value.readOnlyReason = readOnlyReason;
  if (schema !== undefined) value.schema = schema;
  return { ok: true, value, diagnostics: value.diagnostics };
}
