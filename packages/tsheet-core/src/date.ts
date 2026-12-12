// 日付の演算・会計年度・FORMAT と、TODAY() / NOW() の読み取り（本体仕様 §2.4・§10.2・§10.3、X-04）。
//
// 実行環境の `Date`・`Intl`・タイムゾーンに依存しないよう、先発グレゴリオ暦の整数演算だけで行う。
//  - date は `YYYY-MM-DD` の文字列のまま扱い、計算のときだけ 1970-01-01 からの日数に換算する。
//    扱える範囲は 0000-01-01〜9999-12-31 で、結果がこれを外れたら undefined（空）を返す。
//  - 足し引きする日数と DATE の引数は、小数部を 0 方向に切り捨てる。DATE は範囲外の月日を
//    Excel と同じく繰り上げ・繰り下げる（年は 0〜9999 であること）。
//  - FORMAT のトークンは先頭から最長一致で切り出す（`FYQ` は「2026Q2」の形を出す 1 個のトークン）。datetime は書かれたオフセットのまま書式化する。
//  - 入力の形式が合わないときや使えないトークンを含むときは undefined を返す。
//    空値の伝播、number と decimal の変換、診断をどう出すかは呼び出し側（X-05・X-07）が決める。
//
// datetime の比較（UTC 換算）は datetime.ts の compareDateTime を使う。
import type { Host } from "./api.ts";
import { DATE, DATETIME, daysFromCivil, isRealDate, isValidDate, parseDateTime } from "./datetime.ts";

/** 日付の年月日。 */
interface Civil {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

const MIN_DAY = daysFromCivil(0, 1, 1);
const MAX_DAY = daysFromCivil(9999, 12, 31);

/**
 * 引数の大きさの上限。これを超える日数・月数は、年 0〜9999 と組み合わせても範囲内に戻らないので
 * undefined にしてよい。上限内なら途中の計算はすべて 2^53 未満の整数に収まり、正確である。
 */
const INT_LIMIT = 1e9;

/** 1970-01-01 からの日数を年月日にする（daysFromCivil の逆）。 */
function civilFromDays(days: number): Civil {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  return { year, month, day };
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/** 日数を date の文字列にする。範囲外なら undefined。 */
function dateFromDays(days: number): string | undefined {
  if (days < MIN_DAY || days > MAX_DAY) return undefined;
  const c = civilFromDays(days);
  return `${pad(c.year, 4)}-${pad(c.month, 2)}-${pad(c.day, 2)}`;
}

function parseCivil(text: string): Civil | undefined {
  const m = DATE.exec(text);
  if (m === null) return undefined;
  const c = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  return isRealDate(c.year, c.month, c.day) ? c : undefined;
}

function daysOf(text: string): number | undefined {
  const c = parseCivil(text);
  return c === undefined ? undefined : daysFromCivil(c.year, c.month, c.day);
}

/** 小数部を 0 方向に切り捨てた整数。有限でない、または上限を超えるなら undefined。 */
function toInt(x: number): number | undefined {
  if (!Number.isFinite(x)) return undefined;
  const t = Math.trunc(x);
  if (Math.abs(t) > INT_LIMIT) return undefined;
  return t === 0 ? 0 : t; // -0 を 0 にそろえる
}

/** date + n 日（§10.4 の `+`・`-`）。n は小数部を切り捨てる。範囲外や不正な date なら undefined。 */
export function addDays(date: string, n: number): string | undefined {
  const days = daysOf(date);
  const k = toInt(n);
  if (days === undefined || k === undefined) return undefined;
  return dateFromDays(days + k);
}

/** `DAYS(end, start)`：`end − start` の日数（負数可）。不正な date なら undefined。 */
export function daysBetween(end: string, start: string): number | undefined {
  const e = daysOf(end);
  const s = daysOf(start);
  if (e === undefined || s === undefined) return undefined;
  return e - s;
}

/**
 * `DATE(y, m, d)`。各引数は小数部を切り捨て、範囲外の月日は繰り上げ・繰り下げる（Excel と同じ）。
 * 年が 0〜9999 でない場合と、結果が範囲外の場合は undefined。
 */
export function makeDate(y: number, m: number, d: number): string | undefined {
  const year = toInt(y);
  const month = toInt(m);
  const day = toInt(d);
  if (year === undefined || month === undefined || day === undefined) return undefined;
  if (year < 0 || year > 9999) return undefined;
  const months = year * 12 + (month - 1);
  const first = daysFromCivil(Math.floor(months / 12), (((months % 12) + 12) % 12) + 1, 1);
  return dateFromDays(first + day - 1);
}

/** 会計年度の設定（本体仕様 §2.4）。 */
export interface FiscalSettings {
  /** 会計年度の開始月（1〜12）。 */
  readonly start: number;
  /** `FY` の年号を開始年・終了年のどちらで表すか。 */
  readonly label: "start" | "end";
}

export const DEFAULT_FISCAL: FiscalSettings = { start: 1, label: "start" };

/** `workbook.json` の settings から会計年度の設定を取り出す。無い・不正な項目は既定値にする。 */
export function readFiscalSettings(settings: Readonly<Record<string, unknown>>): FiscalSettings {
  const start = settings["fiscalYearStart"];
  const label = settings["fiscalYearLabel"];
  return {
    start: typeof start === "number" && Number.isInteger(start) && start >= 1 && start <= 12 ? start : DEFAULT_FISCAL.start,
    label: label === "end" ? "end" : DEFAULT_FISCAL.label,
  };
}

function fiscalYearOf(year: number, month: number, fiscal: FiscalSettings): number {
  const startYear = month >= fiscal.start ? year : year - 1;
  return fiscal.label === "end" && fiscal.start !== 1 ? startYear + 1 : startYear;
}

function fiscalQuarterOf(month: number, fiscal: FiscalSettings): number {
  return Math.floor((((month - fiscal.start) % 12) + 12) % 12 / 3) + 1;
}

function calendarQuarterOf(month: number): number {
  return Math.floor((month - 1) / 3) + 1;
}

/** `FISCAL_YEAR(d)`。不正な date なら undefined。 */
export function fiscalYear(date: string, fiscal: FiscalSettings): number | undefined {
  const c = parseCivil(date);
  return c === undefined ? undefined : fiscalYearOf(c.year, c.month, fiscal);
}

/** `FISCAL_QUARTER(d)`。不正な date なら undefined。 */
export function fiscalQuarter(date: string, fiscal: FiscalSettings): number | undefined {
  const c = parseCivil(date);
  return c === undefined ? undefined : fiscalQuarterOf(c.month, fiscal);
}

/** FORMAT の第 1 引数の種類。`yearMonth` は `YYYY-MM` 形式の string。 */
export type FormatTargetKind = "date" | "datetime" | "yearMonth";

/** 書式化に使う値の各部。無い部分は undefined（そのトークンは使えない）。 */
interface Parts {
  readonly year: number;
  readonly month: number;
  readonly day?: number;
  readonly hour?: number;
  readonly minute?: number;
  readonly second?: number;
}

const YEAR_MONTH = /^([0-9]{4})-(0[1-9]|1[0-2])$/;

function partsOf(value: string, kind: FormatTargetKind): Parts | undefined {
  switch (kind) {
    case "date":
      return parseCivil(value);
    case "yearMonth": {
      const m = YEAR_MONTH.exec(value);
      return m === null ? undefined : { year: Number(m[1]), month: Number(m[2]) };
    }
    case "datetime": {
      if (parseDateTime(value) === undefined) return undefined;
      const m = DATETIME.exec(value);
      if (m === null) return undefined;
      // 書かれたオフセットのままの現地時刻（UTC に換算しない）。
      return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]), hour: Number(m[4]), minute: Number(m[5]), second: Number(m[6]) };
    }
  }
}

