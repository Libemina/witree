// 式の評価器（本体仕様 §10、エンジン API 仕様 §9 の評価時の制限 E20、X-07）。
//
// 型検査（expr/check.ts）を通った構文木をたどって値を求める。参照の値は呼び出し側が `refs` で渡す。
//
// 評価時の制限（E20）：
//  - 演算ステップ数：評価した構文木のノード（リテラル・参照・括弧・演算・関数呼び出し）1 つを 1 ステップと数える。
//    式の評価 1 回ごとに数え、参照先の計算フィールドの評価は含めない（メモ化の順序で結果が変わらないように）。
//    rollup の where は対象ノード 1 件の評価ごとに数え、合算しない（eval/rollup.ts）。複数の評価で合算したいときは、
//    同じ計量器（StepMeter）を `meter` で渡す。
//  - 文字列の結果長：演算子 `&` と、文字列を返す関数の結果の長さ（UTF-16 コード単位）。参照した値やリテラルは対象外。
//  - 正規表現：リテラルでないパターン・フラグが制約に違反した（関数ライブラリが LIMIT_EXCEEDED を返す）。
// いずれかを超えたら評価を打ち切り、`{ ok: false, limit }` を返す。呼び出し側は結果を空として E20 を付ける。
//
// IF・AND・OR・COALESCE は必要な引数だけを評価する（IF は条件と選ばれた側、AND / OR は決定的な値が出るまで、
// COALESCE は最初の空でない値まで）。結果は全引数を評価した場合と同じで、評価しなかった引数では E20 も起きない。
import type { CallNode, ExprNode } from "../expr/ast.ts";
import type { ExprType } from "../expr/functions.ts";
import { EXPR_LIMITS } from "../expr/limits.ts";
import { callFunction, LIMIT_EXCEEDED, type FunctionEnv } from "./functions.ts";
import { binary, negate } from "./operators.ts";
import { coerceTo, num, str, bool, type RtValue } from "./value.ts";

/** E20 の理由。 */
export type LimitReason = "steps" | "stringLength" | "regex";

/** 評価時の制限（エンジン API 仕様 §9 の `ExprLimits` のうち評価に使うもの）。テストでは小さい値に差し替える。 */
export interface EvalLimits {
  readonly maxSteps: number;
  readonly maxStringLength: number;
}

export const EVAL_LIMITS: EvalLimits = { maxSteps: EXPR_LIMITS.maxSteps, maxStringLength: EXPR_LIMITS.maxStringLength };

/** 演算ステップの計量器。 */
export interface StepMeter {
  /** 使ったステップ数。 */
  readonly used: number;
  /** `count` ステップ使う。上限を超えたら false（以後も false）。 */
  step(count?: number): boolean;
}

export function createStepMeter(maxSteps: number): StepMeter {
  let used = 0;
  return {
    get used() {
      return used;
    },
    step(count = 1) {
      used += count;
      return used <= maxSteps;
    },
  };
}

/** 参照の値。フィールドは型検査で解決済み。値が無ければ null（空）。 */
export interface ExprRefs {
  self(field: string): RtValue;
  parent(field: string): RtValue;
  root(field: string): RtValue;
}

export interface ExprEvalEnv extends FunctionEnv {
  readonly refs: ExprRefs;
  /** 関数呼び出しの静的な結果型（ExprCheckResult.callTypes）。無ければ IF・COALESCE の型をそろえない。 */
  readonly callTypes?: ReadonlyMap<CallNode, ExprType>;
  /** 既定は EVAL_LIMITS。 */
  readonly limits?: EvalLimits;
  /** 外から渡せば複数の評価で合算する。無ければこの評価だけの計量器を作る。 */
  readonly meter?: StepMeter;
}

export type ExprEvalOutcome = { readonly ok: true; readonly value: RtValue } | { readonly ok: false; readonly limit: LimitReason };

/** 打ち切りを評価の途中から最上位へ伝えるための例外。外には出さない。 */
class Abort extends Error {
  readonly reason: LimitReason;
  constructor(reason: LimitReason) {
    super(reason);
    this.reason = reason;
  }
}

/** 構文木を評価する。 */
export function evaluateAst(ast: ExprNode, env: ExprEvalEnv): ExprEvalOutcome {
  const limits = env.limits ?? EVAL_LIMITS;
  const meter = env.meter ?? createStepMeter(limits.maxSteps);
  const run = new Run(env, limits, meter);
  try {
    return { ok: true, value: run.eval(ast) };
  } catch (e) {
    if (e instanceof Abort) return { ok: false, limit: e.reason };
    throw e;
  }
}

class Run {
  private readonly env: ExprEvalEnv;
  private readonly limits: EvalLimits;
  private readonly meter: StepMeter;

  constructor(env: ExprEvalEnv, limits: EvalLimits, meter: StepMeter) {
    this.env = env;
    this.limits = limits;
    this.meter = meter;
  }

  eval(node: ExprNode): RtValue {
    if (!this.meter.step()) throw new Abort("steps");
    switch (node.kind) {
      case "number":
        return num(node.value);
      case "string":
        return str(node.value);
      case "boolean":
        return bool(node.value);
      case "blank":
        return null;
      case "paren":
        return this.eval(node.inner);
      case "ref":
        return this.env.refs[node.scope](node.field);
      case "neg":
        return negate(this.eval(node.operand));
      case "binary": {
        const l = this.eval(node.left);
        const r = this.eval(node.right);
        const v = binary(node.op, l, r, this.env);
        return node.op === "&" ? this.checkString(v) : v;
      }
      case "call":
        return this.call(node);
    }
  }

  private checkString(v: RtValue): RtValue {
    if (v?.type === "string" && v.value.length > this.limits.maxStringLength) throw new Abort("stringLength");
    return v;
  }

  private call(node: CallNode): RtValue {
    const resultType = this.env.callTypes?.get(node);
    const args = node.args;
    switch (node.name) {
      case "IF": {
        const [c, t, f] = args;
        if (c === undefined) return null;
        const cond = this.eval(c);
        if (cond?.type !== "boolean") return null;
        const branch = cond.value ? t : f;
        return branch === undefined ? null : coerceTo(this.eval(branch), resultType);
      }
      case "AND":
      case "OR": {
        const decisive = node.name === "OR";
        const values: RtValue[] = [];
        for (const a of args) {
          const v = this.eval(a);
          if (v?.type === "boolean" && v.value === decisive) return bool(decisive);
          values.push(v);
        }
        return this.result(callFunction(node.name, values, this.env, resultType));
      }
      case "COALESCE": {
        for (const a of args) {
          const v = this.eval(a);
          if (v !== null && !(v.type === "list" && v.value.length === 0)) return coerceTo(v, resultType);
        }
        return null;
      }
      default: {
        const values = args.map((a) => this.eval(a));
        return this.result(callFunction(node.name, values, this.env, resultType));
      }
    }
  }

  private result(r: ReturnType<typeof callFunction>): RtValue {
    if (r === LIMIT_EXCEEDED) throw new Abort("regex");
    return this.checkString(r);
  }
}
