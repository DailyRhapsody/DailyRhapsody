import { NextResponse } from "next/server";
import { waitUntil } from "@vercel/functions";
import { markNonceUsed, recordViolation } from "@/lib/honeypot";
import {
  checkPow,
  GATE_TTL_MS,
  gateBucketForIp,
  mintGateValue,
  POW_DIFFICULTY,
  SCRAPE_GATE_COOKIE,
  SCRAPE_SEED_COOKIE,
  verifyGateValue,
  verifySeedValue,
} from "@/lib/scrape-gate";
import {
  chooseAdaptiveDifficulty,
  getGatePolicyMode,
  logShadowGateDecision,
  readNonceDifficulty,
  recordAdaptiveGateOutcome,
} from "@/lib/gate-policy-store";
import { GATE_MAX_DIFFICULTY, GATE_MIN_DIFFICULTY } from "@/lib/gate-policy";
import {
  checkOriginOrReferer,
  guardApiRequest,
  isLikelyBotUserAgent,
  withAntiScrapeHeaders,
} from "@/lib/request-guard";
import { getClientIpFromRequest } from "@/lib/client-ip";

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.get("cookie") ?? "";
  const raw = header
    .split(/;\s*/)
    .map((kv) => kv.split("="))
    .find(([k]) => k === name)?.[1];
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * 客户端用 fetch 二次握手换取 dr_gate cookie。
 *
 * 强校验项（任何一项失败立即 403）：
 *  - 必须是 POST。
 *  - User-Agent 不能是已知爬虫关键字。
 *  - Sec-Fetch-Site 必须是 same-origin（浏览器自动发送，curl/requests 默认无）。
 *  - Sec-Fetch-Mode 必须是 cors。
 *  - Sec-Fetch-Dest 必须是 empty。
 *  - Origin / Referer 必须同源（不再放行"两者皆无"）。
 *  - 必须持有有效 dr_seed cookie（在合法页面访问后由中间件签发，5 分钟有效）。
 *  - PoW 校验通过：sha256(seedNonce + ":" + counter) 前 N 位为 0。
 *    默认 N = POW_DIFFICULTY（4）；仅自适应模式会按 GET 绑定的难度（4 或 5）校验。
 *
 * 多次失败由速率限制 + honeypot 计入 IP 黑名单。
 */
