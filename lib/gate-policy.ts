/**
 * 门闸 PoW 难度的自适应策略（纯函数，不读 env、不碰网络）。
 *
 * 背景：`lib/scrape-gate.ts` 的 PoW 难度原先固定为 `POW_DIFFICULTY = 4`
 * （sha256(seedNonce + ":" + counter) 的 hex 前 4 位为 0，均值 65 536 次哈希，
 * 浏览器约 100ms）。所有 IP 桶共用同一难度，违规多的桶和干净桶没有区别。
 *
 * 本模块把「难度选择」拆成可离线仿真的策略层：
 *  - 动作空间只有两档：4（基线）与 5（约 1.6s，16 倍成本）。不降到 4 以下（不削弱
 *    现有基线），不上 6（25s 对真人是不可接受的等待）。
 *  - 成本由客户端（浏览器或爬虫）承担，服务器省下的是请求数与带宽；奖励里扣掉
 *    0.2 的升档成本，避免策略一味把难度拉满。
 *  - 每个 IP 桶维护两臂的 Beta 后验（Thompson 采样）。先验偏向基线 4；只有该桶在
 *    4 档反复失败（判为 PoW 失败 → 记违规，也可能是真人设备极慢）才可能升到 5。
 *  - 护栏：持有有效 gate 的桶不再升档；10 分钟窗口内违规 ≥2 的桶直接 5（明确异常）；
 *    升档后 1 小时内不再因 bandit 采样升档，防止在线抖动。
 *
 * 模式（env `GATE_POLICY_MODE`，在 `lib/gate-policy-store.ts` 解析）：
 *  - `shadow`（默认）：线上难度保持 4，只在后台记录「策略会推荐什么」，零行为变化。
 *  - `adaptive`：按策略返回难度，由 `/api/gate/issue` 在签发 seed 时把难度绑定到 nonce。
 *  - `off`：完全不运行策略层。
 */

export const GATE_BASELINE_DIFFICULTY = 4;
export const GATE_MIN_DIFFICULTY = 4;
export const GATE_MAX_DIFFICULTY = 5;
/** 同一桶两次升档之间的最短间隔；也用于抑制「先升后降再升」的在线抖动 */
export const GATE_UPGRADE_COOLDOWN_MS = 60 * 60 * 1000;
/** 违规计数达到该值直接升档（与 lib/honeypot.ts 的 10 分钟窗口、4 次封禁阈值对齐） */
export const GATE_VIOLATION_ESCALATE = 2;

export type GatePolicyMode = "off" | "shadow" | "adaptive";
export type GateDifficulty = 4 | 5;
export type Rng = () => number;

export type GateFeatures = {
  /** 请求已带有效 dr_gate（不应再被挑战） */
  hasGate: boolean;
  /** UA 命中爬虫启发式 */
  botUa: boolean;
  /** 当前 10 分钟窗口内 `dr:viol:<ip>` 计数 */
  violations: number;
};

/** 每臂 [alpha, beta]，alpha/beta 可为小数（奖励做了连续化） */
export type GateArmState = {
  arms: Record<string, [number, number]>;
  /** 上次升到 5 档的时间戳（ms）；0 表示从未升档 */
  raisedAt: number;
};

export type GateDecision = {
  difficulty: GateDifficulty;
  reason: "gate" | "violations" | "bandit" | "cooldown";
};

/** 各臂的单位奖励折扣：升到 5 档意味着真人多付约 1.5s，按 0.2 折损奖励 */
export const GATE_ARM_COST: Record<GateDifficulty, number> = { 4: 0, 5: 0.2 };
/** 先验：基线 4 可信（Beta(6,1) 均值约 0.86），5 档中性（Beta(1,1) 需证据才上位） */
export const GATE_ARM_PRIOR: Record<GateDifficulty, [number, number]> = {
  4: [6, 1],
  5: [1, 1],
};

export function parseGatePolicyMode(raw: string | null | undefined): GatePolicyMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "off" || v === "adaptive") return v;
  // 空值或无法识别的值都按最安全的 shadow 处理（只记录不改行为）
  return "shadow";
}

export function emptyGateArmState(): GateArmState {
  return {
    arms: {
      "4": [...GATE_ARM_PRIOR[4]] as [number, number],
      "5": [...GATE_ARM_PRIOR[5]] as [number, number],
    },
    raisedAt: 0,
  };
}

