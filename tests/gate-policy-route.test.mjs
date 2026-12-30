import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

/**
 * /api/gate/issue 路由层的影子观测接入（仅离线）：
 *  - GET 永远返回基线 4（不限流、状态码不变）；
 *  - shadow 模式只在携带有效 dr_seed 时触发一次后台日志（waitUntil，不等待）；
 *  - off 模式不触发日志；策略层抛错仍返回 200 + 4；
 *  - POST 协议完全保持原样（基线 4 校验）。
 */

test('管理员才可读取已完成的前日 PowgateAgent 报告', async t => {
  const hooks = registerHooks({ resolve(s, c, n) {
    if (s === 'next/server') return n('next/server.js', c);
    if (s.startsWith('@/')) return n(new URL(`../${s.slice(2)}.ts`, import.meta.url).href, c);
    return n(s, c);
  }});
  t.after(() => hooks.deregister());
  let admin = false;
  let reads = 0;
  t.mock.module(new URL('../lib/auth.ts', import.meta.url).href, {namedExports:{isAdmin: async () => admin}});
  t.mock.module(new URL('../lib/same-origin.ts', import.meta.url).href, {namedExports:{rejectCrossSiteWrite: () => null}});
  t.mock.module(new URL('../lib/gate-policy-store.ts', import.meta.url).href, {namedExports: {
    shadowDayKey: () => '2026-12-03', summarizeShadowDay: async date => ({date, buckets: 11}),
    readPowgateReport: async day => {reads++; return {day, mode:'shadow'};},
  }});
  const {GET} = await import('../app/api/admin/gate-policy/route.ts');
  const req = new Request('https://example.org/api/admin/gate-policy?date=2026-12-02');
  assert.equal((await GET(req)).status, 401);
  assert.equal(reads, 0);
  admin = true;
  const result = await GET(req);
  assert.match(result.headers.get('Cache-Control'), /no-store/);
  assert.deepEqual(await result.json(), {date:'2026-12-02', buckets:11, powgate:{day:'2026-12-02',mode:'shadow'}});
});

function solveCounter(nonce, difficulty) {
  const prefix = '0'.repeat(difficulty);
  for (let i = 0; i < 5_000_000; i++) {
    const h = createHash('sha256').update(`${nonce}:${i}`).digest('hex');
    if (h.startsWith(prefix)) return String(i);
  }
  throw new Error('no counter');
}

test('门闸兑换接口：GET 影子观测的触发条件、限流与回落，POST 保持原样（仅离线）', async t => {
  const hooks = registerHooks({
    resolve(s, c, n) {
      if (s === 'next/server') return n('next/server.js', c);
      if (s.startsWith('@/')) return n(new URL(`../${s.slice(2)}.ts`, import.meta.url).href, c);
      if (s.startsWith('./') || s.startsWith('../')) {
        try { return n(s, c); } catch { return n(s + '.ts', c); }
      }
      return n(s, c);
    },
  });
  const env = { AUTH_SECRET: 'gate-policy-test-secret-0123456789' };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { hooks.deregister(); for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  let mode = 'shadow';
  let modeThrows = false;
  let guardResult = null;
  const shadowCalls = [];
  const events = [];
  const guardCalls = [];
  const pending = [];

  t.mock.module('@vercel/functions', { namedExports: { waitUntil: p => { pending.push(p); } } });
  t.mock.module(new URL('../lib/honeypot.ts', import.meta.url).href, {
    namedExports: { markNonceUsed: async () => true, recordViolation: async () => {} },
  });
  t.mock.module(new URL('../lib/request-guard.ts', import.meta.url).href, {
    namedExports: {
      withAntiScrapeHeaders: r => r,
      isLikelyBotUserAgent: () => false,
      checkOriginOrReferer: () => true,
      guardApiRequest: async (req, opts) => { guardCalls.push(opts); return guardResult; },
    },
  });
  t.mock.module(new URL('../lib/client-ip.ts', import.meta.url).href, {
    namedExports: { getClientIpFromRequest: () => '203.0.113.5' },
  });
  t.mock.module(new URL('../lib/gate-policy-store.ts', import.meta.url).href, {
    namedExports: {
      getGatePolicyMode: () => { if (modeThrows) throw new Error('policy down'); return mode; },
      logShadowGateDecision: async args => { shadowCalls.push(args); },
      observeGateResponse: (_req, kind, response, info) => {
        events.push([kind, response.status, info?.solveMs]);
        return response;
      },
    },
  });

  const route = await import('../app/api/gate/issue/route.ts');
  const scrapeGate = await import('../lib/scrape-gate.ts');
  const ip = '203.0.113.5';
  const seed = scrapeGate.mintSeedValue(ip);
  const seedNonce = seed.split('.')[1];

  // —— GET：shadow + 有效 seed → 返回 4，触发一次影子日志（参数正确），限流为宽松模式 ——
  mode = 'shadow';
  let res = await route.GET(new Request('http://localhost/api/gate/issue', { headers: { cookie: `dr_seed=${seed}` } }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { difficulty: 4 });
  assert.equal(shadowCalls.length, 1);
  assert.equal(shadowCalls[0].clientIp, ip);
  assert.equal(shadowCalls[0].hasGate, false);
  assert.equal(typeof shadowCalls[0].bucket, 'string');
  assert.equal(shadowCalls[0].bucket.length, 16);
  // waitUntil 是滞后记录：此刻 pending 已被登记，而响应已返回
  assert.equal(pending.length, 1);
  await Promise.all(pending.splice(0));

  // —— GET：无 seed / 坏 seed → 仍返回 4，但不触发影子日志 ——
  for (const cookie of [undefined, 'dr_seed=bogus']) {
    shadowCalls.length = 0;
    res = await route.GET(new Request('http://localhost/api/gate/issue', { headers: cookie ? { cookie } : {} }));
    assert.deepEqual(await res.json(), { difficulty: 4 });
    assert.equal(shadowCalls.length, 0);
  }

  // —— GET：mode=off → 不调用限流、不触发日志 ——
  mode = 'off';
  guardCalls.length = 0;
  shadowCalls.length = 0;
  res = await route.GET(new Request('http://localhost/api/gate/issue', { headers: { cookie: `dr_seed=${seed}` } }));
  assert.deepEqual(await res.json(), { difficulty: 4 });
  assert.equal(shadowCalls.length, 0);
  assert.equal(pending.length, 0);

  // —— GET：策略层抛错 → 吞掉，仍返回 200 + 4 ——
  modeThrows = true;
  res = await route.GET(new Request('http://localhost/api/gate/issue'));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { difficulty: 4 });
  modeThrows = false;

  // —— POST：协议与基线保持一致（4 位零 counter 通过；错误 counter 返回 400 + difficulty 4） ——
  const post = counter =>
    new Request('http://localhost/api/gate/issue', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
        origin: 'http://localhost',
        cookie: `dr_seed=${seed}`,
      },
      body: JSON.stringify({ counter, solveMs: 187 }),
    });

  res = await route.POST(post('0'));
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: '校验失败', difficulty: 4 });

  res = await route.POST(post(solveCounter(seedNonce, 4)));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.ok(res.cookies.get('dr_gate')?.value, '应签发 dr_gate');
  assert.deepEqual(events, [['challenge', 200, undefined], ['verify', 400, 187], ['verify', 200, 187]]);
  guardResult = new Response('busy', {status: 429});
  assert.equal((await route.POST(post('wrong'))).status, 429);
  assert.deepEqual(events.at(-1), ['verify', 429, undefined]);
});
