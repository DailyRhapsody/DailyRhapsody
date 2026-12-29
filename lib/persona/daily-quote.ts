import type { Diary } from "@/lib/notion";
import type { PersonaBundle } from "@/lib/persona/types";

/**
 * 每日一句（方案 B）：右下角数字人上方的一句话，直接从已发布的公开博客文章里按日轮换，
 * 原字摘取本人亲笔写过的一句独立原话——不让 AI 替作者编造语气或润色改词。
 *
 * 四条不变式：
 * - 只读公开且未进回避清单的文章（isPublic !== false，且不在 public 包的 avoidIds / avoidTags 内），
 *   与 /api/chat 访客检索共享同一道隐私边界。
 * - 逐字保真：模型只做「从当天候选原文中挑选一句能独立成句的原话」，代码层用连续子串校验兜底，
 *   改写哪怕半个词都会被拒收，退回确定性原句提取或 204，绝不把 AI 编的话挂出去。
 * - 每天只生成一次。同一日期命中同一条缓存；键里带北京日期，跨天自然换新。
 * - 只摘作者本人的判断，不摘文中引述的他人口水话或古文引语。
 */

export const DAILY_QUOTE_VERSION = "v3";

/** 原句长度上限：留足一到两句原话的自然长度（如 30~40 字的完整判断），同时避免整段长文塞进气泡 */
export const DAILY_QUOTE_MAX_CHARS = 54;
export const DAILY_QUOTE_MIN_CHARS = 8;

/** 单篇送进挑选提示词的正文字符上限 */
const SOURCE_ARTICLE_CHARS = 1_800;
/** 每天给挑选器备选的公开文章篇数（优先第 1 篇，第 1 篇无独立句时顺延） */
const DAILY_SOURCE_COUNT = 3;

/** 未打回避标签但仍不适合挂到首页气泡的私人梦境碎片或引述粗口 */
const UNSUITABLE_SENTENCE_RE = /(?:又梦到了|我好想你|分手两年|傻逼)/u;
/** 目录编号或纯标题行，不适合单独当一句话挂在气泡里 */
const HEADING_OR_META_RE = /^(?:第[一二三四五六七八九十\d]+[章节部分条]|[\d一二三四五六七八九十]+[、.)）]\s*\S{1,12}$)/u;

export type QuoteSource = {
  id: string;
  date: string;
  text: string;
};

/** 北京时间的日期（YYYY-MM-DD）。服务器时区不一定是东八区，缓存键必须与读者看到的「今天」一致。 */
export function todayInBeijing(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(now);
}

/** 当天缓存的键。版本号随策略变化升级：旧版 AI 编的句子不该继续展示。 */
export function dailyQuoteKey(date: string): string {
  return `dr:persona:daily-quote:${DAILY_QUOTE_VERSION}:${date}`;
}

export function dailyQuoteLockKey(date: string): string {
  return `${dailyQuoteKey(date)}:lock`;
}

/**
 * 距北京时间次日的秒数，作为缓存 TTL。用「到点过期」而不是固定 24 小时：
 * 固定 24 小时会让当天 23:00 生成的句子留到第二天 23:00，读者在隔天上午看到的还是昨天那句。
 */
export function secondsUntilNextBeijingDay(now: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const used = value("hour") * 3600 + value("minute") * 60 + value("second");
  return Math.max(60, 86_400 - used);
}

