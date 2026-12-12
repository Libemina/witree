import { describe, expect, test } from "vitest";
import { addDays, daysBetween, DEFAULT_FISCAL, fiscalQuarter, fiscalYear, formatDate, makeDate, readClock, readFiscalSettings, type FiscalSettings } from "../src/date.ts";
import { createTestHost } from "../src/host/index.ts";

const APRIL_START: FiscalSettings = { start: 4, label: "start" };
const APRIL_END: FiscalSettings = { start: 4, label: "end" };
const JAN_END: FiscalSettings = { start: 1, label: "end" };

describe("addDays（date ± 数値）", () => {
  test.each([
    ["2026-01-31", 1, "2026-02-01"],
    ["2024-02-28", 1, "2024-02-29"], // うるう年
    ["2026-02-28", 1, "2026-03-01"], // 平年
    ["1900-02-28", 1, "1900-03-01"], // 100 で割り切れる年は平年
    ["2000-02-28", 1, "2000-02-29"], // 400 で割り切れる年はうるう年
    ["2024-03-01", -1, "2024-02-29"],
    ["2026-12-31", 1, "2027-01-01"],
    ["2026-01-01", -1, "2025-12-31"],
    ["2026-01-01", 365, "2027-01-01"],
    ["2024-01-01", 366, "2025-01-01"],
    ["2026-01-01", 0, "2026-01-01"],
    ["1970-01-01", -719528, "0000-01-01"],
    ["9999-12-30", 1, "9999-12-31"],
  ])("%s + %d = %s", (date, n, expected) => {
    expect(addDays(date, n)).toBe(expected);
  });

  test.each([
    [1.9, "2026-01-02"],
    [-1.9, "2025-12-31"],
    [-0.5, "2026-01-01"],
  ])("小数の日数 %d は 0 方向に切り捨てる", (n, expected) => {
    expect(addDays("2026-01-01", n)).toBe(expected);
  });

  test.each([
    ["0000-01-01", -1],
    ["9999-12-31", 1],
    ["2026-01-01", 1e10],
    ["2026-01-01", Number.NaN],
    ["2026-01-01", Number.POSITIVE_INFINITY],
    ["2026-02-29", 1], // 実在しない日付
    ["2026-1-1", 1],
  ])("%s + %d は空", (date, n) => {
    expect(addDays(date, n)).toBeUndefined();
  });
});

describe("daysBetween（DAYS）", () => {
  test.each([
    ["2026-03-01", "2026-02-01", 28],
    ["2024-03-01", "2024-02-01", 29], // うるう年
    ["2026-02-01", "2026-03-01", -28], // 負数
    ["2026-01-01", "2026-01-01", 0],
    ["2027-01-01", "2026-01-01", 365],
    ["9999-12-31", "0000-01-01", 3652424],
  ])("DAYS(%s, %s) = %d", (end, start, expected) => {
    expect(daysBetween(end, start)).toBe(expected);
  });

  test("不正な date は空", () => {
    expect(daysBetween("2026-02-30", "2026-01-01")).toBeUndefined();
    expect(daysBetween("2026-01-01", "x")).toBeUndefined();
  });
});

describe("makeDate（DATE）", () => {
  test.each([
    [2026, 4, 1, "2026-04-01"],
    [2024, 2, 29, "2024-02-29"],
    [2026, 2, 29, "2026-03-01"], // 平年の 2/29 は繰り上がる
    [2026, 13, 1, "2027-01-01"],
    [2026, 0, 1, "2025-12-01"],
    [2026, -1, 1, "2025-11-01"],
    [2026, 3, 0, "2026-02-28"], // 月末を求める
    [2024, 3, 0, "2024-02-29"],
    [2026, 1, 32, "2026-02-01"],
    [2026, 1, -30, "2025-12-01"],
    [2026, 25, 1, "2028-01-01"],
    [2026, 1, 1.9, "2026-01-01"], // 小数は切り捨て
    [2026.7, 4.9, 1, "2026-04-01"],
    [0, 1, 1, "0000-01-01"],
    [9999, 12, 31, "9999-12-31"],
    [10, 1, 1, "0010-01-01"], // 1900 を足さない
    [9999, 13, -30, "9999-12-01"], // 年は範囲内で、繰り上げ後に範囲内へ戻る
  ])("DATE(%d, %d, %d) = %s", (y, m, d, expected) => {
    expect(makeDate(y, m, d)).toBe(expected);
  });

  test.each([
    [-1, 12, 31], // 年が範囲外
    [10000, 1, 1],
    [10000, -11, 1], // 年が範囲外なら月で戻しても空
    [9999, 13, 1], // 結果が範囲外
    [0, 1, 0],
    [0, 0, 1],
    [2026, 1e10, 1],
    [2026, 1, Number.NaN],
    [Number.NEGATIVE_INFINITY, 1, 1],
  ])("DATE(%d, %d, %d) は空", (y, m, d) => {
    expect(makeDate(y, m, d)).toBeUndefined();
  });
});

