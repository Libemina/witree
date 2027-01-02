// 1 回の `load` で作るエンジンの状態（エンジン API 仕様 §4、本体仕様 §12 の手順 3・4、View 仕様 §9 の手順 1・2）。
//
// `loadWorkbook`（パートの解析と構造検証）の結果に、実効値の評価と残りの診断を重ねる。診断は次の順に並べる。
//  1. loadWorkbook の診断（load/index.ts）
//  2. D16（兄弟間の order の重複）。ルート直下 → 親の id のコードポイント順
//  3. 実効値に対する値の検証（eval/validate.ts）
//  4. V 系（view/validate.ts）。パートの欠落（V16）を先に出す
// 2・3 は部品がパートの位置を知らないので、ここで `at.part` と `at.line` を補う。
//
// 実効値は、読み込みの時点ですべてのセルを決まった順（ノードの id のコードポイント順 × 宣言順、続いてルートの宣言順）で計算する。
// 循環（S08・D05）があると、評価器の結果は最初に評価したセルによって変わる。問い合わせの順番で結果が変わらないようにするため、
// 遅延評価のままにはしない。
//
// スキーマを読めない場合（S14）は、評価器を作らず、3 と View の意味検証を行わない。S 系のほかの error があっても、評価と検証は行う。
import type { Diagnostic, Host, NodeId, PartMap, PartPath, Result, TypeName, Values, ViewName } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import { readClock, readFiscalSettings, type ClockSnapshot, type FiscalSettings } from "../date.ts";
import { createEvaluator, type Evaluator } from "../eval/evaluator.ts";
import { createInstance, type Instance } from "../eval/instance.ts";
import { createNodeTree, type NodeTree } from "../eval/node-info.ts";
import { createTitler } from "../eval/title.ts";
import { validateEffectiveValues } from "../eval/validate.ts";
import { loadWorkbook, MANIFEST_PART, type DataRecord, type LoadedWorkbook, type LoadWorkbookOptions } from "../load/index.ts";
import { sortSiblings } from "../order.ts";
import type { SchemaModel } from "../schema/model.ts";
import { STRUCTURE_DIAGNOSTIC_CODES, stripBom, validateMarksJson, validateViewJson, type StructureErrorReason } from "../structure.ts";
import { validateViews, type ViewSource } from "../view/validate.ts";

/** スキーマを読めた場合だけある、評価の結果。 */
export interface Evaluation {
  readonly model: SchemaModel;
  readonly evaluator: Evaluator;
  readonly title: (id: NodeId) => string | undefined;
}

export interface EngineState {
  readonly workbook: LoadedWorkbook;
  readonly instance: Instance;
  readonly tree: NodeTree;
  readonly clock: ClockSnapshot;
  readonly fiscal: FiscalSettings;
  readonly evaluation?: Evaluation;
  /** 構造検証を通った View 定義のテキスト。同じ name が複数あれば、マニフェストで先のもの。 */
  readonly views: ReadonlyMap<ViewName, string>;
  /** すべての診断（S・D・V・E20）。 */
  readonly diagnostics: readonly Diagnostic[];
}

/** パートを読み込んで状態を作る。開けない場合（D24）は `loadWorkbook` と同じ `ok: false`。 */
export function createState(host: Pick<Host, "clock">, parts: PartMap, opts: LoadWorkbookOptions): Result<EngineState> {
  const loaded = loadWorkbook(parts, opts);
  if (!loaded.ok) return loaded;
  const workbook = loaded.value;
  const { manifest, schema, nodes } = workbook;

  const clock = readClock(host.clock);
  const fiscal = readFiscalSettings(manifest.settings);
  const params = manifest.params as Values;
  const instance = createInstance(nodes, params);
  const tree = createNodeTree(instance);

  let evaluation: Evaluation | undefined;
  const effectiveDiagnostics: Diagnostic[] = [];
  if (schema !== undefined) {
    const evaluator = createEvaluator(schema, instance, { clock, fiscal, tree });
    evaluateAll(schema, nodes, evaluator);
    effectiveDiagnostics.push(...validateEffectiveValues({ model: schema, nodes, instance, evaluator, tree, clock, fiscal }));
    evaluation = { model: schema, evaluator, title: createTitler(schema, instance, evaluator, { fiscal }) };
  }

  const views = validateViewParts(workbook);
  const locate = createLocator(nodes, manifest.data);
  const diagnostics = [
    ...workbook.diagnostics,
    ...orderDiagnostics(nodes).map(locate),
    ...effectiveDiagnostics.map(locate),
    ...views.diagnostics,
  ];
  const state: EngineState = {
    workbook,
    instance,
    tree,
    clock,
    fiscal,
    views: views.texts,
    diagnostics,
    ...(evaluation === undefined ? {} : { evaluation }),
  };
  return { ok: true, value: state, diagnostics };
}

