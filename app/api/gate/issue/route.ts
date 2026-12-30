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
import { getGatePolicyMode, logShadowGateDecision, observeGateResponse } from "@/lib/gate-policy-store";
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
 *
 * 多次失败由速率限制 + honeypot 计入 IP 黑名单。
 */
export async function POST(req: Request) {
  const metrics: { solveMs?: unknown } = {};
  const response = await issue(req, metrics);
  return observeGateResponse(req, "verify", response, metrics);
}

async function issue(req: Request, metrics: { solveMs?: unknown }) {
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

  // 解析 PoW
  let body: { counter?: unknown };
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object") throw new Error("Invalid JSON");
    body = parsed;
    metrics.solveMs = parsed.solveMs;
  } catch {
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
    );
  }
  const counter = typeof body.counter === "string" ? body.counter : "";
  if (!checkPow(seedInfo.nonce, counter)) {
    // 不再 blockIp：网络抖动、页面长时间挂起后重试等真实场景可能导致 PoW 失败，
    // 一次失败就封 24h 过于激进。改为 recordViolation 计数，到阈值再封。
    await recordViolation(clientIp, `gate/issue bad PoW`, req.headers);
    return withAntiScrapeHeaders(
      NextResponse.json(
        { error: "校验失败", difficulty: POW_DIFFICULTY },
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
 * 难度固定返回基线 4，本接口不改变任何门闸行为。
 * `GATE_POLICY_MODE=shadow`（默认）只做影子观测：带有效 dr_seed 的请求在响应之后
 * 异步写一条候选推荐记录（同桶每日去重），任何失败都不影响响应；`off` 时完全不运行。
 */
export async function GET(req: Request) {
  const response = withAntiScrapeHeaders(NextResponse.json({ difficulty: POW_DIFFICULTY }));
  try {
    if (getGatePolicyMode() !== "off") {
      const clientIp = getClientIpFromRequest(req);
      const seed = verifySeedValue(readCookie(req, SCRAPE_SEED_COOKIE), clientIp);
      if (seed) {
        // 同一实例中重复读取同一份挑战只记一次，不保存原始 nonce 到 Redis。
        if (!recentChallenges.has(seed.nonce)) {
          if (recentChallenges.size >= 5000) recentChallenges.clear();
          recentChallenges.add(seed.nonce);
          observeGateResponse(req, "challenge", response);
        }
        const bucket = gateBucketForIp(clientIp);
        const day = new Date().toISOString().slice(0, 10);
        const memoKey = `${day}:${bucket}`;
        // 进程内先挡一层：同一桶当日已触发过的请求不再重复访问 Redis。
        // 新建实例或过期后最多再写一次，Redis 侧的 SET NX 仍然保证跨实例只记一条。
        if (!recentShadowSeen.has(memoKey)) {
          if (recentShadowSeen.size > 5000) recentShadowSeen.clear();
          recentShadowSeen.add(memoKey);
          const hasGate = verifyGateValue(readCookie(req, SCRAPE_GATE_COOKIE));
          // 影子观测：不等 Redis，日志在响应之后跑，失败也不影响响应
          waitUntil(logShadowGateDecision({ clientIp, hasGate, bucket }));
        }
      }
    }
  } catch {
    // 观测层任何异常都吞掉，仍然返回基线难度
  }
  return response;
}

const recentChallenges = new Set<string>();
const recentShadowSeen = new Set<string>();
