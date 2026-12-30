import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const observed = [];
const sizes = [];
globalThis.recordDiaryEvent = (_req, kind, res, fields) => {
  observed.push([kind, res.status, fields?.count]);
  sizes.push(fields?.bytes);
  return res;
};
const mocks = {
  "@/lib/gate-policy-store": "export const observeGateResponse = globalThis.recordDiaryEvent",
  "@/lib/auth": "export const isAdmin = () => globalThis.reader.admin",
  "@/lib/request-guard": "export const guardApiRequest = () => null, withAntiScrapeHeaders = r => r",
  "@/lib/dev-snapshot": "export const loadLocalDiaries = () => globalThis.reader.snapshot",
  "@/lib/notion": `export const isNotionConfigured = () => globalThis.reader.configured,
    getDiaries = () => globalThis.reader.rows,
    getDiaryById = id => globalThis.reader.rows.find(row => row.id === id)`,
};
const hooks = registerHooks({
  resolve(s, ctx, next) {
    if (Object.hasOwn(mocks, s)) return { shortCircuit: true, url: `mock:${s}` };
    if (s === "next/server") return next("next/server.js", ctx);
    return next(s.startsWith("@/") ? new URL(`../${s.slice(2)}.ts`, import.meta.url).href : s, ctx);
  },
  load(url, ctx, next) {
    if (url.startsWith("mock:")) return { shortCircuit: true, format: "module", source: mocks[url.slice(5)] };
    return next(url, ctx);
  },
});
const { GET: list } = await import("../app/api/diaries/route.ts");
const { GET: detail } = await import("../app/api/diaries/[id]/route.ts");
hooks.deregister();
const short = { id: "1", date: "2026-01-01", summary: "短文", tags: ["读书"] };
const long = { ...short, id: "2", summary: "文".repeat(479) + "😀" + "文".repeat(800) + "TAIL" };
const hidden = { ...short, id: "3", isPublic: false, summary: "HIDDEN" };
const rows = [short, long, hidden];
const request = suffix => new Request(`http://localhost/api/diaries${suffix}`);
const page = async query => (await list(request(query))).json();
const entry = id => detail(request(`/${id}`), { params: Promise.resolve({ id }) });

test("公开列表默认、分页、搜索都限制正文，筛选和大纲仍按全文计算", async () => {
  globalThis.reader = { configured: true, rows };
  for (const query of ["", "?limit=1&offset=1", "?limit=30&q=TAIL&tag=读书&outline=1"]) {
    const data = await page(query);
    assert.ok(!/TAIL|HIDDEN/.test(JSON.stringify(data)), query);
    const item = data.items.at(-1);
    assert.equal(item.id, long.id);
    assert.equal(item.summary, "文".repeat(479));
    assert.equal(item.hasMoreBody, true);
    if (!query) assert.deepEqual(data.items[0], short);
    if (query.includes("outline")) assert.ok(data.outline[0].words > 1000);
  }
  assert.deepEqual(await (await entry("2")).json(), long);
  assert.equal((await entry("3")).status, 404);
  assert.deepEqual(observed, [
    ['list',200,2], ['list',200,1], ['list',200,1], ['detail',200,1], ['detail',404,undefined],
  ]);
  assert.equal(sizes[3], Buffer.byteLength(JSON.stringify(long)));
  assert.equal(sizes[4], undefined);
  const r = await list(request('?limit=1'));
  assert.equal(sizes.at(-1), (await r.arrayBuffer()).byteLength);
  globalThis.reader.admin = true;
  assert.deepEqual(await page(""), rows);
  assert.deepEqual((await page("?limit=30")).items, rows);
  assert.deepEqual(await (await entry("3")).json(), hidden);
  assert.equal(observed.length, 6, '管理员读取不计入访客数据');
});

test("跨版本翻页：旧页面明确标记节选并链接到单篇；新版自行按需展开，两种请求均不下发全文", async () => {
  const id = "d75ab5b9-cc32-4050-be25-d3a3abac98f4";
  const item = { ...long, id, summary: "```text\n" + long.summary };
  globalThis.reader = { configured: true, rows: [short, item, hidden] };
  for (const query of ["?limit=30&offset=0&outline=1", "?limit=30&offset=1", "?limit=30&offset=0&tag=读书"]) {
    const old = (await page(query)).items.at(-1);
    assert.ok(old.summary.startsWith(`[节选 · 阅读全文](/blog/${id})\n\n`));
    const current = (await page(query + "&body=preview")).items.at(-1);
    assert.equal(current.summary, item.summary.slice(0, 480));
    for (const row of [old, current]) {
      assert.equal(row.hasMoreBody, true);
      assert.ok(row.summary.length <= 480);
      assert.doesNotMatch(row.summary, /TAIL|HIDDEN/);
    }
  }
  assert.equal((await (await entry(id)).json()).summary, item.summary);
});

test("无凭据时列表与详情共用快照，缺快照仍报配置错误", async () => {
  globalThis.reader = { configured: false, snapshot: rows, rows: [] };
  assert.deepEqual(await (await entry("2")).json(), long);
  assert.equal((await page("")).items[1].hasMoreBody, true);
  assert.equal((await entry("3")).status, 404);
  assert.equal((await entry("4")).status, 404);
  globalThis.reader.snapshot = null;
  assert.equal((await entry("2")).status, 503);
});
