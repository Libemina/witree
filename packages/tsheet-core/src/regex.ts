// 正規表現の制約（本体仕様 §10.2「正規表現の制約」、エンジン API 仕様 §9、X-06）。
//
// フィールドの `pattern`（S15）と REGEXMATCH のパターン（S07 / 評価時の E20）が共通に使う。
// 検査の順序は、実行環境による結果の差が出ないように決めてある：
//   1. 長さ（UTF-16 コード単位で 512 以下）
//   2. フラグ（i / s / u のみ、重複不可）
//   3. 自前の走査：ES2022 より後の構文（修飾子 `(?i:…)`、名前付きグループの重複）を先に見つける。
//      新しいエンジンは受け付け、古いエンジンは構文エラーにするので、RegExp に渡す前に判定する。
//   4. RegExp による構文の確認（エラーメッセージは実行環境ごとに異なるので使わない）
//   5. ネストした量指定子（3 の走査の結果）
//
// ネストした量指定子：上限が 2 以上の量指定子の対象の中に、下限と上限が異なる量指定子があるもの。
// `u` フラグなしでは Annex B に従い、量指定子にならない `{` はただの文字として読む。
//
// このモジュールは他のモジュールに依存しない。メタスキーマの検証（meta-runtime.ts）からも使うので、
// 契約の型（api.ts → engine/）を読み込まないようにしている。

/** パターンの長さの上限（UTF-16 コード単位。エンジン API 仕様 §9 の ExprLimits.maxRegexLength）。 */
export const MAX_REGEX_LENGTH = 512;

export type RegexProblemReason = "tooLong" | "flags" | "syntax" | "unsupportedSyntax" | "nestedQuantifier";

export interface RegexProblem {
  readonly reason: RegexProblemReason;
  readonly message: string;
  /** パターン内の位置（UTF-16 コード単位。`end` は排他的）。位置を特定できない誤りには無い。 */
  readonly position?: number;
  readonly end?: number;
}

/** 使用できるフラグ（本体仕様 §10.2）。 */
const ALLOWED_FLAGS = "isu";

/** フラグを検査する。問題がなければ undefined。 */
export function checkRegexFlags(flags: string): RegexProblem | undefined {
  const seen = new Set<string>();
  for (let i = 0; i < flags.length; i++) {
    const c = flags.charAt(i);
    if (!ALLOWED_FLAGS.includes(c)) {
      return { reason: "flags", message: `正規表現のフラグ "${c}" は使えません（i・s・u のみ）`, position: i, end: i + 1 };
    }
    if (seen.has(c)) return { reason: "flags", message: `正規表現のフラグ "${c}" が重複しています`, position: i, end: i + 1 };
    seen.add(c);
  }
  return undefined;
}

/**
 * パターンが正規表現の制約を満たすか検査する。問題がなければ undefined。
 * `flags` は検査済みでなくてよい（先に `checkRegexFlags` と同じ検査をする）。
 */
export function checkRegex(pattern: string, flags = ""): RegexProblem | undefined {
  const max = MAX_REGEX_LENGTH;
  if (pattern.length > max) {
    return { reason: "tooLong", message: `正規表現が長すぎます（${String(pattern.length)} 文字。上限は ${String(max)} 文字）` };
  }
  const flagProblem = checkRegexFlags(flags);
  if (flagProblem !== undefined) {
    // フラグの誤りの位置はパターンではなくフラグの文字列の中なので、位置は付けない。
    return { reason: "flags", message: flagProblem.message };
  }
  return checkSyntax(pattern, flags);
}

/** 長さとフラグを除いた検査（上の 3〜5）。`flags` は検査済みであること。 */
function checkSyntax(pattern: string, flags: string): RegexProblem | undefined {
  const scanned = new Scanner(pattern, flags.includes("u")).scan();
  if (scanned !== undefined && scanned.reason !== "nestedQuantifier") return scanned;
  try {
    new RegExp(pattern, flags);
  } catch {
    return SYNTAX;
  }
  return scanned;
}

/**
 * 構文エラーでないか（長さ・フラグ・ES2022 より後の構文・ネストした量指定子は問わない）。
 * メタスキーマの `format: "regex"`（meta-runtime.ts）が使う。ES2022 より後の構文を RegExp に渡さずに
 * 判定するので、実行環境が新しい構文に対応しているかどうかで結果が変わらない。
 */
export function isRegexSyntaxValid(pattern: string, flags = ""): boolean {
  return checkRegexFlags(flags) === undefined && checkSyntax(pattern, flags)?.reason !== "syntax";
}

