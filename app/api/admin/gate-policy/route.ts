import { NextResponse } from "next/server";
import { isAdmin } from "@/lib/auth";
import { rejectCrossSiteWrite } from "@/lib/same-origin";
import { readPowgateReport, shadowDayKey, summarizeShadowDay } from "@/lib/gate-policy-store";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 管理员只读查看某天（默认今天，UTC）的门闸难度影子日志汇总。
 * 影子模式不改任何访问行为，这里只回答「策略会推荐什么」。
 */
export async function GET(req: Request) {
  const badOrigin = rejectCrossSiteWrite(req);
  if (badOrigin) return badOrigin;

  if (!(await isAdmin())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const dateParam = url.searchParams.get("date");
  let date = shadowDayKey();
  if (dateParam) {
    const parsed = new Date(`${dateParam}T00:00:00Z`);
    const valid =
      DAY_RE.test(dateParam) &&
      !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === dateParam;
    if (!valid) {
      return NextResponse.json({ error: "date 格式应为 YYYY-MM-DD" }, { status: 400 });
    }
    date = dateParam;
  }
  const [summary, powgate] = await Promise.all([summarizeShadowDay(date), readPowgateReport(date)]);
  if (!summary) {
    return NextResponse.json({ error: "门闸策略存储不可用" }, { status: 503 });
  }
  return NextResponse.json({ ...summary, powgate }, {
    headers: { "Cache-Control": "private, no-store, max-age=0" },
  });
}
