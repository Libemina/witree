// date / datetime の形式検査と、datetime の比較（本体仕様 §6.2、#121）。
//
// 実行環境の `Date` やタイムゾーンに依存しないよう、先発グレゴリオ暦の整数演算だけで行う。
//  - date は `YYYY-MM-DD`。実在する日付だけを受理する。値どうしはコードポイント順が日付順と一致する。
//  - datetime は RFC 3339 でオフセット必須。比較はオフセットを差し引いて UTC に換算した時刻の順。
//    `-00:00` は `Z` と同じに扱う。
//  - 小数秒は桁数を制限しない。末尾の 0 は値を変えない。
//  - 秒の 60（うるう秒）は表を持たずにどの分でも受理し、その分の 59 秒台の後・次の分の 00 秒の前に置く。

export const DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
export const DATETIME = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]+))?(?:Z|([+-])([0-9]{2}):([0-9]{2}))$/;

/** 先発グレゴリオ暦の閏年。 */
export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

export function isRealDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

/** 1970-01-01 からの日数（先発グレゴリオ暦。年 0〜9999 で整数演算が正確な範囲に収まる）。 */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = (month + 9) % 12; // 3 月を 0 とする
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** `YYYY-MM-DD` の形式で、実在する日付か。 */
export function isValidDate(text: string): boolean {
  const m = DATE.exec(text);
  if (m === null) return false;
  return isRealDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** datetime を比較に使う形にしたもの。 */
export interface DateTimeInstant {
  /** UTC に換算した、1970-01-01T00:00Z からの分数（負もありうる）。 */
  readonly minute: number;
  /** その分の中の秒（0〜60。60 はうるう秒）。 */
  readonly second: number;
  /** 小数秒の数字列（末尾の 0 を除く。小数秒が無ければ空文字）。 */
  readonly fraction: string;
}

/**
 * RFC 3339 でオフセット必須の datetime（§6.2）を読む。形式・日付の実在・時刻とオフセットの範囲を検査し、
 * 満たさなければ undefined を返す。
 */
export function parseDateTime(text: string): DateTimeInstant | undefined {
  const m = DATETIME.exec(text);
  if (m === null) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (!isRealDate(year, month, day)) return undefined;
  if (hour > 23 || minute > 59 || second > 60) return undefined;
  let offset = 0;
  if (m[8] !== undefined) {
    const oh = Number(m[9]);
    const om = Number(m[10]);
    if (oh > 23 || om > 59) return undefined;
    offset = (m[8] === "-" ? -1 : 1) * (oh * 60 + om);
  }
  return {
    minute: daysFromCivil(year, month, day) * 1440 + hour * 60 + minute - offset,
    second,
    fraction: (m[7] ?? "").replace(/0+$/, ""),
  };
}

/** RFC 3339 でオフセット必須の形式か（§6.2）。 */
export function isValidDateTime(text: string): boolean {
  return parseDateTime(text) !== undefined;
}

/** 2 つの datetime の時刻の順（§6.2）。負・0・正を返す。 */
export function compareInstants(a: DateTimeInstant, b: DateTimeInstant): number {
  if (a.minute !== b.minute) return a.minute < b.minute ? -1 : 1;
  if (a.second !== b.second) return a.second < b.second ? -1 : 1;
  // 末尾の 0 を除いた小数部の数字列は、辞書順が値の順と一致する。
  if (a.fraction === b.fraction) return 0;
  return a.fraction < b.fraction ? -1 : 1;
}

/**
 * 2 つの datetime の文字列を時刻の順で比べる（§6.2）。どちらかが datetime の保存形式でなければ undefined。
 */
export function compareDateTime(a: string, b: string): number | undefined {
  const pa = parseDateTime(a);
  const pb = parseDateTime(b);
  if (pa === undefined || pb === undefined) return undefined;
  return compareInstants(pa, pb);
}
