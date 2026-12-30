import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({ resolve(s, c, next) {
  return next(s === "./gate-client" ? "./gate-client.ts" + new URL(c.parentURL).search : s, c);
} });
async function page(t) {
  const suffix = "?page=" + encodeURIComponent(t.name);
  return { ...await import("../lib/fetch-with-timeout.ts" + suffix), ...await import("../lib/gate-client.ts" + suffix) };
}
const denied = () => Response.json({ error: "请先打开网站页面，等待安全校验完成后再访问接口（或检查是否禁用 Cookie / JavaScript）。" }, { status: 403 });

test("评论、对话、删除以及 Request 自带的写方法均不重发", async (t) => {
  const { fetchWithTimeout } = await page(t);
  globalThis.window = new EventTarget();
  window.location = new URL("https://example.org/blog");
  globalThis.document = { cookie: "" };
  globalThis.sessionStorage = { getItem: () => "1" };
  const writes = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/gate/seed") return denied();
    writes.push([url, init]);
    return denied();
  });
  for (const [url, init] of [
    ["/api/diaries/id/comments", { method: "POST", body: "x" }],
    ["/api/chat", { method: "post" }],
    ["/api/diaries/id/comments/c", { method: "DELETE" }],
    [new Request("https://example.org/api/reference/id/like", { method: "POST" })],
  ]) {
    const before = writes.length;
    assert.equal((await fetchWithTimeout(url, init)).status, 403);
    assert.equal(writes.length - before, 1);
  }
});
function browser(t, issue) {
  const win = globalThis.window = new EventTarget();
  win.location = new URL("https://example.org/blog");
  const serverNow = Date.now();
  const seed = nonce => `dr_seed=${serverNow+300000}.${nonce}.bucket.sig`;
  globalThis.document = { cookie: seed("a") };
  globalThis.sessionStorage = { getItem: () => "1", setItem() {}, removeItem() {} };
  const calls = { posts: [], seeds: 0, reads: 0, ready: 0, failed: 0, inputs: [] };
  win.addEventListener("dr-gate-ready", () => calls.ready++);
  win.addEventListener("dr-gate-failed", () => calls.failed++);
  t.mock.method(crypto.subtle, "digest", async (_, bytes) => {
    calls.inputs.push(new TextDecoder().decode(bytes));
    return new Uint8Array(32).buffer;
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/gate/seed") {
      calls.seeds++;
      document.cookie = seed("b");
      return Response.json({ ok: true });
    }
    if (url === "/api/gate/issue") {
      if (init.method === "GET") return Response.json({ difficulty: 4 });
      calls.posts.push(JSON.parse(init.body));
      return issue(calls.posts.length, init.signal);
    }
    calls.reads++;
    return calls.ready ? Response.json({}) : denied();
  });
  return calls;
}

test("过时提示和并发 403 共享握手，400 换种子一次，每次只报本轮耗时", async t => {
  const calls = browser(t, n => n === 1 ? Response.json({ error: "校验失败", difficulty: 4 }, { status: 400 }) : Response.json({ ok: true }));
  const { fetchWithTimeout } = await page(t);
  const results = await Promise.all(["/api/diaries", "/api/profile"].map(url => fetchWithTimeout(url)));
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  assert.deepEqual(calls.inputs, ["a:0", "b:0"]);
  assert.equal(calls.seeds, 1);
  assert.equal(calls.ready, 1);
  assert.equal(calls.reads, 4);
  assert.equal(calls.posts.length, 2);
  for (const post of calls.posts) {
    assert.equal(post.counter, "0");
    assert.ok(Number.isFinite(post.solveMs) && post.solveMs >= 0);
  }
});
test("POST 断网只换新种子，重试遭拒后释放等待者，后续读不再触发自动重试", async t => {
  const calls = browser(t, n => {
    if (n === 1) throw new TypeError("offline");
    return Response.json({ error: "请先打开网站页面" }, { status: 403 });
  });
  const { fetchWithTimeout } = await page(t);
  for (let i = 0; i < 2; i++) assert.equal((await fetchWithTimeout("/api/profile")).status, 403);
  assert.deepEqual(calls.inputs, ["a:0", "b:0"]);
  assert.equal(calls.failed, 1);
  assert.equal(calls.ready, 0);
  assert.equal(calls.reads, 2);
});

