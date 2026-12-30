import { NextResponse } from "next/server";
import { observeGateResponse } from "@/lib/gate-policy-store";
import { loadLocalDiaries } from "@/lib/dev-snapshot";
import { isAdmin } from "@/lib/auth";
import { getDiaryById, isNotionConfigured } from "@/lib/notion";
import { guardApiRequest, withAntiScrapeHeaders } from "@/lib/request-guard";

// SWR 后台重拉（waitUntil）跑在本次函数调用里，受 maxDuration 约束；与 /api/diaries 对齐，
// 让全量刷新（预算见 lib/notion.ts REFRESH_BUDGET_MS）能在截断前写进缓存。
export const maxDuration = 300;

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const metrics: { admin?: boolean; bytes?: number } = {};
  const response = await readDetail(req, params, metrics);
  return metrics.admin ? response : observeGateResponse(req, "detail", response, { count: response.ok ? 1 : undefined, bytes: metrics.bytes });
}

async function readDetail(req: Request, params: Promise<{ id: string }>, metrics: { admin?: boolean; bytes?: number }) {
  const blocked = await guardApiRequest(req, {
    scope: "diaries:detail",
    limit: 40,
    windowMs: 60_000,
  });
  if (blocked) return blocked;

  const configured = isNotionConfigured();
  const snapshot = configured ? null : await loadLocalDiaries();
  if (!configured && !snapshot) {
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "Notion is not configured" }, { status: 503 })
    );
  }

  const { id } = await params;
  const diary = snapshot ? snapshot.find((item) => item.id === id) : await getDiaryById(id);

  if (!diary) {
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "Not found" }, { status: 404 })
    );
  }

  const admin = await isAdmin();
  metrics.admin = admin;
  if (!admin && diary.isPublic === false) {
    return withAntiScrapeHeaders(
      NextResponse.json({ error: "Not found" }, { status: 404 })
    );
  }

  const json = JSON.stringify(diary);
  metrics.bytes = Buffer.byteLength(json);
  return withAntiScrapeHeaders(new NextResponse(json, { headers: { "Content-Type": "application/json" } }));
}
