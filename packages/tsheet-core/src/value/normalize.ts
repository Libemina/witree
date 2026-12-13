// 値の保存形式への正規化（本体仕様 §6.2・§7・§11.1 の 6〜7、エンジン API 仕様 §6.2）。基本型を扱う（L-06）。
//
// 方針：
//  - 正規化できた値は保存形式にして返す。正規化できない値（型が違う、パースできない）は入力のまま返し、
//    違反の種類を付ける（呼び出し側が D10 にする）。値を捨てたり null にしたりしない。
//  - 制約（integer・min・max）の違反は、値自体は正規化できるので正規化した値に違反を付けて返す。
//  - 型の変換はしない（number フィールドの "42" や boolean フィールドの "true" は jsonType）。文字入力の解釈は UI の役割。
//  - null はどの型でも適合（§7 の「明示的な空」。空かどうかの検査は D11 の領分）。
//
// 型ごとの規則：
//  - string：`""` → null。孤立サロゲートを含む値は D10（値は書き換えない）。format（§6.3）に従って正規化し（value/format.ts）、
//    受理できなければ入力のまま D10。minLength・maxLength・pattern は **正規化した後の値** で検査する（保存値を読み直しても
//    同じ結果になる）。長さはコードポイント数、pattern は全体一致（§10.2）で、正規表現の制約に違反する pattern（S15）は検査しない。
//  - number：`-0` → 0。NaN・±Infinity は JSON で表せないので文字列（"NaN" など）で保持して D10。
//  - decimal：`scale` 桁に揃える。超過桁が 0 だけなら削り、0 以外の超過桁は丸めずに D10。
//  - date / datetime：形式と実在を検査するだけで書き換えない（datetime の `-00:00` もそのまま）。
//  - enum：multiple は定義順に並べる。未定義の値・重複・単一と配列の取り違えは D10（並べ替えない）。
//    `enumRef` が未解決（S09 で報告済み）なら値の所属は調べず、並べ替えもしない。
//  - ref：UUIDv4（小文字）の形式。multiple は id 昇順に並べる。重複・形式違反は D10。参照先の存在（D14）は見ない。
//  - doc：文字列であることだけを見る。パスの検査（D18）は value/doc.ts。
//  - multiple の空配列 `[]` はそのまま保持する（仕様に変換の規定がない）。
import type { FieldId, Value } from "../api.ts";
import { compareCodePoints } from "../compare.ts";
import { isValidDate, parseDateTime } from "../datetime.ts";
import { formatDecimal, parseDecimal } from "../decimal.ts";
import { isUuidV4 } from "../host/uuid.ts";
import { ucs2length } from "../meta-runtime.ts";
import { compileRegex } from "../regex.ts";
import type { FieldDef, TypeDef } from "../schema/model.ts";
import { normalizeFormat } from "./format.ts";
import { checkRange, rangeOf } from "./range.ts";

/** 値の違反の種類（D10 の `detail.reason`）。 */
export type ValueViolation =
  | "jsonType"
  | "notFinite"
  | "integer"
  | "min"
  | "max"
  | "scale"
  | "decimalFormat"
  | "dateFormat"
  | "datetimeFormat"
  | "enumValue"
  | "duplicate"
  | "refFormat"
  | "loneSurrogate"
  | "format"
  | "cidrHostBits"
  | "minLength"
  | "maxLength"
  | "pattern";

/** 正規化の結果。`ok: false` のときの `value` は保持すべき値（正規化できなければ入力のまま）。 */
export type NormalizeResult =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly value: unknown; readonly violation: ValueViolation };

function ok(value: Value): NormalizeResult {
  return { ok: true, value };
}

function ng(value: unknown, violation: ValueViolation): NormalizeResult {
  return { ok: false, value, violation };
}

/** 対になっていないサロゲートを含むか（§6.2）。 */
export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

/** 正規化した string の値を minLength・maxLength・pattern で検査する。 */
function checkStringConstraints(field: Extract<FieldDef, { type: "string" }>, value: string): ValueViolation | undefined {
  const length = ucs2length(value);
  if (field.minLength !== undefined && length < field.minLength) return "minLength";
  if (field.maxLength !== undefined && length > field.maxLength) return "maxLength";
  if (field.pattern !== undefined) {
    const re = compileRegex(field.pattern, field.patternFlags ?? "", "full");
    if (re !== undefined && !re.test(value)) return "pattern";
  }
  return undefined;
}

function normalizeString(field: Extract<FieldDef, { type: "string" }>, value: unknown): NormalizeResult {
  if (typeof value !== "string") return ng(value, "jsonType");
  if (value === "") return ok(null);
  if (hasLoneSurrogate(value)) return ng(value, "loneSurrogate");
  let normalized = value;
  if (field.format !== undefined) {
    const formatted = normalizeFormat(field.format, value);
    if (!formatted.ok) return ng(value, formatted.violation);
    normalized = formatted.value;
  }
  const violation = checkStringConstraints(field, normalized);
  return violation === undefined ? ok(normalized) : ng(normalized, violation);
}

function normalizeNumber(field: Extract<FieldDef, { type: "number" }>, value: unknown): NormalizeResult {
  if (typeof value !== "number") return ng(value, "jsonType");
  if (!Number.isFinite(value)) return ng(String(value), "notFinite");
  const n = value === 0 ? 0 : value; // -0 → 0
  if (field.integer && !Number.isInteger(n)) return ng(n, "integer");
  const range = checkRange(rangeOf(field), n);
  return range === undefined ? ok(n) : ng(n, range);
}