/** FORMAT のトークン。各位置で最長一致させるため、長いものから並べる。 */
const TOKENS = ["YYYY", "FYQ", "YY", "MM", "DD", "HH", "mm", "ss", "FY", "CQ", "M", "D", "Q"] as const;
type Token = (typeof TOKENS)[number];

function formatFiscalYear(fy: number): string {
  return fy < 0 ? `-${pad(-fy, 4)}` : pad(fy, 4);
}

/** トークン 1 個の出力。値にその部分が無ければ undefined。 */
function render(token: Token, p: Parts, fiscal: FiscalSettings): string | undefined {
  switch (token) {
    case "YYYY":
      return pad(p.year, 4);
    case "YY":
      return pad(p.year % 100, 2);
    case "MM":
      return pad(p.month, 2);
    case "M":
      return String(p.month);
    case "DD":
      return p.day === undefined ? undefined : pad(p.day, 2);
    case "D":
      return p.day === undefined ? undefined : String(p.day);
    case "HH":
      return p.hour === undefined ? undefined : pad(p.hour, 2);
    case "mm":
      return p.minute === undefined ? undefined : pad(p.minute, 2);
    case "ss":
      return p.second === undefined ? undefined : pad(p.second, 2);
    case "FY":
      return formatFiscalYear(fiscalYearOf(p.year, p.month, fiscal));
    case "FYQ": // 「2026Q2」の形（§10.3）
      return `${formatFiscalYear(fiscalYearOf(p.year, p.month, fiscal))}Q${String(fiscalQuarterOf(p.month, fiscal))}`;
    case "Q":
      return String(fiscalQuarterOf(p.month, fiscal));
    case "CQ":
      return String(calendarQuarterOf(p.month));
  }
}

/**
 * `FORMAT(x, pattern)`（§10.3）。`kind` は x の型（string なら `yearMonth`）。
 * x の形式が合わない場合と、x に無い部分のトークン（date の HH など）を含む場合は undefined。
 */
export function formatDate(value: string, kind: FormatTargetKind, pattern: string, fiscal: FiscalSettings): string | undefined {
  const parts = partsOf(value, kind);
  if (parts === undefined) return undefined;
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const token = TOKENS.find((t) => pattern.startsWith(t, i));
    if (token === undefined) {
      out += pattern.charAt(i);
      i += 1;
      continue;
    }
    const text = render(token, parts, fiscal);
    if (text === undefined) return undefined;
    out += text;
    i += token.length;
  }
  return out;
}

/** 全体再計算の間に固定する「今日」と「現在時刻」（§10.2）。ホストの値が形式に合わなければ null（空）。 */
export interface ClockSnapshot {
  /** `TODAY()`。`YYYY-MM-DD`。 */
  readonly today: string | null;
  /** `NOW()`。RFC 3339、UTC、秒精度、`Z` 固定。 */
  readonly now: string | null;
}

const NOW_FORMAT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

/**
 * `Host.clock` から今日と現在時刻を読む。全体再計算の開始時に 1 回だけ呼び、その結果を再計算の間使う。
 * `settings.timezone` の反映は Host 契約の見直し（#154）で扱う。
 */
export function readClock(clock: Host["clock"]): ClockSnapshot {
  const today = clock.today();
  const now = clock.now();
  return {
    today: isValidDate(today) ? today : null,
    now: NOW_FORMAT.test(now) && parseDateTime(now) !== undefined ? now : null,
  };
}