/** `compileRegex` の一致のしかた。`full` は全体一致（`^(?:…)$`）、`partial` は部分一致。 */
export type RegexMode = "full" | "partial";

const CACHE_LIMIT = 256;
const cache = new Map<string, RegExp | undefined>();

/**
 * 制約を満たすパターンをコンパイルする。制約に違反していれば undefined。
 * 同じパターンは使い回す（RegExp は lastIndex 以外の状態を持たず、g / y を許さないので test は副作用を持たない）。
 */
export function compileRegex(pattern: string, flags: string, mode: RegexMode): RegExp | undefined {
  const key = `${mode}\u0000${flags}\u0000${pattern}`;
  if (cache.has(key)) return cache.get(key);
  const re = checkRegex(pattern, flags) === undefined ? new RegExp(mode === "full" ? `^(?:${pattern})$` : pattern, flags) : undefined;
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, re);
  return re;
}

/** 量指定子。`max` が Infinity なら上限なし。 */
interface Quantifier {
  readonly min: number;
  readonly max: number;
  readonly start: number;
  readonly end: number;
}

/** 走査を打ち切るための例外。 */
class SyntaxProblem extends Error {
  readonly problem: RegexProblem;
  constructor(problem: RegexProblem) {
    super(problem.message);
    this.problem = problem;
  }
}

const SYNTAX: RegexProblem = { reason: "syntax", message: "正規表現の構文が正しくありません" };

function isDigit(c: string | undefined): boolean {
  return c !== undefined && c >= "0" && c <= "9";
}

function isHex(c: string | undefined): boolean {
  return c !== undefined && ((c >= "0" && c <= "9") || (c >= "a" && c <= "f") || (c >= "A" && c <= "F"));
}

/**
 * パターンを構文に沿って走査する。構文の細部の正しさは RegExp に任せ、ここでは
 * グループの入れ子・量指定子・名前付きグループの名前・修飾子だけを読む。
 */
class Scanner {
  private i = 0;
  private readonly names = new Set<string>();
  private nested: RegexProblem | undefined;
  private readonly src: string;
  private readonly unicode: boolean;

  constructor(src: string, unicode: boolean) {
    this.src = src;
    this.unicode = unicode;
  }

  /** ES2022 より後の構文・構文の誤り・ネストした量指定子（最初の 1 つ）を返す。 */
  scan(): RegexProblem | undefined {
    try {
      this.disjunction();
      if (this.i < this.src.length) throw new SyntaxProblem(SYNTAX); // 対応しない `)`
    } catch (e) {
      if (e instanceof SyntaxProblem) return e.problem;
      throw e;
    }
    return this.nested;
  }

  private peek(offset = 0): string | undefined {
    return this.src[this.i + offset];
  }

  /** 選択（`|` 区切り）。中に下限と上限が異なる量指定子があれば true。 */
  private disjunction(): boolean {
    let variable = false;
    for (;;) {
      if (this.alternative()) variable = true;
      if (this.peek() !== "|") return variable;
      this.i++;
    }
  }

  private alternative(): boolean {
    let variable = false;
    for (;;) {
      const c = this.peek();
      if (c === undefined || c === "|" || c === ")") return variable;
      if (this.term()) variable = true;
    }
  }

  /** 項（アトムと、続く量指定子）。 */
  private term(): boolean {
    const c = this.peek();
    if (c === "*" || c === "+" || c === "?") throw new SyntaxProblem(SYNTAX);
    if (c === "{") {
      // 量指定子として読める `{` は対象がないので誤り。読めなければ Annex B（u なし）ではただの文字。
      if (this.unicode || this.quantifierAt(this.i) !== undefined) throw new SyntaxProblem(SYNTAX);
    }
    const inner = this.atom();
    const q = this.quantifier();
    if (q === undefined) return inner;
    if (q.max >= 2 && inner && this.nested === undefined) {
      this.nested = {
        reason: "nestedQuantifier",
        message: `ネストした量指定子は使えません（"${this.src.slice(q.start, q.end)}" の対象の中に回数が一定でない量指定子があります）`,
        position: q.start,
        end: q.end,
      };
    }
    return inner || q.min !== q.max;
  }

  /** アトムを読み、その中に下限と上限が異なる量指定子があれば true を返す。 */
  private atom(): boolean {
    const c = this.peek();
    switch (c) {
      case "(":
        return this.group();
      case "[":
        this.characterClass();
        return false;
      case "\\":
        this.escape();
        return false;
      case "]":
      case "}":
        // Annex B（u なし）ではただの文字。
        if (this.unicode) throw new SyntaxProblem(SYNTAX);
        this.i++;
        return false;
      default:
        this.i++;
        return false;
    }
  }

