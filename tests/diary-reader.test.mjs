import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const hooks = registerHooks({
  resolve(s, ctx, next) {
    if (s.startsWith(".") && !s.endsWith(".ts")) return next(`${s}.ts`, ctx);
    return next(s.startsWith("@/") ? new URL(`../${s.slice(2)}.ts`, import.meta.url).href : s, ctx);
  },
});
const preview = { id: "a/b", summary: "开头", hasMoreBody: true };

test("普通短文直接读，展开与分享按需合并同卡详情，成功后收起再读不重拉", async t => {
  const { createDiaryReader } = await import("../lib/diary-reader.ts");
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ id: preview.id, summary: "开头和结尾" }));
  const read = createDiaryReader(preview);
  assert.equal(await createDiaryReader({ summary: "短文", id: "1" })(), "短文");
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await Promise.all([read(), read()]), ["开头和结尾", "开头和结尾"]);
  assert.equal(await read(), "开头和结尾");
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[0], "/api/diaries/a%2Fb");
});

test("拒绝异常状态、错篇和二次预览，点击可重试", async t => {
  const { createDiaryReader } = await import("../lib/diary-reader.ts");
  const results = [new Response(null, { status: 404 }), Response.json({ id: "other", summary: "错篇" }),
    Response.json(preview), Response.json({ id: preview.id, summary: "完整" })];
  t.mock.method(globalThis, "fetch", async () => results.shift());
  const read = createDiaryReader(preview);
  for (let i = 0; i < 3; i++) await assert.rejects(read());
  assert.equal(await read(), "完整");
});

test("卡片展开与分享接同一读取器，hash 仅通知落地卡片", () => {
  const source = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const card = source("components/entries/EntryCard.tsx");
  const summary = source("components/entries/EntrySummary.tsx");
  assert.match(card, /readBody=\{readBody\}/);
  assert.match(card, /Promise.race\(\[readBody\(\), timeout\]\)/);
  assert.match(card, /trimShareBlocks\(splitShareBlocks\(summary\)\)/);
  assert.match(summary, /await readBody\(\)/);
  assert.match(summary, /addEventListener\("dr-expand-entry"/);
  assert.match(source("hooks/useEntries.ts"), /el.dispatchEvent\(new Event\("dr-expand-entry"\)\)/);
});

test.after(() => hooks.deregister());
