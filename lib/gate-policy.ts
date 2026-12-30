/**
 * 门闸影子推荐（博客侧只做观测，不改线上行为）。
 *
 * 第一版自适应难度在独立评审里暴露出两个上线前必须先解决的问题：
 *  - 浏览器端 `components/GateClient.tsx` 的 PoW 上限 500,000 次哈希只覆盖难度 4
 *    （期望 65,536 次）；难度 5 期望 1,048,576 次，50 万次仍未解出的理论概率约六成，不能据此推断真人误拦率。
 *  - 同 seed 并发 GET 会覆盖 nonce 难度绑定，400 无重试，失败还会计入违规。
 * 因此博客当前只以 `shadow` 模式采集「如果启用候选规则，会推荐什么」：
 *  - 难度始终返回 4，`GATE_POLICY_MODE=off` 时完全不运行；
 *  - 只记录特征和候选规则推荐，不绑定 nonce、不更新臂后验、不改 PoW 校验。
 * PowgateAgent 仅在独立 Python 函数中按日分析并提出建议，不参与实时放行。
 */

export type GatePolicyMode = "off" | "shadow";

export type GateFeatures = {
  /** 请求已带有效 dr_gate（不应再被挑战） */
  hasGate: boolean;
  /** 当前 10 分钟窗口内 `dr:viol:<ip>` 计数 */
  violations: number;
};

export type GateDecision = {
  difficulty: 4 | 5;
  reason: "gate" | "violations" | "baseline";
};

/** 违规计数达到该值推荐升档（与 lib/honeypot.ts 的 10 分钟窗口、4 次封禁阈值对齐） */
export const GATE_VIOLATION_ESCALATE = 2;

export function parseGatePolicyMode(raw: string | null | undefined): GatePolicyMode {
  return (raw ?? "").trim().toLowerCase() === "off" ? "off" : "shadow";
}

/**
 * 候选规则（影子观测用，不直接执行）：
 *  - 有效 gate → 4；
 *  - 10 分钟窗口违规 ≥2 → 5；
 *  - 其余 → 4。
 */
export function recommendShadowDifficulty(features: GateFeatures): GateDecision {
  if (features.hasGate) return { difficulty: 4, reason: "gate" };
  const violations = Number.isFinite(features.violations) ? features.violations : 0;
  if (violations >= GATE_VIOLATION_ESCALATE) return { difficulty: 5, reason: "violations" };
  return { difficulty: 4, reason: "baseline" };
}
