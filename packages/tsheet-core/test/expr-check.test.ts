import { describe, expect, test } from "vitest";
import { checkExpression, FUNCTIONS, loadSchema, type ExprContext, type ExprInfo, type SchemaModel } from "../src/index.ts";

// 検査用のスキーマ。
//  - Root：fiscalYear（number）・currentMonth（string）・rootNote（doc）。子に Site と Rack
//  - Site：各フィールド型をひととおり持つ。子に Device
//  - Rack：domain が number（Site では string）。amount を持たない。子に Device
//  - Device：親になりうる型が Site と Rack の 2 つ
//  - Island：どの型の子でもない（親がいない）
const SCHEMA = {
  specVersion: "0.1",
  schemaVersion: 1,
  root: {
    fields: {
      fiscalYear: { type: "number" },
      currentMonth: { type: "string" },
      rootNote: { type: "doc" },
    },
    children: { Site: { cardinality: "many" }, Rack: { cardinality: "many" } },
  },
  types: {
    Site: {
      fields: {
        name: { type: "string" },
        domain: { type: "string" },
        amount: { type: "decimal", scale: 2 },
        qty: { type: "number" },
        flag: { type: "boolean" },
        start: { type: "date" },
        end: { type: "date" },
        at: { type: "datetime" },
        kind: { type: "enum", values: [{ value: "x" }, { value: "y" }] },
        tags: { type: "enum", multiple: true, values: [{ value: "a" }, { value: "b" }] },
        owner: { type: "ref", target: ["Site"] },
        notes: { type: "doc" },
      },
      children: { Device: { cardinality: "many" } },
    },
    Rack: {
      fields: { name: { type: "string" }, domain: { type: "number" } },
      children: { Device: { cardinality: "many" } },
    },
    Device: { fields: { host: { type: "string" } } },
    Island: { fields: { x: { type: "number" } } },
  },
};

function schemaModel(): SchemaModel {
  const { model } = loadSchema(JSON.stringify(SCHEMA));
  if (model === undefined) throw new Error("テスト用スキーマが読めない");
  return model;
}

const model = schemaModel();

function ctx(type: ExprContext["type"], purpose: ExprContext["purpose"] = "formula"): ExprContext {
  return { type, purpose };
}

/** 検査が通ることを確かめ、ExprInfo を返す。 */
function ok(text: string, c: ExprContext = ctx("Site")): ExprInfo {
  const r = checkExpression(model, text, c);
  if (!r.ok) throw new Error(`${text}: ${r.errors.map((e) => `${String(e.detail?.["reason"])} ${e.message}`).join(" / ")}`);
  expect(r.diagnostics).toEqual([]);
  return r.value;
}

/** 結果型だけを見る。 */
function typeOf(text: string, c: ExprContext = ctx("Site")): string {
  return ok(text, c).resultType;
}

/** 検査が失敗することを確かめ、`detail.reason` の一覧を返す。すべて S07 / error であることも見る。 */
function reasons(text: string, c: ExprContext = ctx("Site")): string[] {
  const r = checkExpression(model, text, c);
  if (r.ok) throw new Error(`${text}: 誤りにならなかった（${r.value.resultType}）`);
  for (const e of r.errors) {
    expect(e.code).toBe("S07");
    expect(e.severity).toBe("error");
  }
  return r.errors.map((e) => String(e.detail?.["reason"]));
}

describe("構文エラー", () => {
  test("構文解析の誤りは S07（reason: syntax）で、構文上の理由と位置を持つ", () => {
    const r = checkExpression(model, "qty +", ctx("Site"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ code: "S07", severity: "error", at: { type: "Site" }, detail: { reason: "syntax", syntax: "unexpectedEnd", position: 5, purpose: "formula" } });
  });

  test("空の式・不正な文字・小文字の関数呼び出し", () => {
    expect(reasons("")).toEqual(["syntax"]);
    expect(reasons("qty # 1")).toEqual(["syntax"]);
    expect(reasons("abs(qty)")).toEqual(["syntax"]);
  });

  test("構文が正しければ syntax は出ない", () => {
    expect(typeOf("(qty + 1) * 2")).toBe("number");
  });
});

