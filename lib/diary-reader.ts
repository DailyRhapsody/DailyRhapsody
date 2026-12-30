import type { Diary } from "@/components/entries/types";
import { fetchWithTimeout } from "@/lib/fetch-with-timeout";

/** 每张卡片独立持有，展开和分享复用同一个请求；不跨列表刷新或会话缓存正文。 */
export function createDiaryReader(item: Diary) {
  let pending: Promise<string> | undefined;
  async function fetchBody() {
    const response = await fetchWithTimeout(`/api/diaries/${encodeURIComponent(item.id)}`, {
      headers: { accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`diary: ${response.status}`);
    const detail = (await response.json()) as Diary;
    if (detail.id !== item.id || detail.hasMoreBody || typeof detail.summary !== "string" || !detail.summary.trim()) {
      throw new Error("Invalid diary body");
    }
    return detail.summary;
  }
  return () => {
    if (!item.hasMoreBody) return Promise.resolve(item.summary);
    return pending ??= fetchBody().catch((error) => {
      pending = undefined;
      throw error;
    });
  };
}
