/**
 * 门闸难度策略的存储与执行适配（Upstash Redis + Next.js 运行时）。
 *
 * 设计边界：
 *  - 所有函数 **fail-open**：Redis 故障、配置缺失、JSON 异常都不抛出，调用方拿到的
 *    是 null / 基线难度。门闸是每个访客首访的必经路径，策略层不能成为单点故障。
 *  - 影子模式（默认）只写日志，不改变 `/api/gate/issue` 的返回值；日志通过
 *    `waitUntil` 在响应之后执行，不给访客增加等待。
 *  - 自适应模式（env `GATE_POLICY_MODE=adaptive`）才会读写 nonce 与臂后验。
 *
 * 键（均为 Upstash 前缀风格，与 `dr:gate:*`、`dr:viol:*` 并列）：
 *  - `dr:gatepolicy:shadow:<YYYY-MM-DD>`  hash：bucket → 推荐记录 JSON，TTL 14 天
 *  - `dr:gatepolicy:arms:<bucket>`        JSON GateArmState，TTL 7 天
 *  - `dr:gatepolicy:nonce:<nonce>`        该 seed nonce 绑定的难度（"4"|"5"），TTL 5 分钟
 */

import { Redis } from "@upstash/redis";
import {
  GATE_BASELINE_DIFFICULTY,
  GATE_MAX_DIFFICULTY,
  GATE_MIN_DIFFICULTY,
  applyGateOutcome,
  parseGateArmState,
  parseGatePolicyMode,
  recommendGateDifficulty,
  type GateArmState,
  type GateDecision,
  type GateFeatures,
  type GatePolicyMode,
} from "./gate-policy";

const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
const redis = url && token ? new Redis({ url, token }) : null;

const SHADOW_PREFIX = "dr:gatepolicy:shadow:";
const SHADOW_TTL_S = 14 * 24 * 60 * 60;
const ARMS_PREFIX = "dr:gatepolicy:arms:";
const ARMS_TTL_S = 7 * 24 * 60 * 60;
const NONCE_PREFIX = "dr:gatepolicy:nonce:";
const NONCE_TTL_S = 5 * 60;
const VIOL_PREFIX = "dr:viol:";

export function getGatePolicyMode(): GatePolicyMode {
  return parseGatePolicyMode(process.env.GATE_POLICY_MODE);
}

export function gatePolicyRedisConfigured(): boolean {
  return redis !== null;
}