export async function POST(req: Request) {
  const blocked = await guardApiRequest(req, {
    scope: "gate:issue",
    limit: 12,
    windowMs: 60_000,
  });
  if (blocked) return blocked;

  const clientIp = getClientIpFromRequest(req);
  const ua = req.headers.get("user-agent");
  if (isLikelyBotUserAgent(ua)) {
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "请求被拒绝" }, { status: 403 })
    );
  }

  // 浏览器 fetch 必有的请求指纹：服务器侧 fetch / curl / requests 默认全部缺失
  const sfs = req.headers.get("sec-fetch-site");
  const sfm = req.headers.get("sec-fetch-mode");
  const sfd = req.headers.get("sec-fetch-dest");
  if (sfs !== "same-origin" || sfm !== "cors" || sfd !== "empty") {
    // 不再 blockIp：Surge MITM 等代理可能篡改 Sec-Fetch-* 头，
    // 一次失败就封 24h 会误伤真人。改为 recordViolation 计数，到阈值再封。
    await recordViolation(clientIp, `gate/issue bad sec-fetch sfs=${sfs} sfm=${sfm} sfd=${sfd}`, req.headers);
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "请求来源异常" }, { status: 403 })
    );
  }

  // Origin / Referer 必须同源（这里强校验：必须存在）
  const origin = req.headers.get("origin");
  const referer = req.headers.get("referer");
  if (!origin && !referer) {
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "缺少同源标识" }, { status: 403 })
    );
  }
  if (!checkOriginOrReferer(req)) {
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "禁止跨域抓取" }, { status: 403 })
    );
  }

  // 必须先持有有效 seed cookie（即必须先访问过页面）
  const seed = readCookie(req, SCRAPE_SEED_COOKIE);
  // 关键：seed 已 HMAC 绑定 client IP bucket。换 IP / 跨代理池复用都会被拒绝。
  const seedInfo = verifySeedValue(seed, clientIp);
  if (!seedInfo) {
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "请先打开网站页面" }, { status: 403 })
    );
  }

  // 自适应难度（默认 shadow/off 不进入）：GET /api/gate/issue 已把该 nonce 的难度写入 Redis。
  // 任何读取异常都回落基线 4，绝不因为策略层故障拒绝真人。
  let expectedDifficulty: number = POW_DIFFICULTY;
  let adaptiveBucket: string | null = null;
  try {
    if (getGatePolicyMode() === "adaptive") {
      const bound = await readNonceDifficulty(seedInfo.nonce);
      if (bound !== null) {
        expectedDifficulty = bound;
        adaptiveBucket = gateBucketForIp(clientIp);
      }
    }
  } catch {
    expectedDifficulty = POW_DIFFICULTY;
    adaptiveBucket = null;
  }

  // 解析 PoW
  let body: { counter?: unknown };
  try {
    body = (await req.json()) as { counter?: unknown };
  } catch {
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
    );
  }
  const counter = typeof body.counter === "string" ? body.counter : "";
  if (!checkPow(seedInfo.nonce, counter, expectedDifficulty)) {
    // 不再 blockIp：网络抖动、页面长时间挂起后重试等真实场景可能导致 PoW 失败，
    // 一次失败就封 24h 过于激进。改为 recordViolation 计数，到阈值再封。
    if (adaptiveBucket !== null) {
      waitUntil(
        recordAdaptiveGateOutcome({ bucket: adaptiveBucket, difficulty: expectedDifficulty, success: false })
      );
    }
    await recordViolation(clientIp, `gate/issue bad PoW`, req.headers);
    return withAntiScrapeHeaders(
      NextResponse.json(
        { error: "校验失败", difficulty: expectedDifficulty },
        { status: 400 }
      )
    );
  }

  // 二轮渗透加固：seed nonce 一次性。即使攻击者拿到合法 seed + PoW counter，
  // 也无法在 seed 5min TTL 内向不同 IP / 不同会话重复兑换 dr_gate。
  // 没有 Redis 时 markNonceUsed 返回 true（仅靠 IP bucket 绑定兜底）。
  const fresh = await markNonceUsed(seedInfo.nonce);
  if (!fresh) {
    // 不再 blockIp：WiFi↔4G 切网/页面快速刷新等真实场景会触发 nonce 复用，
    // 直接封 IP 会误伤真人。改为 recordViolation 记入计数，到阈值再处理。
    await recordViolation(clientIp, "gate/issue replay nonce", req.headers);
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "请刷新页面重试" }, { status: 403 })
    );
  }

  if (adaptiveBucket !== null) {
    waitUntil(
      recordAdaptiveGateOutcome({ bucket: adaptiveBucket, difficulty: expectedDifficulty, success: true })
    );
  }

  // 通过：签发 dr_gate（HttpOnly），同时清除 seed
  const res = withAntiScrapeHeaders(NextResponse.json({ ok: true }));
  res.cookies.set(SCRAPE_GATE_COOKIE, mintGateValue(), {
    httpOnly: true,
    path: "/",
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: Math.floor(GATE_TTL_MS / 1000),
  });
  res.cookies.set(SCRAPE_SEED_COOKIE, "", {
    path: "/",
    maxAge: 0,
  });
  return res;
}

/**
 * GET 用于客户端查询当前 PoW 难度。
 * 默认返回基线 4。`GATE_POLICY_MODE=shadow`（默认）只在响应之后写一条影子日志，
 * 返回值不变；`adaptive` 才会按策略为当前 IP 桶（及 seed nonce）选 4 或 5。
 */
export async function GET(req: Request) {
  let difficulty: number = POW_DIFFICULTY;
  try {
    const mode = getGatePolicyMode();
    if (mode !== "off") {
      const clientIp = getClientIpFromRequest(req);
      const botUa = isLikelyBotUserAgent(req.headers.get("user-agent"));
      const hasGate = verifyGateValue(readCookie(req, SCRAPE_GATE_COOKIE));
      const bucket = gateBucketForIp(clientIp);
      if (mode === "shadow") {
        // 影子模式：不等 Redis，日志在响应之后跑，失败也不影响响应
        waitUntil(logShadowGateDecision({ clientIp, hasGate, botUa, bucket }));
      } else if (mode === "adaptive") {
        const seed = verifySeedValue(readCookie(req, SCRAPE_SEED_COOKIE), clientIp);
        if (seed) {
          const picked = await chooseAdaptiveDifficulty({
            clientIp,
            hasGate,
            botUa,
            bucket,
            seedNonce: seed.nonce,
          });
          if (
            picked !== null &&
            picked >= GATE_MIN_DIFFICULTY &&
            picked <= GATE_MAX_DIFFICULTY
          ) {
            difficulty = picked;
          }
        }
      }
    }
  } catch {
    // 策略层任何异常都回落基线，门闸不受影响
    difficulty = POW_DIFFICULTY;
  }
  return withAntiScrapeHeaders(NextResponse.json({ difficulty }));
}
