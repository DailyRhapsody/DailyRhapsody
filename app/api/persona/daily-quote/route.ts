import { randomUUID } from "node:crypto";
import { Redis } from "@upstash/redis";
import { NextResponse } from "next/server";
import { getCachedDiaries } from "@/lib/notion";
import { getPetMode } from "@/lib/persona/config";
import {
  dailyQuoteKey,
  dailyQuoteLockKey,
  dailyQuotePrompt,
  extractFallbackQuote,
  filterQuoteDiaries,
  parseDailyQuote,
  pickDailySources,
  secondsUntilNextBeijingDay,
  todayInBeijing,
} from "@/lib/persona/daily-quote";
import { isLlmConfigured, streamChat } from "@/lib/persona/llm";
import { loadPersona } from "@/lib/persona/store";
import { guardApiRequest, withAntiScrapeHeaders } from "@/lib/request-guard";

/**
 * 右下角数字人上方的「每日一句」。
 *
 * 从已发布的公开博客缓存（排除 public 包的 avoidIds / avoidTags）中按北京日期轮换候选文章，
 * 原字摘取本人写过的一句独立原话（过代码级逐字子串校验），每天只生成并缓存一次。
 * 模型未配置或偶发改字被拒时退回确定性原句提取；缓存无公开文章时静默返回 204。
 */
export const maxDuration = 60;

const QUOTE_MAX_TOKENS = 300;
const MODEL_TIMEOUT_MS = 45_000;
/** 持锁时长要覆盖模型超时，靠自然过期释放；请求被中断时 finally 也会释放 */
const LOCK_TTL_S = 60;
/** 失败冷却：无可用句子或上游异常时十分钟内不再重试，避免每次刷新都重复计算 */
const COOLDOWN_S = 10 * 60;
const RELEASE = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0';

function json(body: unknown, status: number) {
  return withAntiScrapeHeaders(NextResponse.json(body, { status }));
}

/** 「今天没有」的统一形态：204 空响应，前端据此不渲染，也不该被当成错误处理 */
function none() {
  return withAntiScrapeHeaders(new NextResponse(null, { status: 204 }));
}

function redisFromEnv(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  return url && token ? new Redis({ url, token }) : null;
}

function cooldownKey(date: string): string {
  return `${dailyQuoteKey(date)}:cooldown`;
}

async function readCachedQuote(redis: Redis, date: string): Promise<string | null> {
  const value = await redis.get<unknown>(dailyQuoteKey(date)).catch(() => null);
  if (typeof value === "string") return value.trim() || null;
  if (value && typeof value === "object" && typeof (value as { text?: unknown }).text === "string") {
    return (value as { text: string }).text.trim() || null;
  }
  return null;
}

async function collectText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > 4_000) throw new Error("输出过长");
    }
    text += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return text;
}

export async function GET(req: Request) {
  const blocked = await guardApiRequest(req, {
    scope: "daily-quote",
    limit: 30,
    windowMs: 60_000,
    recordRateLimitViolation: false,
  });
  if (blocked) return blocked;
  if (getPetMode() === "off") return json({ error: "Not found" }, 404);

  const date = todayInBeijing();
  const redis = redisFromEnv();
  if (!redis) return none();

  const cached = await readCachedQuote(redis, date);
  if (cached) return json({ date, text: cached }, 200);
  if (await redis.get(cooldownKey(date)).catch(() => null)) return none();

  // 必须先加载 public 包拿到 avoidTags / avoidIds，否则不知道哪些公开文章在回避范围内
  const bundle = await loadPersona(false);
  if (!bundle) return none();

  const diaries = (await getCachedDiaries()) ?? [];
  const pool = filterQuoteDiaries(diaries, bundle);
  const sources = pickDailySources(pool, date);
  if (sources.length === 0) return none();

  // 若第一篇本身就是一句完整的短动态（<= 52 字），无需花钱调模型，直接用整条原话
  if (!isLlmConfigured()) {
    const direct = extractFallbackQuote(sources);
    if (!direct) return none();
    await redis.set(dailyQuoteKey(date), direct, { ex: secondsUntilNextBeijingDay() + 3_600 }).catch(() => {});
    return json({ date, text: direct }, 200);
  }

  const lockKey = dailyQuoteLockKey(date);
  const lockToken = randomUUID();
  const acquired = await redis.set(lockKey, lockToken, { nx: true, ex: LOCK_TTL_S }).catch(() => null);
  if (acquired !== "OK") return none();

  try {
    const again = await readCachedQuote(redis, date);
    if (again) return json({ date, text: again }, 200);

    let quote: string | null = null;
    try {
      const stream = await streamChat({
        system: dailyQuotePrompt(sources, date),
        messages: [{ role: "user", content: "摘出今天这一句原话。" }],
        maxTokens: QUOTE_MAX_TOKENS,
        temperature: 0.2,
        strict: true,
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]),
      });
      quote = parseDailyQuote(await collectText(stream), sources);
    } catch (e) {
      if (!req.signal.aborted) {
        console.error("[daily-quote]", e instanceof Error ? `${e.name}: ${e.message}` : "error");
      }
    }

    // 模型超时、故障或擅自改字未过逐字校验时，尝试确定性抽取原句；仍无合适原句再进冷却
    if (!quote) quote = extractFallbackQuote(sources);
    if (!quote) {
      await redis.set(cooldownKey(date), "1", { ex: COOLDOWN_S }).catch(() => {});
      return none();
    }

    await redis.set(dailyQuoteKey(date), quote, { ex: secondsUntilNextBeijingDay() + 3_600 });
    return json({ date, text: quote }, 200);
  } finally {
    await redis.eval(RELEASE, [lockKey], [lockToken]).catch(() => {});
  }
}