function evaluateAll(model: SchemaModel, nodes: readonly DataRecord[], evaluator: Evaluator): void {
  for (const node of [...nodes].sort((a, b) => compareCodePoints(a.id, b.id))) {
    for (const field of model.typeIndex.get(node.type)?.fields ?? []) evaluator.effective(node.id, field.id);
  }
  for (const field of model.root.fields) evaluator.param(field.id);
}

/** D16。 */
function orderDiagnostics(nodes: readonly DataRecord[]): Diagnostic[] {
  const byParent = new Map<NodeId | null, DataRecord[]>();
  for (const node of nodes) {
    const siblings = byParent.get(node.parent);
    if (siblings === undefined) byParent.set(node.parent, [node]);
    else siblings.push(node);
  }
  return [...byParent]
    .sort(([a], [b]) => (a === null ? -1 : b === null ? 1 : compareCodePoints(a, b)))
    .flatMap(([parent, siblings]) => sortSiblings(siblings, parent).diagnostics);
}

/** `at` に、ノードならデータのパートと行、ルートのフィールドならマニフェストのパートを補う。 */
function createLocator(nodes: readonly DataRecord[], dataPart: PartPath): (d: Diagnostic) => Diagnostic {
  const lines = new Map(nodes.map((n) => [n.id, n.line]));
  return (d) => {
    const node = d.at?.node;
    if (node === undefined) return { ...d, at: { ...d.at, part: MANIFEST_PART } };
    const line = lines.get(node);
    return { ...d, at: { ...d.at, part: dataPart, ...(line === undefined ? {} : { line }) } };
  };
}

function missingViewPart(part: PartPath, label: string): Diagnostic {
  return {
    code: STRUCTURE_DIAGNOSTIC_CODES.view,
    severity: "error",
    message: `${label}（${part}）がありません`,
    at: { part },
    detail: { reason: "missing" satisfies StructureErrorReason },
  };
}

/** マニフェストの `views`・`marks` が指すパートの検証（V 系）。 */
function validateViewParts(workbook: LoadedWorkbook): { diagnostics: Diagnostic[]; texts: Map<ViewName, string> } {
  const { manifest, parts, schema, nodes } = workbook;
  const diagnostics: Diagnostic[] = [];
  const sourcesOf = (paths: readonly PartPath[], label: string): ViewSource[] => {
    const out: ViewSource[] = [];
    for (const part of paths) {
      if (Object.hasOwn(parts, part)) out.push({ part, text: parts[part] ?? "" });
      else diagnostics.push(missingViewPart(part, label));
    }
    return out;
  };
  const views = sourcesOf(manifest.views, "View 定義");
  const marks = sourcesOf(manifest.marks, "手動書式（marks）");

  if (schema === undefined) {
    diagnostics.push(...views.flatMap((v) => validateViewJson(v.text, v.part)), ...marks.flatMap((m) => validateMarksJson(m.text, m.part)));
  } else {
    const records = new Map<NodeId, TypeName>(nodes.map((n) => [n.id, n.type]));
    diagnostics.push(...validateViews(schema, { views, marks, records }).diagnostics);
  }

  const texts = new Map<ViewName, string>();
  for (const { part, text } of views) {
    if (validateViewJson(text, part).length > 0) continue;
    const { name } = parseJson(text) as { name: ViewName };
    if (!texts.has(name)) texts.set(name, text);
  }
  return { diagnostics, texts };
}

/** 構造検証を通ったパートの JSON を読む。 */
export function parseJson(text: string): unknown {
  return JSON.parse(stripBom(text));
}
