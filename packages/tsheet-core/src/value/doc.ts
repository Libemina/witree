// doc の値のパスの検査（D18、本体仕様 §6.5・§12.2）。data.jsonl のレコードと `workbook.json` の `params` を対象にする。
//
// - 対象は doc 型フィールドの文字列の保存値。null（明示的な空）は検査しない。文字列でない値は D10 の領分。
// - 値は `docsDir` の下（`docsDir + "/"` で始まる）でなければならず、`..` を含んではならない。
//   エンジンが作る既定の場所（`docsDir/<recordId>/<fieldId>.md`）と違っても、docsDir の下なら受理する。
// - 形の正しいパスでも、その本文のパートが無ければ D18（missing）。
// - `docsDir` の末尾の `/` は 1 つ取り除いて比べる。`docsDir` 自体が不正（空・`..`・絶対パスなど）なら、
//   上の規則によりすべての値が D18 になる。
// - 継承された値は祖先の保存値そのものなので、保存値だけを見れば足りる。どの値からも参照されない本文のパートは診断しない。
import type { Diagnostic, FieldId, PartMap, PartPath } from "../api.ts";
import { containsDotDot, isWellFormedRelativePath } from "../part-path.ts";
import type { SchemaModel, TypeDef } from "../schema/model.ts";
import type { ValueRecord, ValueSource } from "./validate.ts";

export const DOC_DIAGNOSTIC_CODE = "D18";

/** D18 の `detail.reason`。 */
export type DocPathViolation = "dotDot" | "invalidPath" | "outsideDocsDir" | "missing";

const MESSAGES: Record<DocPathViolation, string> = {
  dotDot: "doc のパスに `..` が含まれています",
  invalidPath: "doc のパスの形が正しくありません（空、絶対パス、`\\`、空のセグメントなど）",
  outsideDocsDir: "doc のパスが docsDir の外を指しています",
  missing: "doc の本文が存在しません",
};

/** doc の値のパスを検査する。違反が無ければ undefined。 */
export function checkDocPath(path: string, docsDir: string, parts: PartMap): DocPathViolation | undefined {
  if (containsDotDot(path)) return "dotDot";
  if (!isWellFormedRelativePath(path)) return "invalidPath";
  const dir = docsDir.endsWith("/") ? docsDir.slice(0, -1) : docsDir;
  if (!path.startsWith(`${dir}/`)) return "outsideDocsDir";
  if (!Object.hasOwn(parts, path)) return "missing";
  return undefined;
}

function checkContainer(type: TypeDef, source: ValueSource, part: PartPath, docsDir: string, parts: PartMap): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const key of Object.keys(source.values)) {
    const field = type.fieldIndex.get(key);
    if (field?.type !== "doc") continue;
    const raw = source.values[key];
    if (typeof raw !== "string") continue;
    const violation = checkDocPath(raw, docsDir, parts);
    if (violation === undefined) continue;
    const at: NonNullable<Diagnostic["at"]> = {};
    if (source.node !== undefined) at.node = source.node;
    at.field = key;
    at.part = part;
    if (source.line !== undefined) at.line = source.line;
    diagnostics.push({
      code: DOC_DIAGNOSTIC_CODE,
      severity: "error",
      message: `${key}：${MESSAGES[violation]}（${raw}）`,
      at,
      detail: { reason: violation, path: raw, docsDir },
    });
  }
  return diagnostics;
}

/**
 * doc の値のパスを検査して D18 を返す。順序は params → レコード（入力の順）、各コンテナの中はキーの順。
 * @param paramsPart params を持つパート（`workbook.json`）
 */
export function validateDocPaths(
  schema: SchemaModel,
  input: {
    readonly params: Readonly<Record<FieldId, unknown>>;
    readonly paramsPart: PartPath;
    readonly records: readonly ValueRecord[];
    readonly dataPart: PartPath;
    readonly docsDir: string;
    readonly parts: PartMap;
  },
): Diagnostic[] {
  const diagnostics = checkContainer(schema.root, { values: input.params }, input.paramsPart, input.docsDir, input.parts);
  for (const record of input.records) {
    const type = schema.typeIndex.get(record.type);
    if (type === undefined) continue;
    diagnostics.push(...checkContainer(type, { values: record.values, node: record.id, line: record.line }, input.dataPart, input.docsDir, input.parts));
  }
  return diagnostics;
}