describe("参照の解決", () => {
  test("自ノード・root のフィールドを解決する", () => {
    expect(typeOf("name")).toBe("string");
    expect(typeOf("root.fiscalYear")).toBe("number");
    expect(typeOf("fiscalYear", ctx("Root"))).toBe("number");
  });

  test("未知の参照（自ノード・root・小文字の true など）", () => {
    expect(reasons("nope")).toEqual(["unknownField"]);
    expect(reasons("root.nope")).toEqual(["unknownField"]);
    expect(reasons("true")).toEqual(["unknownField"]);
    expect(reasons("host")).toEqual(["unknownField"]); // Device のフィールドで、Site にはない
    expect(reasons("name", ctx("Root"))).toEqual(["unknownField"]);
  });

  test("未知の参照の診断は位置と参照の詳細を持つ", () => {
    const r = checkExpression(model, "qty + nope", ctx("Site", "check"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]).toMatchObject({ at: { type: "Site" }, detail: { reason: "unknownField", scope: "self", type: "Site", field: "nope", position: 6, end: 10, purpose: "check" } });
  });

  test("文脈の型がスキーマにないと E01", () => {
    const r = checkExpression(model, "1", ctx("Nope"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toEqual([expect.objectContaining({ code: "E01", detail: { reason: "unknownContextType" } })]);
  });
});

describe("parent の解決と誤用", () => {
  test("親になりうる型がすべて同じ ID・同じ型のフィールドを持てば解決する", () => {
    expect(typeOf("parent.name", ctx("Device"))).toBe("string");
  });

  test("親が Root なら root.fields から引く", () => {
    expect(typeOf("parent.fiscalYear", ctx("Site"))).toBe("number");
    expect(reasons("parent.name", ctx("Site"))).toEqual(["parentFieldMissing"]);
  });

  test("親になりうる型のどれかにフィールドがない", () => {
    const r = checkExpression(model, "parent.amount", ctx("Device"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.detail).toMatchObject({ reason: "parentFieldMissing", parentTypes: ["Rack"] });
  });

  test("親になりうる型ごとにフィールドの型が違う", () => {
    const r = checkExpression(model, "parent.domain", ctx("Device"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.detail).toMatchObject({
      reason: "parentTypeMismatch",
      candidates: [
        { type: "Site", fieldType: "string" },
        { type: "Rack", fieldType: "number" },
      ],
    });
  });

  test("ルートノードと、親になりうる型がない型では parent を使えない", () => {
    expect(reasons("parent.fiscalYear", ctx("Root"))).toEqual(["noParent"]);
    expect(reasons("parent.x", ctx("Island"))).toEqual(["noParent"]);
  });

  test("予約語 parent の単独使用・連続使用は S07", () => {
    expect(reasons("parent")).toEqual(["syntax"]);
    expect(reasons("parent.parent.name", ctx("Device"))).toEqual(["syntax"]);
  });
});

describe("目的ごとの参照範囲", () => {
  test("labelExpr と type: none はノードを文脈としない（root と、ノードを文脈としない関数だけ）", () => {
    expect(typeOf('"FY" & root.fiscalYear & " 合計"', ctx("Site", "labelExpr"))).toBe("string");
    expect(typeOf("FORMAT(TODAY(), \"YYYY\")", ctx("none", "adhoc"))).toBe("string");
    expect(reasons("name", ctx("Site", "labelExpr"))).toEqual(["noNodeContext"]);
    expect(reasons("parent.name", ctx("none", "column"))).toEqual(["noNodeContext"]);
    expect(reasons("ID()", ctx("Site", "labelExpr"))).toEqual(["nodeFunctionNotAllowed"]);
    expect(reasons("OUTLINE()", ctx("none", "adhoc"))).toEqual(["nodeFunctionNotAllowed"]);
  });

  test("ノード関数は型の文脈では使え、ルートの文脈では使えない", () => {
    expect(typeOf("ID()")).toBe("string");
    expect(typeOf("DEPTH()", ctx("Device"))).toBe("number");
    expect(typeOf("DEPTH() > 1", ctx("Device", "filter"))).toBe("boolean");
    expect(typeOf("CREATED()")).toBe("datetime");
    expect(reasons("ID()", ctx("Root"))).toEqual(["nodeFunctionNotAllowed"]);
  });

  test("check・rollupWhere・filter・rule は結果が boolean（または BLANK）でなければならない", () => {
    for (const purpose of ["check", "rollupWhere", "filter", "rule"] as const) {
      expect(typeOf("flag", ctx("Site", purpose))).toBe("boolean");
      expect(typeOf("BLANK", ctx("Site", purpose))).toBe("blank");
      expect(reasons("qty", ctx("Site", purpose))).toEqual(["resultNotBoolean"]);
    }
  });

  test("formula・column・labelExpr・adhoc は結果型を問わない", () => {
    for (const purpose of ["formula", "column", "adhoc"] as const) expect(typeOf("qty", ctx("Site", purpose))).toBe("number");
    expect(typeOf("root.fiscalYear", ctx("Site", "labelExpr"))).toBe("number");
  });
});

describe("型の不整合", () => {
  test("論理の文脈は boolean だけ（暗黙の真偽値変換をしない）", () => {
    expect(typeOf("IF(flag, 1, 2)")).toBe("number");
    expect(typeOf("AND(flag, qty > 1, NOT(flag))")).toBe("boolean");
    expect(reasons("IF(qty, 1, 2)")).toEqual(["argumentType"]);
    expect(reasons("AND(flag, qty)")).toEqual(["argumentType"]);
    expect(reasons('NOT("a")')).toEqual(["argumentType"]);
  });

  test("IF の分岐・COALESCE・MIN / MAX は型がそろっていなければならない", () => {
    expect(typeOf("IF(flag, amount, amount)")).toBe("decimal");
    expect(typeOf("IF(flag, amount, qty)")).toBe("number");
    expect(typeOf("IF(flag, BLANK, start)")).toBe("date");
    expect(typeOf("COALESCE(name, kind, owner)")).toBe("string");
    expect(typeOf("MIN(start, end)")).toBe("date");
    expect(reasons('IF(flag, 1, "a")')).toEqual(["inconsistentTypes"]);
    expect(reasons("COALESCE(start, at)")).toEqual(["inconsistentTypes"]);
    expect(reasons("MIN(start, qty)")).toEqual(["inconsistentTypes"]);
  });

  test("算術：数値どうし、date ± 数値", () => {
    expect(typeOf("amount + amount")).toBe("decimal");
    expect(typeOf("amount - amount * amount")).toBe("decimal");
    expect(typeOf("amount + qty")).toBe("number");
    expect(typeOf("amount * 2")).toBe("number");
    expect(typeOf("-amount")).toBe("decimal");
    expect(typeOf("qty / BLANK")).toBe("number");
    expect(typeOf("BLANK + BLANK")).toBe("blank");
    expect(typeOf("start + 1")).toBe("date");
    expect(typeOf("1 + start")).toBe("date");
    expect(typeOf("start - qty")).toBe("date");
    expect(typeOf("start + BLANK")).toBe("date");
  });

  test("算術の不整合", () => {
    expect(reasons("start - start")).toEqual(["operandType"]);
    expect(reasons("1 - start")).toEqual(["operandType"]);
    expect(reasons("start * 2")).toEqual(["operandType"]);
    expect(reasons("at + 1")).toEqual(["operandType"]);
    expect(reasons('"a" + 1')).toEqual(["operandType"]);
    expect(reasons("flag + 1")).toEqual(["operandType"]);
    expect(reasons("-name")).toEqual(["operandType"]);
  });

  test("& は複数値以外を文字列として連結する", () => {
    expect(typeOf('name & "." & qty & flag & start')).toBe("string");
    expect(reasons('tags & "x"')).toEqual(["listNotAllowed"]);
  });

  test("比較：同じ型どうし（number と decimal は混ぜてよい）", () => {
    expect(typeOf("amount = qty")).toBe("boolean");
    expect(typeOf('name < "b"')).toBe("boolean");
    expect(typeOf('kind = "x"')).toBe("boolean"); // 単一の enum は value の string
    expect(typeOf("owner = ID()")).toBe("boolean"); // 単一の ref は id の string
    expect(typeOf("flag = TRUE")).toBe("boolean");
    expect(typeOf("start >= BLANK")).toBe("boolean");
    expect(typeOf("at < NOW()")).toBe("boolean");
  });

  test("比較の不整合（date と datetime の混在、boolean の大小、型違い）", () => {
    expect(reasons("start < at")).toEqual(["mixedDateDatetime"]);
    expect(reasons("start = NOW()")).toEqual(["mixedDateDatetime"]);
    expect(reasons("flag < flag")).toEqual(["operandType"]);
    expect(reasons("name = qty")).toEqual(["operandType"]);
    expect(reasons("start = 1")).toEqual(["operandType"]);
  });
});

describe("複数値と doc", () => {
  test("multiple の enum / ref は ISBLANK・COALESCE の引数にだけ置ける", () => {
    expect(typeOf("ISBLANK(tags)")).toBe("boolean");
    expect(typeOf("ISBLANK(COALESCE(tags, tags))")).toBe("boolean");
    expect(reasons("tags")).toEqual(["listNotAllowed"]);
    expect(reasons("COALESCE(tags, tags)")).toEqual(["listNotAllowed"]);
    expect(reasons("LEN(tags)")).toEqual(["listNotAllowed"]);
    expect(reasons('tags = "a"')).toEqual(["listNotAllowed"]);
    expect(reasons("IF(flag, tags, tags)")).toEqual(["listNotAllowed", "listNotAllowed"]);
  });

  test("doc は参照できない", () => {
    expect(reasons("notes")).toEqual(["docReference"]);
    expect(reasons("ISBLANK(notes)")).toEqual(["docReference"]);
    expect(reasons("root.rootNote")).toEqual(["docReference"]);
  });
});

describe("関数", () => {
  test("§10.3 の関数がすべて表にある", () => {
    expect([...FUNCTIONS.keys()]).toEqual(
      [
        "IF", "AND", "OR", "NOT", "ISBLANK", "COALESCE",
        "ROUND", "ABS", "MIN", "MAX", "MOD",
        "LEN", "LEFT", "RIGHT", "UPPER", "LOWER", "TRIM", "REGEXMATCH",
        "TODAY", "NOW", "DATE", "DAYS", "FORMAT", "FISCAL_YEAR", "FISCAL_QUARTER",
        "CIDR_CONTAINS", "IS_IPV4", "IS_IPV6",
        "ID", "DEPTH", "OUTLINE", "CREATED", "UPDATED", "CREATED_BY", "UPDATED_BY",
      ].sort(),
    );
  });

  test("未知の関数", () => {
    expect(reasons("FOO(1)")).toEqual(["unknownFunction"]);
    expect(reasons("SUM(qty)")).toEqual(["unknownFunction"]);
    expect(reasons("FOO(nope)")).toEqual(["unknownField", "unknownFunction"]);
  });

  test("引数の個数", () => {
    expect(reasons("ROUND(qty)")).toEqual(["arity"]);
    expect(reasons("TODAY(1)")).toEqual(["arity"]);
    expect(reasons("AND()")).toEqual(["arity"]);
    expect(reasons("MIN()")).toEqual(["arity"]);
    expect(reasons("COALESCE(qty)")).toEqual(["arity"]);
    expect(reasons("IF(flag, 1)")).toEqual(["arity"]);
    expect(typeOf("COALESCE(qty, 0, 1)")).toBe("number");
    expect(typeOf("OR(flag)")).toBe("boolean");
  });

  test("引数の型と結果型", () => {
    expect(typeOf("ROUND(amount, 2)")).toBe("decimal");
    expect(typeOf("ROUND(qty, amount)")).toBe("number");
    expect(typeOf("ABS(amount)")).toBe("decimal");
    expect(typeOf("MOD(qty, amount)")).toBe("number");
    expect(typeOf("LEFT(name, 2)")).toBe("string");
    expect(typeOf("LEN(kind)")).toBe("number");
    expect(typeOf('REGEXMATCH(name, "^a")')).toBe("boolean");
    expect(typeOf("DATE(2026, 1, 31)")).toBe("date");
    expect(typeOf("DAYS(end, start) + 1")).toBe("number");
    expect(typeOf('FORMAT(start, "YYYY")')).toBe("string");
    expect(typeOf('FORMAT(at, "HH:mm")')).toBe("string");
    expect(typeOf('FORMAT(root.currentMonth, "M月")')).toBe("string");
    expect(typeOf("FISCAL_YEAR(start)")).toBe("number");
    expect(typeOf("CIDR_CONTAINS(domain, name)")).toBe("boolean");
    expect(typeOf("ROUND(BLANK, 2)")).toBe("blank");

    expect(reasons("MAX(name)")).toEqual(["argumentType"]);
    expect(reasons("DAYS(at, start)")).toEqual(["argumentType"]);
    expect(reasons('FORMAT(qty, "x")')).toEqual(["argumentType"]);
    expect(reasons("LEFT(name, flag)")).toEqual(["argumentType"]);
    expect(reasons("UPPER(qty)")).toEqual(["argumentType"]);
    expect(reasons("FISCAL_YEAR(at)")).toEqual(["argumentType"]);
  });

  test("引数の型の誤りは何番目の引数かを持つ", () => {
    const r = checkExpression(model, "LEFT(name, flag)", ctx("Site"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.detail).toMatchObject({ reason: "argumentType", name: "LEFT", index: 1, expected: "numeric", actual: "boolean", position: 11, end: 15 });
  });
});

describe("連鎖の抑止", () => {
  test("誤りを含む部分式からは、それ以上の誤りを出さない", () => {
    expect(reasons("nope + 1")).toEqual(["unknownField"]);
    expect(reasons("IF(nope, 1, 2) * 3")).toEqual(["unknownField"]);
    expect(reasons("LEN(FOO())")).toEqual(["unknownFunction"]);
    expect(reasons("nope", ctx("Site", "check"))).toEqual(["unknownField"]); // resultNotBoolean は出さない
  });

  test("独立した誤りはすべて出す", () => {
    expect(reasons("IF(nope, FOO(), root.nope)")).toEqual(["unknownField", "unknownFunction", "unknownField"]);
  });
});

describe("ExprInfo", () => {
  test("参照と関数は重複を除き、コードポイント順に並べる", () => {
    const info = ok("IF(ISBLANK(parent.fiscalYear), root.fiscalYear, qty + qty + amount)");
    expect(info).toEqual({
      resultType: "number",
      references: { self: ["amount", "qty"], parent: ["fiscalYear"], root: ["fiscalYear"] },
      functions: ["IF", "ISBLANK"],
    });
  });

  test("BLANK だけの式の結果型は blank", () => {
    expect(ok("BLANK")).toEqual({ resultType: "blank", references: { self: [], parent: [], root: [] }, functions: [] });
  });
});

describe("サンプルの View の式", () => {
  const exampleFiles = import.meta.glob<string>("../../../examples/*/schema.json", { query: "?raw", import: "default", eager: true });
  const load = (name: string): SchemaModel => {
    const text = exampleFiles[`../../../examples/${name}/schema.json`];
    const m = text === undefined ? undefined : loadSchema(text).model;
    if (m === undefined) throw new Error(`サンプルが読めない: ${name}`);
    return m;
  };

  // [サンプル, 文脈の型, 目的, 式]
  const cases: [string, string, ExprContext["purpose"], string][] = [
    ["budget", "Entry", "labelExpr", '"FY" & root.fiscalYear & " 合計"'],
    ["budget", "Entry", "rule", "amount < 0"],
    ["budget", "Entry", "rule", "AND(period <= root.currentMonth, ISBLANK(amount))"],
    ["param-sheet", "Interface", "rule", "NOT(enabled)"],
    ["param-sheet", "Interface", "rule", 'AND(mode = "access", vlanCount > 1)'],
    ["param-sheet", "System", "rule", "NOT(ISBLANK(ntp))"],
    ["param-sheet", "Interface", "filter", 'mode = "trunk"'],
    ["wbs", "Task", "column", "effort * (100 - progress) / 100"],
    ["wbs", "Task", "rule", "progress >= 100"],
    ["wbs", "Task", "rule", "end < start"],
    ["wbs", "Task", "rule", "AND(end < TODAY(), progress < 100)"],
  ];

  test.each(cases)("%s / %s / %s：%s", (name, type, purpose, text) => {
    const r = checkExpression(load(name), text, { type, purpose });
    expect(r.ok ? [] : r.errors.map((e) => e.message)).toEqual([]);
  });
});

describe("REGEXMATCH と正規表現の制約（X-06、本体仕様 §10.2）", () => {
  /** 失敗した式の最初の誤りの detail。 */
  function detail(text: string): Record<string, unknown> | undefined {
    const r = checkExpression(model, text, ctx("Site"));
    if (r.ok) throw new Error(`${text}: 誤りにならなかった`);
    return r.errors[0]?.detail;
  }

  test("flags は省略でき、3 個までなら引数の個数の誤りにならない", () => {
    expect(typeOf('REGEXMATCH(name, "^a")')).toBe("boolean");
    expect(typeOf('REGEXMATCH(name, "^a", "iu")')).toBe("boolean");
    expect(typeOf('REGEXMATCH(name, "^a", "")')).toBe("boolean");
    expect(reasons("REGEXMATCH(name)")).toEqual(["arity"]);
    expect(reasons('REGEXMATCH(name, "a", "i", "s")')).toEqual(["arity"]);
    expect(detail("REGEXMATCH(name)")).toMatchObject({ reason: "arity", min: 2, max: 3, count: 1 });
    expect(reasons('REGEXMATCH(name, "a", 1)')).toEqual(["argumentType"]);
  });

  test("リテラルのパターンが制約に違反すると S07（reason: regex）", () => {
    expect(reasons('REGEXMATCH(name, "(a+)+$")')).toEqual(["regex"]);
    expect(reasons('REGEXMATCH(name, "(.*a){20}")')).toEqual(["regex"]);
    expect(reasons('REGEXMATCH(name, "(")')).toEqual(["regex"]);
    expect(reasons('REGEXMATCH(name, "(?i:a)")')).toEqual(["regex"]);
    expect(reasons(`REGEXMATCH(name, "${"a".repeat(513)}")`)).toEqual(["regex"]);
    expect(reasons('REGEXMATCH(name, ("(a*)*"))')).toEqual(["regex"]);
  });

  test("診断の位置はパターンのリテラル、パターン内の位置は patternPosition", () => {
    const r = checkExpression(model, 'REGEXMATCH(name, "(a+)+")', ctx("Site"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({
      code: "S07",
      detail: { reason: "regex", regex: "nestedQuantifier", name: "REGEXMATCH", index: 1, position: 17, end: 24, patternPosition: 4, patternEnd: 5 },
    });
  });

  test("リテラルの flags が不正なら flags のリテラルの位置で S07", () => {
    expect(detail('REGEXMATCH(name, "a", "g")')).toMatchObject({ reason: "regex", regex: "flags", index: 2, position: 22, end: 25 });
    expect(detail('REGEXMATCH(name, "a", "ii")')).toMatchObject({ reason: "regex", regex: "flags" });
    // パターンがリテラルでなくても flags は検査する。
    expect(detail('REGEXMATCH(name, domain, "m")')).toMatchObject({ reason: "regex", regex: "flags" });
  });

  test("flags によって構文の可否が変わる", () => {
    // u なしでは Annex B により `{` はただの文字。u 付きでは構文エラー。
    expect(typeOf('REGEXMATCH(name, "a{")')).toBe("boolean");
    expect(detail('REGEXMATCH(name, "a{", "u")')).toMatchObject({ reason: "regex", regex: "syntax" });
    expect(typeOf('REGEXMATCH(name, "\\p{Script=Katakana}+", "u")')).toBe("boolean");
  });

  test("リテラルでないパターン・flags は parseExpr では検査しない（評価時に検査する）", () => {
    expect(typeOf("REGEXMATCH(name, domain)")).toBe("boolean");
    expect(typeOf('REGEXMATCH(name, domain & "+")')).toBe("boolean");
    expect(typeOf("REGEXMATCH(name, BLANK)")).toBe("boolean");
    // flags がリテラルでなければフラグなしとして検査する。
    expect(typeOf('REGEXMATCH(name, "a{", domain)')).toBe("boolean");
    expect(reasons('REGEXMATCH(name, "(a+)+", domain)')).toEqual(["regex"]);
  });

  test("制約を満たすパターンは通る", () => {
    for (const p of ["^a", "(\\d{3}-)+", "(ab)+", "(a+)?", "a+b*", "[(]+", "(?<n>a)\\k<n>", "^(Gi|Te)[0-9]+/[0-9]+(/[0-9]+)?$"]) {
      expect(typeOf(`REGEXMATCH(name, "${p}")`)).toBe("boolean");
    }
  });

  test("誤りのある引数があると正規表現は検査しない（連鎖抑止）", () => {
    expect(reasons('REGEXMATCH(nope, "(a+)+")')).toEqual(["unknownField"]);
  });
});