  private group(): boolean {
    const start = this.i;
    this.i++; // (
    if (this.peek() === "?") {
      const k = this.peek(1);
      if (k === ":" || k === "=" || k === "!") {
        this.i += 2;
      } else if (k === "<" && (this.peek(2) === "=" || this.peek(2) === "!")) {
        this.i += 3;
      } else if (k === "<") {
        this.groupName(start);
      } else if (k !== undefined && (k === "-" || (k >= "a" && k <= "z") || (k >= "A" && k <= "Z"))) {
        const close = this.src.indexOf(":", this.i);
        throw new SyntaxProblem({
          reason: "unsupportedSyntax",
          message: "正規表現の修飾子（(?i:…) など）は使えません（ES2022 より後の構文）",
          position: start,
          end: close < 0 ? this.src.length : close + 1,
        });
      } else {
        throw new SyntaxProblem(SYNTAX);
      }
    }
    const variable = this.disjunction();
    if (this.peek() !== ")") throw new SyntaxProblem(SYNTAX);
    this.i++;
    return variable;
  }

  private groupName(groupStart: number): void {
    this.i += 2; // ?<
    const close = this.src.indexOf(">", this.i);
    if (close < 0) throw new SyntaxProblem(SYNTAX);
    const name = this.src.slice(this.i, close);
    if (this.names.has(name)) {
      throw new SyntaxProblem({
        reason: "unsupportedSyntax",
        message: `名前付きグループ "${name}" が重複しています（ES2022 より後の構文）`,
        position: groupStart,
        end: close + 1,
      });
    }
    this.names.add(name);
    this.i = close + 1;
  }

  private characterClass(): void {
    this.i++; // [
    for (;;) {
      const c = this.peek();
      if (c === undefined) throw new SyntaxProblem(SYNTAX);
      if (c === "]") {
        this.i++;
        return;
      }
      if (c === "\\") this.escape();
      else this.i++;
    }
  }

  private escape(): void {
    this.i++; // \
    const c = this.peek();
    if (c === undefined) throw new SyntaxProblem(SYNTAX);
    if (this.unicode && (c === "p" || c === "P" || c === "u") && this.peek(1) === "{") {
      const close = this.src.indexOf("}", this.i);
      if (close < 0) throw new SyntaxProblem(SYNTAX);
      this.i = close + 1;
      return;
    }
    if (c === "k" && this.peek(1) === "<") {
      const close = this.src.indexOf(">", this.i);
      // u なしで名前付きグループがなければ `\k` はただの文字（Annex B）。誤りなら RegExp が見つける。
      this.i = close < 0 ? this.i + 1 : close + 1;
      return;
    }
    if (c === "u" && isHex(this.peek(1)) && isHex(this.peek(2)) && isHex(this.peek(3)) && isHex(this.peek(4))) {
      this.i += 5;
      return;
    }
    if (c === "x" && isHex(this.peek(1)) && isHex(this.peek(2))) {
      this.i += 3;
      return;
    }
    this.i++;
  }

  /** `pos` から量指定子として読める `{n}` / `{n,}` / `{n,m}` を読む。読めなければ undefined。 */
  private quantifierAt(pos: number): { min: number; max: number; end: number } | undefined {
    let j = pos + 1;
    const digits = (): string => {
      const s = j;
      while (isDigit(this.src[j])) j++;
      return this.src.slice(s, j);
    };
    const a = digits();
    if (a === "") return undefined;
    let max = Number(a);
    if (this.src[j] === ",") {
      j++;
      const b = digits();
      max = b === "" ? Infinity : Number(b);
    }
    if (this.src[j] !== "}") return undefined;
    return { min: Number(a), max, end: j + 1 };
  }

  private quantifier(): Quantifier | undefined {
    const start = this.i;
    const c = this.peek();
    let min: number;
    let max: number;
    if (c === "*") [min, max] = [0, Infinity];
    else if (c === "+") [min, max] = [1, Infinity];
    else if (c === "?") [min, max] = [0, 1];
    else if (c === "{") {
      const q = this.quantifierAt(this.i);
      if (q === undefined) {
        if (this.unicode) throw new SyntaxProblem(SYNTAX);
        return undefined; // Annex B：次の項でただの文字として読む
      }
      [min, max] = [q.min, q.max];
      this.i = q.end - 1;
    } else return undefined;
    this.i++;
    if (this.peek() === "?") this.i++; // 最短一致
    return { min, max, start, end: this.i };
  }
}