/** 把 Redis 里读到的 JSON / 对象归一化成合法的臂状态；任何异常退回先验。 */
export function parseGateArmState(raw: unknown): GateArmState {
  const base = emptyGateArmState();
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return base;
    }
  }
  if (!obj || typeof obj !== "object") return base;
  const src = obj as { arms?: unknown; raisedAt?: unknown };
  const out = emptyGateArmState();
  if (src.arms && typeof src.arms === "object") {
    for (const key of ["4", "5"] as const) {
      const pair = (src.arms as Record<string, unknown>)[key];
      if (Array.isArray(pair) && pair.length === 2) {
        const a = Number(pair[0]);
        const b = Number(pair[1]);
        if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) {
          out.arms[key] = [a, b];
        }
      }
    }
  }
  const raisedAt = Number(src.raisedAt);
  if (Number.isFinite(raisedAt) && raisedAt > 0) out.raisedAt = raisedAt;
  return out;
}

function armOf(state: GateArmState, d: GateDifficulty): [number, number] {
  const pair = state.arms[String(d)];
  if (Array.isArray(pair) && pair.length === 2 && Number.isFinite(pair[0]) && Number.isFinite(pair[1])) {
    return pair;
  }
  return [...GATE_ARM_PRIOR[d]] as [number, number];
}

/** Box-Muller 标准正态（rng 需返回 [0,1)） */
function sampleStandardNormal(rng: Rng): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Marsaglia-Tsang Gamma(shape, 1)；shape < 1 时用 boost 公式 */
export function sampleGamma(shape: number, rng: Rng): number {
  if (!(shape > 0)) return 0;
  if (shape < 1) {
    return sampleGamma(shape + 1, rng) * Math.pow(rng(), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x = 0;
    let v = 0;
    do {
      x = sampleStandardNormal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

export function sampleBeta(alpha: number, beta: number, rng: Rng): number {
  const a = Math.max(0.01, alpha);
  const b = Math.max(0.01, beta);
  const x = sampleGamma(a, rng);
  const y = sampleGamma(b, rng);
  const sum = x + y;
  return sum > 0 ? x / sum : 0.5;
}

/**
 * 选难度。rng 显式传入，测试可复现。
 * 顺序：有效 gate → 不升档；违规 ≥2 → 直接 5；否则 Thompson 采样（扣成本）；
 * 若采样选中 5 但处于升档冷却期 → 退回 4。
 */
export function recommendGateDifficulty(
  features: GateFeatures,
  state: GateArmState,
  nowMs: number,
  rng: Rng
): GateDecision {
  if (features.hasGate) return { difficulty: 4, reason: "gate" };
  if (features.violations >= GATE_VIOLATION_ESCALATE) return { difficulty: 5, reason: "violations" };

  let best: GateDifficulty = 4;
  let bestValue = Number.NEGATIVE_INFINITY;
  for (const d of [4, 5] as const) {
    const [alpha, beta] = armOf(state, d);
    const value = sampleBeta(alpha, beta, rng) - GATE_ARM_COST[d];
    if (value > bestValue) {
      bestValue = value;
      best = d;
    }
  }
  if (best === 5 && state.raisedAt > 0 && nowMs - state.raisedAt < GATE_UPGRADE_COOLDOWN_MS) {
    return { difficulty: 4, reason: "cooldown" };
  }
  return { difficulty: best, reason: "bandit" };
}

/**
 * 用一次真实结果更新臂后验。
 * success=true：发证成功，奖励 = 1 - 该档成本；success=false：PoW 校验失败，奖励 0。
 * 选到 5 档即记 raisedAt（进入一小时冷却）。
 */
export function applyGateOutcome(
  state: GateArmState,
  difficulty: number,
  success: boolean,
  nowMs: number
): GateArmState {
  const d: GateDifficulty = difficulty >= GATE_MAX_DIFFICULTY ? 5 : 4;
  const [alpha, beta] = armOf(state, d);
  const reward = success ? 1 - GATE_ARM_COST[d] : 0;
  return {
    arms: {
      ...state.arms,
      [String(d)]: [alpha + reward, beta + (1 - reward)],
    },
    raisedAt: d === 5 ? Math.max(state.raisedAt, nowMs) : state.raisedAt,
  };
}

/** 难度对应的期望哈希次数（给文档与仿真用） */
export function expectedHashesForDifficulty(difficulty: number): number {
  return Math.pow(16, Math.max(0, Math.min(8, difficulty)));
}
