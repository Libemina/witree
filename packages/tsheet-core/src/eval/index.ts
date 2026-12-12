// 実効値の評価（本体仕様 §7・§8）。公開 API への組み込みは X-13 で行う。
export { createEvaluator, EMPTY, type Effective, type EffectiveSource, type Evaluator } from "./evaluator.ts";
export { createInstance, type Instance, type InstanceNode } from "./instance.ts";
