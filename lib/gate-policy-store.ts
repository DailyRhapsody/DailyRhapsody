/**
 * 门闸影子记录的存储适配（Upstash Redis）。
 *
 * 只做观测：所有函数 **fail-open**，Redis 故障、配置缺失、JSON 异常都不抛出，
 * 门闸继续按固定难度 4 工作。日志通过 `waitUntil` 在响应之后执行，不给访客增加等待。
 *
 * 键（与 `dr:gate:*`、`dr:viol:*` 并列）：
 *  - `dr:gatepolicy:shadow:<YYYY-MM-DD>`  hash：bucket → 推荐记录 JSON，TTL 14 天
 *  - `dr:gatepolicy:seen:<YYYY-MM-DD>:<bucket>` 当日去重标记（SET NX，TTL 24 小时），
 *    同一桶当日只记第一次，避免未鉴权 GET 重复调用时放大 Redis 命令量
 */

import { Redis } from "@upstash/redis";
import {
  parseGatePolicyMode,
  recommendShadowDifficulty,
  type GateDecision,
  type GateFeatures,
  type GatePolicyMode,
} from "./gate-policy";

const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
const redis = url && token ? new Redis({ url, token }) : null;

const SHADOW_PREFIX = "dr:gatepolicy:shadow:";
const SHADOW_TTL_S = 14 * 24 * 60 * 60;
const SEEN_PREFIX = "dr:gatepolicy:seen:";
const SEEN_TTL_S = 24 * 60 * 60;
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

export type ShadowRecord = {
  v: 1;
  /** 候选规则推荐（4/5） */
  rec: number;
  reason: GateDecision["reason"];
  /** 特征快照（不含 IP；bucket 即 HMAC 后的网段键） */
  f: GateFeatures;
  ts: number;
};

/**
 * 影子模式：给当前请求算一次候选推荐并写入当日 hash。仅记录，不改任何响应。
 * 同一 UTC 日同一桶只记第一次（SET NX 去重），重复请求直接返回。
 * 失败静默；调用方用 waitUntil 包住即可不阻塞响应。
 */
export async function logShadowGateDecision(args: {
  clientIp: string;
  hasGate: boolean;
  bucket: string;
}): Promise<void> {
  if (!redis) return;
  try {
    if (getGatePolicyMode() === "off") return;
    const day = shadowDayKey();
    const seenKey = `${SEEN_PREFIX}${day}:${args.bucket}`;
    const first = await redis.set(seenKey, "1", { nx: true, ex: SEEN_TTL_S });
    if (first !== "OK") return;

    const violations = await readViolationCount(args.clientIp);
    const features: GateFeatures = {
      hasGate: args.hasGate === true,
      violations: Number.isFinite(violations) ? Math.max(0, Math.floor(violations)) : 0,
    };
    const decision = recommendShadowDifficulty(features);
    const record: ShadowRecord = {
      v: 1,
      rec: decision.difficulty,
      reason: decision.reason,
      f: features,
      ts: Date.now(),
    };
    const key = `${SHADOW_PREFIX}${day}`;
    let added: number;
    try {
      added = await redis.hset(key, { [args.bucket]: JSON.stringify(record) });
    } catch (err) {
      // 回滚当日去重标记，否则该桶这一天的样本会因为一次读写失败永久丢失
      try { await redis.del(seenKey); } catch { /* ignore */ }
      throw err;
    }
    if (added === 1) {
      try {
        await redis.expire(key, SHADOW_TTL_S);
      } catch {
        // 保留一个无 TTL 的 hash 比丢数据好；下一次新桶写入时会再次尝试设置 TTL
      }
    }
  } catch {
    /* 影子日志失败不影响门闸 */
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
        if (rec.rec > 4) summary.recommendedHigher += 1;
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