test("浏览器求解无响应也能结束且不发迟到的 POST", async t => {
  const calls = browser(t, () => Response.json({ ok: true }));
  const { ensureGate } = await page(t);
  const stalled = Promise.withResolvers();
  crypto.subtle.digest.mock.mockImplementation(() => stalled.promise);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = ensureGate("denied");
  for (let i = 0; i < 4; i++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(30000);
  }
  assert.equal(calls.failed, 1);
  stalled.resolve(new Uint8Array(32).buffer);
  assert.equal(await result, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.posts.length, 0);
});
test("切网后 403 换种子；存储禁用不丢 ready，明确来源拒绝不重复提交", async t => {
  const calls = browser(t, n => n === 1 ? Response.json({ error: "请先打开网站页面" }, { status: 403 }) : Response.json({ ok: true }));
  globalThis.sessionStorage = null;
  const { ensureGate } = await page(t);
  assert.deepEqual(await Promise.all([ensureGate("mount"), ensureGate("mount")]), [true, true]);
  assert.deepEqual(calls.inputs, ["a:0", "b:0"]);
  assert.equal(calls.ready, 1);
});

test("来源拒绝终止；用户手动恢复必须拿新 seed", async t => {
  const calls = browser(t, n => n === 1 ? Response.json({ error: "请求来源异常" }, { status: 403 }) : Response.json({ ok: true }));
  const { ensureGate } = await page(t);
  assert.equal(await ensureGate("denied"), false);
  assert.equal(calls.posts.length, 1);
  assert.equal(await ensureGate("retry"), true);
  assert.deepEqual(calls.inputs, ["a:0", "b:0"]);
});

test("设备时钟偏快仍可提交服务器刚签发的种子，过期由服务端判定", async t => {
  const calls = browser(t, () => Response.json({ ok: true }));
  const { ensureGate } = await page(t);
  const skew = Date.now() + 600000;
  t.mock.method(Date, "now", () => skew);
  assert.equal(await ensureGate("denied"), true);
  assert.equal(calls.seeds, 0);
  assert.equal(calls.posts.length, 1);
});

test("非门闸 403 保留原响应，不换 seed、不重试", async t => {
  const calls = browser(t, () => assert.fail());
  const { fetchWithTimeout } = await page(t);
  fetch.mock.mockImplementation(() => Response.json({ error: "拒绝" }, { status: 403 }));
  assert.deepEqual(await (await fetchWithTimeout("/api/diaries")).json(), { error: "拒绝" });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(calls.failed, 0);
});

test("取消一个调用者不取消共享验证", async t => {
  const issued = Promise.withResolvers();
  const calls = browser(t, () => issued.promise);
  const { fetchWithTimeout } = await page(t);
  const ctrl = new AbortController();
  const a = fetchWithTimeout("/api/diaries", { signal: ctrl.signal });
  const b = fetchWithTimeout("/api/profile");
  await new Promise(resolve => setImmediate(resolve));
  ctrl.abort();
  await assert.rejects(a, { name: "AbortError" });
  issued.resolve(Response.json({ ok: true }));
  assert.equal((await b).status, 200);
  assert.equal(calls.ready, 1);
  assert.equal(calls.posts.length, 1);
});
test("签发成功但浏览器未保存 Cookie：补拉仍为门闸 403 则提示失败，阻断事件循环", async t => {
  const calls = browser(t, () => Response.json({ ok: true }));
  const { fetchWithTimeout } = await page(t);
  const wrapped = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) => url === "/api/profile" ? denied() : wrapped(url, init));
  assert.equal((await fetchWithTimeout("/api/profile")).status, 403);
  assert.equal(calls.failed, 1);
  assert.equal((await fetchWithTimeout("/api/profile")).status, 403);
  assert.equal(calls.posts.length, 1);
  assert.equal(calls.ready, 1);
});

test("请求超时中止信号，重试使用新种子", async t => {
  let first;
  const calls = browser(t, (n, signal) => {
    if (n === 2) return Response.json({ ok: true });
    first = signal;
    return new Promise(() => {});
  });
  const { ensureGate } = await page(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = ensureGate("denied");
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5001);
  assert.equal(first.aborted, true);
  assert.equal(await pending, true);
  assert.deepEqual(calls.inputs, ["a:0", "b:0"]);
});