describe("会計年度と四半期", () => {
  test.each([
    // [date, settings, FY, Q]
    ["2026-01-15", DEFAULT_FISCAL, 2026, 1],
    ["2026-12-31", DEFAULT_FISCAL, 2026, 4],
    ["2026-04-01", APRIL_START, 2026, 1],
    ["2026-06-30", APRIL_START, 2026, 1],
    ["2026-07-01", APRIL_START, 2026, 2],
    ["2026-12-31", APRIL_START, 2026, 3],
    ["2027-01-01", APRIL_START, 2026, 4], // 年をまたいでも同じ年度の Q4
    ["2027-03-31", APRIL_START, 2026, 4],
    ["2027-04-01", APRIL_START, 2027, 1],
    ["2026-04-01", APRIL_END, 2027, 1], // end は終了年
    ["2027-03-31", APRIL_END, 2027, 4],
    ["2026-03-31", APRIL_END, 2026, 4],
    ["2026-06-15", JAN_END, 2026, 2], // 1 月始まりは start と end が同じ
    ["2026-10-01", { start: 10, label: "start" }, 2026, 1],
    ["2026-09-30", { start: 10, label: "start" }, 2025, 4],
    ["2026-11-30", { start: 12, label: "end" }, 2026, 4],
    ["2026-12-01", { start: 12, label: "end" }, 2027, 1],
    ["2024-02-29", APRIL_START, 2023, 4], // うるう日
  ] as const)("%s（%o）は FY%d Q%d", (date, fiscal, fy, q) => {
    expect(fiscalYear(date, fiscal)).toBe(fy);
    expect(fiscalQuarter(date, fiscal)).toBe(q);
  });

  test("範囲の端", () => {
    expect(fiscalYear("0000-01-01", APRIL_START)).toBe(-1);
    expect(fiscalYear("9999-12-31", APRIL_END)).toBe(10000);
  });

  test("不正な date は空", () => {
    expect(fiscalYear("2026-04-31", APRIL_START)).toBeUndefined();
    expect(fiscalQuarter("2026-04", APRIL_START)).toBeUndefined();
  });
});

describe("readFiscalSettings", () => {
  test("既定値", () => {
    expect(readFiscalSettings({})).toEqual({ start: 1, label: "start" });
  });
  test("指定した値", () => {
    expect(readFiscalSettings({ fiscalYearStart: 4, fiscalYearLabel: "end" })).toEqual({ start: 4, label: "end" });
  });
  test.each([0, 13, 4.5, "4", null])("fiscalYearStart: %o は既定値にする", (v) => {
    expect(readFiscalSettings({ fiscalYearStart: v }).start).toBe(1);
  });
  test("fiscalYearLabel が不正なら start", () => {
    expect(readFiscalSettings({ fiscalYearLabel: "END" }).label).toBe("start");
  });
});