export function shadowDayKey(nowMs: number = Date.now()): string {
  // 与 analytics 的按 UTC 日期分桶一致
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** 读取当前 10 分钟违规计数（与 lib/honeypot.ts 的 dr:viol:<ip> 同一键）。 */
export async function readViolationCount(clientIp: string): Promise<number> {
  if (!redis || !clientIp || clientIp === "unknown") return 0;
  try {
    const raw = await redis.get<string | number>(`${VIOL_PREFIX}${clientIp}`);
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function normalizeFeatures(features: GateFeatures): GateFeatures {
  return {
    hasGate: features.hasGate === true,
    botUa: features.botUa === true,
    violations: Number.isFinite(features.violations) ? Math.max(0, Math.floor(features.violations)) : 0,
  };
}

export type ShadowRecord = {
  v: 1;
  /** 策略推荐（4/5） */
  rec: number;
  reason: GateDecision["reason"];
  /** 特征快照（不含 IP；bucket 即 HMAC 后的网段键） */
  f: GateFeatures;
  ts: number;
};

/**
 * 影子模式：给当前请求算一次推荐并写入当日 hash。仅记录，不改任何响应。
 * 失败静默；调用方用 waitUntil 包住即可不阻塞响应。
 */
export async function logShadowGateDecision(args: {
  clientIp: string;
  hasGate: boolean;
  botUa: boolean;
  bucket: string;
}): Promise<void> {
  if (!redis) return;
  try {
    if (getGatePolicyMode() === "off") return;
    const violations = await readViolationCount(args.clientIp);
    const features = normalizeFeatures({ hasGate: args.hasGate, botUa: args.botUa, violations });
    const state = parseGateArmState(await redis.get(`${ARMS_PREFIX}${args.bucket}`));
    const decision = recommendGateDifficulty(features, state, Date.now(), Math.random);
    const record: ShadowRecord = {
      v: 1,
      rec: decision.difficulty,
      reason: decision.reason,
      f: features,
      ts: Date.now(),
    };
    const key = `${SHADOW_PREFIX}${shadowDayKey()}`;
    await redis.hset(key, { [args.bucket]: JSON.stringify(record) });
    await redis.expire(key, SHADOW_TTL_S);
  } catch {
    /* 影子日志失败不影响门闸 */
  }
}

/**
 * 自适应模式的决策入口：读臂后验 → 推荐 → 把难度绑定到 seed nonce。
 * 返回 null 表示调用方应回落基线难度（Redis 缺失、无有效 nonce、异常）。
 */
export async function chooseAdaptiveDifficulty(args: {
  clientIp: string;
  hasGate: boolean;
  botUa: boolean;
  bucket: string;
  seedNonce: string;
}): Promise<number | null> {
  if (!redis) return null;
  try {
    const violations = await readViolationCount(args.clientIp);
    const features = normalizeFeatures({ hasGate: args.hasGate, botUa: args.botUa, violations });
    const state = parseGateArmState(await redis.get(`${ARMS_PREFIX}${args.bucket}`));
    const decision = recommendGateDifficulty(features, state, Date.now(), Math.random);
    await redis.set(`${NONCE_PREFIX}${args.seedNonce}`, String(decision.difficulty), {
      ex: NONCE_TTL_S,
    });
    return decision.difficulty;
  } catch {
    return null;
  }
}

/** 读 GET /api/gate/issue 时绑定的难度（没有绑定或值非法返回 null → 用基线）。 */
export async function readNonceDifficulty(nonce: string): Promise<number | null> {
  if (!redis || !nonce) return null;
  try {
    const raw = await redis.get<string | number>(`${NONCE_PREFIX}${nonce}`);
    const n = Number(raw);
    if (n === GATE_MIN_DIFFICULTY || n === GATE_MAX_DIFFICULTY) return n;
    return null;
  } catch {
    return null;
  }
}

/** 自适应模式下的臂后验更新（成功/失败）。失败静默。 */
export async function recordAdaptiveGateOutcome(args: {
  bucket: string;
  difficulty: number;
  success: boolean;
}): Promise<void> {
  if (!redis) return;
  try {
    if (getGatePolicyMode() !== "adaptive") return;
    const key = `${ARMS_PREFIX}${args.bucket}`;
    const prev: GateArmState = parseGateArmState(await redis.get(key));
    const next = applyGateOutcome(prev, args.difficulty, args.success, Date.now());
    await redis.set(key, JSON.stringify(next), { ex: ARMS_TTL_S });
  } catch {
    /* 忽略 */
  }
}

export type ShadowSummary = {
  date: string;
  buckets: number;
  recommendedHigher: number;
  recommendedBaseline: number;
  reasons: Record<string, number>;
  violationsPositive: number;
};

/** 汇总某天影子日志（管理员查看 / 离线评估用）。 */
export async function summarizeShadowDay(date: string): Promise<ShadowSummary | null> {
  if (!redis) return null;
  try {
    const raw = await redis.hgetall<Record<string, string>>(`${SHADOW_PREFIX}${date}`);
    const entries = Object.values(raw ?? {});
    const summary: ShadowSummary = {
      date,
      buckets: entries.length,
      recommendedHigher: 0,
      recommendedBaseline: 0,
      reasons: {},
      violationsPositive: 0,
    };
    for (const value of entries) {
      try {
        const rec = JSON.parse(value) as ShadowRecord;
        if (rec.rec > GATE_BASELINE_DIFFICULTY) summary.recommendedHigher += 1;
        else summary.recommendedBaseline += 1;
        const reason = String(rec.reason ?? "unknown");
        summary.reasons[reason] = (summary.reasons[reason] ?? 0) + 1;
        if ((rec.f?.violations ?? 0) > 0) summary.violationsPositive += 1;
      } catch {
        /* 跳过损坏记录 */
      }
    }
    return summary;
  } catch {
    return null;
  }
}