function normalizeDecimal(field: Extract<FieldDef, { type: "decimal" }>, value: unknown): NormalizeResult {
  if (typeof value !== "string") return ng(value, "jsonType");
  const decimal = parseDecimal(value);
  if (decimal === undefined) return ng(value, "decimalFormat");
  if (decimal.scale > field.scale) {
    // 超過桁が 0 だけなら値は変わらないので削れる。0 以外が残るなら丸めずに入力のまま。
    const excess = value.slice(value.length - (decimal.scale - field.scale));
    if (!/^0+$/.test(excess)) return ng(value, "scale");
  }
  const normalized = formatDecimal(decimal, field.scale);
  const range = checkRange(rangeOf(field), decimal);
  return range === undefined ? ok(normalized) : ng(normalized, range);
}

function normalizeDate(field: Extract<FieldDef, { type: "date" }>, value: unknown): NormalizeResult {
  if (typeof value !== "string") return ng(value, "jsonType");
  if (!isValidDate(value)) return ng(value, "dateFormat");
  const range = checkRange(rangeOf(field), value);
  return range === undefined ? ok(value) : ng(value, range);
}

function normalizeDateTime(field: Extract<FieldDef, { type: "datetime" }>, value: unknown): NormalizeResult {
  if (typeof value !== "string") return ng(value, "jsonType");
  const instant = parseDateTime(value);
  if (instant === undefined) return ng(value, "datetimeFormat");
  const range = checkRange(rangeOf(field), instant);
  return range === undefined ? ok(value) : ng(value, range);
}

/**
 * 単一値・配列の共通処理。`check` で要素を検査し、multiple なら重複を調べてから `sort` で並べる。
 * 違反があれば入力のまま返す。
 */
function normalizeChoice(
  value: unknown,
  multiple: boolean,
  check: (item: string) => ValueViolation | undefined,
  sort: ((items: string[]) => string[]) | undefined,
): NormalizeResult {
  if (!multiple) {
    if (typeof value !== "string") return ng(value, "jsonType");
    const violation = check(value);
    return violation === undefined ? ok(value) : ng(value, violation);
  }
  if (!Array.isArray(value)) return ng(value, "jsonType");
  const items = value as unknown[];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== "string") return ng(value, "jsonType");
    const violation = check(item);
    if (violation !== undefined) return ng(value, violation);
    if (seen.has(item)) return ng(value, "duplicate");
    seen.add(item);
  }
  const strings = items as string[];
  return ok(sort === undefined ? [...strings] : sort(strings));
}

function normalizeEnum(field: Extract<FieldDef, { type: "enum" }>, value: unknown): NormalizeResult {
  const values = field.values;
  if (values === undefined) return normalizeChoice(value, field.multiple, () => undefined, undefined);
  const position = new Map<string, number>();
  values.forEach((v, i) => {
    if (!position.has(v.value)) position.set(v.value, i);
  });
  return normalizeChoice(
    value,
    field.multiple,
    (item) => (position.has(item) ? undefined : "enumValue"),
    (items) => [...items].sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0)),
  );
}

function normalizeRef(field: Extract<FieldDef, { type: "ref" }>, value: unknown): NormalizeResult {
  return normalizeChoice(
    value,
    field.multiple,
    (item) => (isUuidV4(item) ? undefined : "refFormat"),
    (items) => [...items].sort(compareCodePoints),
  );
}

/**
 * 値をフィールドの保存形式（§6.2）に正規化する。値は JSON.parse の結果や `set` の入力なので unknown で受ける。
 * 「未設定」はキーが無い状態なので、この関数には渡さない（`normalizeValues` を参照）。
 */
export function normalizeValue(field: FieldDef, value: unknown): NormalizeResult {
  if (value === null) return ok(null);
  switch (field.type) {
    case "string":
      return normalizeString(field, value);
    case "number":
      return normalizeNumber(field, value);
    case "decimal":
      return normalizeDecimal(field, value);
    case "boolean":
      return typeof value === "boolean" ? ok(value) : ng(value, "jsonType");
    case "date":
      return normalizeDate(field, value);
    case "datetime":
      return normalizeDateTime(field, value);
    case "enum":
      return normalizeEnum(field, value);
    case "ref":
      return normalizeRef(field, value);
    case "doc":
      return typeof value === "string" ? ok(value) : ng(value, "jsonType");
  }
}

/** `normalizeValues` で見つかった違反。 */
export interface ValueViolationEntry {
  readonly field: FieldId;
  /** 保持する値（正規化できなければ入力のまま）。 */
  readonly value: unknown;
  readonly violation: ValueViolation;
}

export interface NormalizeValuesResult {
  /** 正規化した値。キーの有無（未設定と null の区別、§7）は入力と同じ。スキーマにないキーは値を変えずに残す（D15）。 */
  readonly values: Readonly<Record<FieldId, unknown>>;
  /** 違反。キーの順（入力の順）に並ぶ。 */
  readonly violations: readonly ValueViolationEntry[];
}

/** `__proto__` のようなキーでもプロトタイプを変えずに自身のプロパティとして置く。 */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** レコード（または params）の `values` をまとめて正規化する。入力は書き換えない。 */
export function normalizeValues(type: TypeDef, values: Readonly<Record<FieldId, unknown>>): NormalizeValuesResult {
  const out: Record<FieldId, unknown> = {};
  const violations: ValueViolationEntry[] = [];
  for (const key of Object.keys(values)) {
    const raw = values[key];
    const field = type.fieldIndex.get(key);
    if (field === undefined) {
      define(out, key, raw);
      continue;
    }
    const result = normalizeValue(field, raw);
    define(out, key, result.value);
    if (!result.ok) violations.push({ field: key, value: result.value, violation: result.violation });
  }
  return { values: out, violations };
}
