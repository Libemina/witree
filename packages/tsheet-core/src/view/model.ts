// View 定義（views/<name>.view.json）と手動書式（views/<name>.marks.json）の内部表現（View 仕様 §3〜§8）。
// メタスキーマ（meta/view.v0.1.json・meta/marks.v0.1.json）の構造検証を通った JSON をそのまま型付けしたもので、
// 既定値の解決はしない（意味検証 V 系に必要な形だけを持つ）。

/** 表示形式（§6.3）。 */
export interface ViewFormat {
  decimals?: number;
  thousands?: boolean;
  unit?: "none" | "suffix" | "prefix";
  percent?: boolean;
  date?: string;
  datetime?: string;
  boolean?: "checkbox" | "yesNo" | "onOff";
  enum?: "label" | "value" | "both";
  ref?: "title" | "path";
  doc?: "preview" | "link";
}

/** 列定義（§6）。 */
export interface ViewColumn {
  field: string;
  expr?: string;
  label?: string;
  labelExpr?: string;
  width?: number;
  hidden?: boolean;
  pinned?: boolean;
  align?: "start" | "center" | "end";
  wrap?: boolean;
  readOnly?: boolean;
  format?: ViewFormat;
}

export interface ViewSort {
  field: string;
  dir?: "asc" | "desc";
  collation?: "codepoint" | "locale";
}

export interface ViewFilter {
  types?: string[];
  expr?: string;
  ancestors?: "dim" | "show";
}

export interface ViewRule {
  id: string;
  description?: string;
  types?: string[];
  when: string;
  target?: "row" | "cell";
  fields?: string[];
  style: Record<string, unknown>;
  stop?: boolean;
}

export interface ViewPanelType {
  columns?: ViewColumn[];
  collapsed?: boolean;
}

export interface ViewCrosstab {
  sourceType: string;
  key: string;
  keys?: "fromData" | string[] | { from: string; to: string; step: "day" | "month" | "quarter" | "year" };
  keyLabel?: string;
  value: string;
  fn: "sum" | "count" | "min" | "max" | "avg";
  columnWidth?: number;
  format?: ViewFormat;
  rowTotal?: boolean;
  columnTotal?: boolean;
  editable?: boolean;
}

/** View 定義（§3）。 */
export interface ViewDef {
  specVersion: "0.1";
  name: string;
  title?: string;
  description?: string;
  mode: "treeGrid" | "treePanel" | "crosstab";
  tree?: { types?: string[]; expandDepth?: number | "all"; showTypeBadge?: boolean; showOutline?: boolean };
  rows?: { height?: number | "auto"; grayOutUnavailable?: boolean };
  columns: ViewColumn[];
  sort?: ViewSort[];
  filter?: ViewFilter;
  rules?: ViewRule[];
  panel?: { width?: number; types?: Record<string, ViewPanelType> };
  crosstab?: ViewCrosstab;
}

export interface CellMark {
  style?: Record<string, unknown>;
  note?: string;
}

export interface RecordMark {
  height?: number;
  style?: Record<string, unknown>;
  note?: string;
  cells?: Record<string, CellMark>;
}

/** 手動書式（§8.2）。 */
export interface MarksDef {
  specVersion: "0.1";
  view: string;
  records: Record<string, RecordMark>;
}

/** View の意味検証（§9）の診断コード。V16（構造）は structure.ts が出す。 */
export const VIEW_DIAGNOSTIC_CODES = {
  /** 存在しない型・フィールド・計算列への参照 */
  unknownReference: "V01",
  /** 型を限定しない列の束縛先、または計算列の結果型が型によって異なる */
  inconsistentBinding: "V02",
  /** 同じ field の列の重複 */
  duplicateColumn: "V03",
  /** treeGrid の $title 列がない、または最初の列でない */
  titleColumn: "V04",
  /** format にフィールド型と合わないキーがある（warning） */
  formatMismatch: "V05",
  /** 式の構文エラー・未知の参照・型不整合 */
  expression: "V06",
  /** rules の id の重複 */
  duplicateRuleId: "V07",
  /** doc 型フィールドの参照 */
  docReference: "V08",
  /** pinned の列が非固定列より後ろにある（warning） */
  pinnedOrder: "V09",
  /** marks の view に対応する View がない */
  marksWithoutView: "V10",
  /** marks が存在しないレコード・フィールドを参照している（warning） */
  marksStale: "V11",
  /** views が空でないのに default の View がない */
  noDefaultView: "V12",
  /** crosstab の設定の誤り */
  crosstab: "V13",
  /** crosstab の columns に tree.types 以外の型のフィールドがある */
  crosstabColumn: "V14",
  /** labelExpr がノードを文脈とする要素を参照している */
  labelExprNode: "V15",
} as const;