describe("formatDate（FORMAT）", () => {
  test.each([
    ["2026-04-05", "YYYY/MM/DD", "2026/04/05"],
    ["2026-04-05", "YY.M.D", "26.4.5"],
    ["2026-11-25", "M/D", "11/25"],
    ["0009-01-01", "YYYY YY", "0009 09"],
    ["2026-04-05", "YYYY年M月D日", "2026年4月5日"], // トークン以外の文字はそのまま
    ["2026-05-01", "CQ", "2"],
    ["2026-05-01", "FYQ", "2026Q1"], // FYQ は 1 個のトークン
    ["2026-05-01", "FY Q", "2026 1"],
    ["2026-05-01", "第Q四半期", "第1四半期"],
    ["2026-05-01", "FYQQ", "2026Q11"], // FYQ と Q
    ["2026-05-01", "YYYYQ", "20261"],
    ["2026-05-01", "YYY", "26Y"], // YY と文字 Y
    ["2026-05-01", "YYYYY", "2026Y"],
    ["2026-05-01", "MMM", "055"], // MM と M
    ["2026-05-01", "", ""],
    ["2026-05-01", "abc", "abc"],
  ])("%s を %s で書式化すると %s（4 月始まり）", (value, pattern, expected) => {
    expect(formatDate(value, "date", pattern, APRIL_START)).toBe(expected);
  });

  test("FY と Q は settings に従う", () => {
    expect(formatDate("2027-02-10", "date", "FYQ", APRIL_START)).toBe("2026Q4");
    expect(formatDate("2027-02-10", "date", "FYQ", APRIL_END)).toBe("2027Q4");
    expect(formatDate("2027-02-10", "date", "FY", DEFAULT_FISCAL)).toBe("2027");
    expect(formatDate("2027-02-10", "date", "FY", JAN_END)).toBe("2027");
    expect(formatDate("2027-02-10", "date", "CQ", APRIL_START)).toBe("1");
  });

  test("FY が 4 桁に収まらない場合", () => {
    expect(formatDate("0000-01-01", "date", "FY", APRIL_START)).toBe("-0001");
    expect(formatDate("9999-12-31", "date", "FY", APRIL_END)).toBe("10000");
    expect(formatDate("0005-04-01", "date", "FY", APRIL_START)).toBe("0005");
  });

  test("datetime は書かれたオフセットのまま書式化する", () => {
    expect(formatDate("2026-04-01T23:30:05+09:00", "datetime", "YYYY-MM-DD HH:mm:ss", DEFAULT_FISCAL)).toBe("2026-04-01 23:30:05");
    expect(formatDate("2026-03-31T23:30:00-05:00", "datetime", "M/D FYQ", APRIL_START)).toBe("3/31 2025Q4");
    expect(formatDate("2026-04-01T00:00:00Z", "datetime", "HH", DEFAULT_FISCAL)).toBe("00");
    expect(formatDate("2026-04-01T08:07:06.999Z", "datetime", "H:mm:ss", DEFAULT_FISCAL)).toBe("H:07:06"); // 小数秒は出さない。H は文字
    expect(formatDate("2016-12-31T23:59:60Z", "datetime", "ss", DEFAULT_FISCAL)).toBe("60"); // うるう秒
  });

  test("YYYY-MM 形式の string", () => {
    expect(formatDate("2026-03", "yearMonth", "YYYY年M月", DEFAULT_FISCAL)).toBe("2026年3月");
    expect(formatDate("2026-03", "yearMonth", "FYQ CQ YY MM", APRIL_START)).toBe("2025Q4 1 26 03");
  });

  test.each([
    ["2026-03", "yearMonth", "DD"],
    ["2026-03", "yearMonth", "D"],
    ["2026-03", "yearMonth", "HH"],
    ["2026-04-05", "date", "HH"],
    ["2026-04-05", "date", "YYYY mm"],
    ["2026-04-05", "date", "ss"],
  ] as const)("%s（%s）に %s は使えないので空", (value, kind, pattern) => {
    expect(formatDate(value, kind, pattern, DEFAULT_FISCAL)).toBeUndefined();
  });

  test.each([
    ["2026-3", "yearMonth"],
    ["2026-13", "yearMonth"],
    ["2026-00", "yearMonth"],
    ["2026-03-01", "yearMonth"],
    ["2026-02-30", "date"],
    ["2026-04-05", "datetime"],
    ["2026-04-05T10:00:00", "datetime"], // オフセット無し
    ["2026-04-05T24:00:00Z", "datetime"],
  ] as const)("形式が合わない %s（%s）は空", (value, kind) => {
    expect(formatDate(value, kind, "YYYY", DEFAULT_FISCAL)).toBeUndefined();
  });

  test("トークンを含まないパターンでも、値の形式が合わなければ空", () => {
    expect(formatDate("2026-13", "yearMonth", "x", DEFAULT_FISCAL)).toBeUndefined();
  });
});

describe("readClock（TODAY() / NOW()）", () => {
  test("Host.clock の値をそのまま返す", () => {
    const host = createTestHost({ today: "2024-02-29", now: "2024-02-29T15:00:00Z" });
    expect(readClock(host.clock)).toEqual({ today: "2024-02-29", now: "2024-02-29T15:00:00Z" });
  });

  test("形式に合わない値は空", () => {
    const host = createTestHost({ today: "2026-02-29", now: "2026-01-31T12:34:56+09:00" });
    expect(readClock(host.clock)).toEqual({ today: null, now: null });
    const host2 = createTestHost({ today: "2026-1-31", now: "2026-01-31T12:34:56.5Z" });
    expect(readClock(host2.clock)).toEqual({ today: null, now: null });
  });

  test("1 回の呼び出しで 1 回ずつだけ読む", () => {
    let todayCalls = 0;
    let nowCalls = 0;
    const clock = {
      today: () => {
        todayCalls += 1;
        return "2026-01-31";
      },
      now: () => {
        nowCalls += 1;
        return "2026-01-31T00:00:00Z";
      },
      timezone: "UTC",
    };
    readClock(clock);
    expect([todayCalls, nowCalls]).toEqual([1, 1]);
  });
});
