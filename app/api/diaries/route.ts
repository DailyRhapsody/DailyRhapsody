import { NextResponse } from "next/server";
import { observeGateResponse } from "@/lib/gate-policy-store";
import { isAdmin } from "@/lib/auth";
import { buildEntryOutline } from "@/lib/entry-outline";
import type { EntryOutlineItem } from "@/components/entries/types";
import { getDiaries, isNotionConfigured, type Diary } from "@/lib/notion";
import { loadLocalDiaries } from "@/lib/dev-snapshot";
import { guardApiRequest, withAntiScrapeHeaders } from "@/lib/request-guard";
import { countPostsByDate, type PostCountsByDate } from "@/lib/post-activity";
import { visibleDiariesFor } from "@/lib/feed-stats";
import { stripPrivateMarkers } from "@/lib/share-card";

// SWR 后台重拉（waitUntil）跑在本次函数调用里，受 maxDuration 约束。
// 正文抓取按 Retry-After 重试 429 后，全量刷新实测约 80s，与 cron 预热端点一样给足预算。
export const maxDuration = 300;

const DEFAULT_PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 30;
const PREVIEW_LENGTH = 480;

// 只在输出分页时裁剪，搜索、时间轴字数和详情都要保留原文，不能改写共享缓存。
function readerPreview(item: Diary, legacy: boolean): Diary & { hasMoreBody?: true } {
  if (item.summary.length <= PREVIEW_LENGTH) return item;
  // 旧页面展开和分享只读 summary；链接放在正文前，避免被未闭合的代码块吞掉。
  const prefix = legacy && /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(item.id)
    ? `[节选 · 阅读全文](/blog/${item.id})\n\n`
    : "";
  const summary = prefix + item.summary.slice(0, PREVIEW_LENGTH - prefix.length).replace(/[\uD800-\uDBFF]$/, "");
  return { ...item, summary, hasMoreBody: true };
}

function getTagCounts(diaries: Diary[]): { name: string; value: number }[] {
  const count = new Map<string, number>();
  for (const d of diaries) {
    for (const t of d.tags ?? []) {
      count.set(t, (count.get(t) ?? 0) + 1);
    }
  }
  return Array.from(count.entries())
    .map(([name, value]) => ({ name, value }))
    .sort((a, b) => b.value - a.value);
}

export async function GET(req: Request) {
  const metrics: ListMetrics = {};
  const response = await readList(req, metrics);
  return metrics.admin ? response : observeGateResponse(req, "list", response, metrics);
}

type ListMetrics = { count?: number; bytes?: number; admin?: boolean };

// 列表只序列化一次；字节数指压缩前的 JSON，不是网络流量。
function listResponse(body: { items: Diary[] }, metrics: ListMetrics) {
  const json = JSON.stringify(body);
  metrics.count = body.items.length;
  metrics.bytes = Buffer.byteLength(json);
  return withAntiScrapeHeaders(new NextResponse(json, { headers: { "Content-Type": "application/json" } }));
}

async function readList(req: Request, metrics: ListMetrics) {
  const blocked = await guardApiRequest(req, {
    scope: "diaries:list",
    limit: 60,
    windowMs: 60_000,
  });
  if (blocked) return blocked;

  // 本地预览：没有 Notion 凭证时，非生产环境回落到本机脱敏只读快照（data/diaries.json），
  // 让 /blog 能带真实文章渲染。生产没有凭证仍然按配置错误处理，行为不变。
  const localSnapshot = isNotionConfigured() ? null : await loadLocalDiaries();

  if (!isNotionConfigured() && !localSnapshot) {
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "Notion is not configured" }, { status: 503 })
    );
  }

  const { searchParams } = new URL(req.url);
  const limitParam = searchParams.get("limit");
  const legacy = searchParams.get("body") !== "preview";

  let diaries: Diary[];
  try {
    diaries = localSnapshot ?? (await getDiaries());
  } catch (e) {
    console.error("[diaries] getDiaries failed:", e);
    return withAntiScrapeHeaders(
      NextResponse.json(
        { error: "无法读取日记", detail: e instanceof Error ? e.message : String(e) },
        { status: 500 }
      )
    );
  }
  const admin = await isAdmin();
  metrics.admin = admin;
  const visible = visibleDiariesFor(diaries, admin);
  /** 日历热力图与「本月 N 篇更新」共用的按篇计数：同一天多篇不再被去重折叠。 */
  const postCounts = countPostsByDate(visible);

  if (limitParam == null || limitParam === "") {
    if (!admin) {
      const limit = DEFAULT_PAGE_SIZE;
      const items = visible.slice(0, limit).map(item => readerPreview(item, legacy));
      const body = {
        items,
        total: visible.length,
        hasMore: visible.length > items.length,
        tagCounts: getTagCounts(visible),
        /** 兼容字段：部署切换期间旧客户端还在读 dates，按 dateCounts 的键派生同一份数据 */
        dates: Object.keys(postCounts),
        dateCounts: postCounts,
      };
      return listResponse(body, metrics);
    }
    return withAntiScrapeHeaders(NextResponse.json(visible));
  }

  const limit = Math.min(
    Math.max(1, Number(limitParam) || DEFAULT_PAGE_SIZE),
    MAX_PAGE_SIZE
  );
  const offset = Math.max(0, Number(searchParams.get("offset")) || 0);
  const tag = searchParams.get("tag") ?? undefined;
  const q = (searchParams.get("q") ?? "").trim().toLowerCase();

  let filtered = tag
    ? visible.filter((d) => (d.tags ?? []).includes(tag))
    : visible;
  if (q) {
    filtered = filtered.filter((d) => {
      // 搜索只匹配读者能看到的文字：转换层的私有标记与引用前缀不参与匹配，
      // 否则搜 "notion" / "toggle" 会命中所有含折叠块或标注的文章。
      const text = [stripPrivateMarkers(d.summary ?? ""), d.location ?? "", (d.tags ?? []).join(" ")].join(" ");
      return text.toLowerCase().includes(q);
    });
  }
  const total = filtered.length;
  const page = filtered.slice(offset, offset + limit);
  const items = admin ? page : page.map(item => readerPreview(item, legacy));

  const hasMore = offset + items.length < total;

  const body: {
    items: Diary[];
    total: number;
    hasMore: boolean;
    tagCounts?: { name: string; value: number }[];
    dates?: string[];
    dateCounts?: PostCountsByDate;
    outline?: EntryOutlineItem[];
  } = { items, total, hasMore };

  if (offset === 0) {
    body.tagCounts = getTagCounts(visible);
    body.dates = Object.keys(postCounts);
    body.dateCounts = postCounts;
    // 时间轴大纲：用 filtered（已剔除访客不可见的私密文章并套用 tag/搜索），与 total 同口径
    if (searchParams.get("outline") === "1") body.outline = buildEntryOutline(filtered);
  }

  return listResponse(body, metrics);
}