/** 把日记 Markdown 洗成可摘句的纯文本，去掉图片、私有块标记、代码块、尾随 #标签 与个人批注记号 */
export function cleanDiaryText(summary: string): string {
  const plain = (summary ?? "")
    .replace(/^(?:[ \t]*>[ \t]?)+/gm, "")
    .replace(/\[!NOTION-CALLOUT\][^\n]*\n?/g, "")
    .replace(/\[!NOTION-TOGGLE\][ \t]*/g, "")
    .replace(/`{3}[\s\S]*?`{3}/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<\/?(?:details|summary|div)[^>]*>/gi, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^[ \t]*[-*+]\s+\[[ xX]\]\s+/gm, "")
    .replace(/^[ \t]*[-*+]\s+/gm, "")
    .replace(/^[ \t]*\d+\.\s+/gm, "")
    .replace(/（此句仅做每篇结尾）/g, "")
    .replace(/（🏷️[^）]*）/g, "")
    .replace(/注：🏷️[^\n]*/g, "")
    .replace(/\p{Extended_Pictographic}/gu, "");

  const lines = plain
    .split(/\r?\n/)
    .map((line) => line.replace(/(?:^|\s)#[^\s#]+/g, "").trim())
    .filter((line) => line && line !== "Untitled");

  return lines.join("\n").trim();
}

/**
 * 过滤出可参与「每日一句」的公开文章池：
 * 与 /api/chat 访客模式同口径（排除非公开、avoidIds、avoidTags），再筛掉空文与纯梦境碎片。
 */
export function filterQuoteDiaries(
  diaries: readonly Diary[],
  bundle: Pick<PersonaBundle, "avoidTags" | "avoidIds">,
): QuoteSource[] {
  const avoidTags = new Set(bundle.avoidTags);
  const avoidIds = new Set(bundle.avoidIds);
  const out: QuoteSource[] = [];

  for (const d of diaries) {
    const id = d?.id !== undefined && d?.id !== null ? String(d.id) : "";
    if (!id || d.isPublic === false) continue;
    if (avoidIds.has(id)) continue;
    if (d.tags?.some((t) => avoidTags.has(t))) continue;
    const text = cleanDiaryText(d.summary ?? "");
    if ([...text].length < DAILY_QUOTE_MIN_CHARS) continue;
    if (UNSUITABLE_SENTENCE_RE.test(text) && [...text].length < 80) continue;
    out.push({ id, date: String(d.date ?? ""), text });
  }

  // 按日期与 id 固定排序，保证同一文章池在任意实例上的轮换顺序一致
  out.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  return out;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function dateToOrdinal(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (m) {
    return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000);
  }
  let hash = 0;
  for (let i = 0; i < date.length; i++) hash = (hash * 31 + date.charCodeAt(i)) >>> 0;
  return hash;
}

/**
 * 按北京日期从文章池里挑出当天的候选文章（默认 3 篇，第 1 篇为主选）。
 * 用黄金分割互质步长遍历整个池子：同一天稳定、相邻日期跨时间段跳跃不扎堆、N 天内每篇必轮到一次。
 */
export function pickDailySources(
  sources: readonly QuoteSource[],
  date: string,
  count = DAILY_SOURCE_COUNT,
): QuoteSource[] {
  const n = sources.length;
  if (n === 0 || count <= 0) return [];
  let step = Math.max(1, Math.floor(n * 0.6180339887));
  while (step < n && gcd(step, n) !== 1) step++;
  if (gcd(step, n) !== 1) step = 1;

  const day = dateToOrdinal(date);
  const start = (((day * step) % n) + n) % n;
  const take = Math.min(count, n);
  // 备选篇用三分之一池宽错开，既不扎堆相邻文章，也不会与次日主选（start + step）撞车
  const backupStride = Math.max(1, Math.floor(n / 3));
  const picked: QuoteSource[] = [];
  const used = new Set<number>();
  for (let i = 0; i < take; i++) {
    let idx = (start + i * backupStride) % n;
    while (used.has(idx)) idx = (idx + 1) % n;
    used.add(idx);
    picked.push(sources[idx]);
  }
  return picked;
}

export function dailyQuotePrompt(sources: readonly QuoteSource[], date: string): string {
  const docs = sources
    .map(
      (s, idx) =>
        `### 候选原文 ${idx + 1}（写于 ${s.date || "过往"}）\n${s.text.slice(0, SOURCE_ARTICLE_CHARS)}`,
    )
    .join("\n\n");

  return [
    `今天是 ${date}。下面是我以前在博客里亲笔写过的原文。`,
    "请从中原封不动地摘出一句（或紧邻的两短句）我自己的原话，挂在博客右下角的气泡里。",
    "",
    docs,
    "",
    "## 摘句规则（严格遵守）",
    "1. 优先从「候选原文 1」里挑；只有候选 1 全是目录、纯事实罗列或没有能独立成立的句子时，才从候选 2 或 3 里挑。",
    `2. 逐字原话：除可删掉句首孤立的连接词（如开头的“但”“所以”“其实”“突然有一刻明白，”）外，中间与结尾的每一个字都必须与原文完全一致，严禁替我润色、改词、换语序或总结。`,
    `3. 独立成句与字数硬限：挑出来的原话脱离上下文也能读懂，总长度严格控制在 10 到 42 个字以内（原句过长时，可只取其中独立成立的前半句或核心分句，严禁超过 ${DAILY_QUOTE_MAX_CHARS - 2} 个字）。`,
    "4. 避开杂项：不要挑纯标题、编号目录、没写完的举例半句（如“比如……”）、引述别人的话或古文（如“先生曰……”）、也不要挑含粗口或私人梦境的句子。",
    "5. 只输出摘出来的这句原话本身：不要外层引号、不要出处说明、不要换行。",
  ].join("\n");
}

function stripOuterQuotes(text: string): string {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["「", "」"],
    ["『", "』"],
    ["“", "”"],
    ['"', '"'],
    ["‘", "’"],
    ["'", "'"],
  ];
  let out = text.trim();
  for (let i = 0; i < 2; i++) {
    let changed = false;
    for (const [open, close] of pairs) {
      if (out.length >= 2 && out.startsWith(open) && out.endsWith(close)) {
        const inner = out.slice(open.length, out.length - close.length);
        if (open === close ? !inner.includes(open) : !inner.includes(close)) {
          out = inner.trim();
          changed = true;
          break;
        }
      }
    }
    if (!changed) break;
  }
  return out;
}

/** 只保留中英文与数字用于逐字保真比对（忽略空格和标点差异） */
function normalizeForVerbatim(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * 代码级逐字保真校验：候选句必须是某篇候选原文里的真实连续原句（或同一篇内紧邻/按序出现的两个原句，
 * 每个原句至少 4 个实字），严防模型偷偷改词或自己编句子。
 */
export function isVerbatimFromSources(quote: string, sources: readonly QuoteSource[]): boolean {
  const normQuote = normalizeForVerbatim(quote);
  if (normQuote.length < 6) return false;

  const sentences = quote
    .split(/[。！？!?；;]+/u)
    .map((s) => normalizeForVerbatim(s))
    .filter(Boolean);

  for (const src of sources) {
    const normSrc = normalizeForVerbatim(src.text);
    if (normSrc.includes(normQuote)) return true;
    // 允许模型挑同一篇里按顺序出现的两句原话（例如删掉了两句中间的一句举例），但每句必须逐字在原文中连续存在
    if (sentences.length >= 2 && sentences.length <= 3 && sentences.every((s) => s.length >= 4)) {
      let pos = 0;
      let allFound = true;
      for (const s of sentences) {
        const idx = normSrc.indexOf(s, pos);
        if (idx === -1) {
          allFound = false;
          break;
        }
        pos = idx + s.length;
      }
      if (allFound) return true;
    }
  }
  return false;
}

/**
 * 清洗并核验模型摘出的原句。
 * 传入 sources 时强制执行代码级逐字保真校验：但凡模型改了原文的字词，直接判 null。
 */
export function parseDailyQuote(raw: unknown, sources?: readonly QuoteSource[]): string | null {
  if (typeof raw !== "string") return null;
  const first = raw
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!first) return null;

  let text = first
    .replace(/^[#>*\-\s]+/, "")
    .replace(/^(每日一句|今日一句|今天的一句话|摘录|原句)\s*[:：]\s*/, "")
    .replace(/\*\*/g, "")
    .replace(/\p{Extended_Pictographic}/gu, "");
  text = stripOuterQuotes(text).replace(/\s+/g, " ").trim();

  // 保留原文自带的问号；其余结尾统一收束为句号
  if (/[?？]+$/u.test(text)) {
    text = text.replace(/[。！？!?；;，,、：:]+$/u, "？");
  } else {
    text = text.replace(/[。！？!?；;，,、：:…]+$/u, "").trim();
    if (!text) return null;
    text = `${text}。`;
  }

  if (!text || /^[。？]+$/u.test(text)) return null;
  if (/^(抱歉|对不起|我无法|作为一个?AI)/.test(text)) return null;
  if (UNSUITABLE_SENTENCE_RE.test(text) || HEADING_OR_META_RE.test(text)) return null;

  const chars = [...text].length;
  if (chars < DAILY_QUOTE_MIN_CHARS || chars > DAILY_QUOTE_MAX_CHARS) return null;
  if (sources && !isVerbatimFromSources(text, sources)) return null;
  return text;
}

/**
 * 确定性原文兜底：当模型未配置、超时或手滑改字被逐字校验拦下时，
 * 直接从当天候选文章里挑一条本身长度合适、语义完整的独立原句（或整条短动态）。
 */
export function extractFallbackQuote(sources: readonly QuoteSource[]): string | null {
  const badStart =
    /^(?:比如|例如|如[:：]|即[:：]|注[:：]|一是|二是|三是|四是|其[一二三中实他]|这[样种个里些套类]|那[么样个些种]|原来这|它[们]?|所以说?$|因此[，,]?)/u;
  // 先看候选里有没有整条本身就是以句末标点收尾、不带冒号残句的独立短动态（如「领导可以知错就改，但不会认错。」）
  for (const src of sources) {
    const singleLine = src.text.replace(/\s+/g, " ").trim();
    if (
      /[。！？!?]$/u.test(singleLine) &&
      !badStart.test(singleLine) &&
      !/(?:比如|例如)/u.test(singleLine) &&
      !singleLine.includes("：") &&
      [...singleLine].length >= DAILY_QUOTE_MIN_CHARS &&
      [...singleLine].length <= 36
    ) {
      const parsed = parseDailyQuote(singleLine, [src]);
      if (parsed) return parsed;
    }
  }
  // 再按段落与句号切分，取第一条不以举例/指代连接词开头的完整原句
  for (const src of sources) {
    for (const para of src.text.split(/\n+/)) {
      const sentences = para
        .split(/(?<=[。！？!?])/u)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const s of sentences) {
        if (!/[。！？!?]$/u.test(s)) continue;
        if (badStart.test(s) || s.includes("：") || s.endsWith(":")) continue;
        const parsed = parseDailyQuote(s, [src]);
        if (parsed && [...parsed].length >= DAILY_QUOTE_MIN_CHARS) return parsed;
      }
    }
  }
  return null;
}
