import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

/**
 * /api/gate/issue 路由层的策略接入（仅离线）：
 *  - shadow 模式 GET 永远返回基线 4，只触发后台日志；
 *  - adaptive 模式 GET 按策略返回 4/5，且必须持有有效 seed 才绑定 nonce；
 *  - adaptive 模式 POST 按 nonce 绑定的难度校验 PoW；未绑定仍是基线 4；
 *  - 策略层任何异常都回落基线，不让门闸 500。
 */

function solveCounter(nonce, difficulty) {
  const prefix = '0'.repeat(difficulty);
  for (let i = 0; i < 5_000_000; i++) {
    const h = createHash('sha256').update(`${nonce}:${i}`).digest('hex');
    if (h.startsWith(prefix)) return String(i);
  }
  throw new Error('no counter');
}

test('门闸兑换接口：影子和自适应两种模式的难度决策与回落（仅离线）', async t => {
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
  const env = { AUTH_SECRET: 'gate-policy-test-secret-0123456789', GATE_POLICY_MODE: 'shadow' };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { hooks.deregister(); for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  let mode = 'shadow';
  let modeThrows = false;
  let picked = 4;
  const nonceMap = new Map();
  const shadowCalls = [];
  const outcomeCalls = [];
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
      guardApiRequest: async () => null,
    },
  });
  t.mock.module(new URL('../lib/client-ip.ts', import.meta.url).href, {
    namedExports: { getClientIpFromRequest: () => '203.0.113.5' },
  });
  t.mock.module(new URL('../lib/gate-policy-store.ts', import.meta.url).href, {
    namedExports: {
      getGatePolicyMode: () => { if (modeThrows) throw new Error('policy down'); return mode; },
      logShadowGateDecision: async args => { shadowCalls.push(args); },
      chooseAdaptiveDifficulty: async args => { picked = 5; nonceMap.set(args.seedNonce, 5); return picked; },
      readNonceDifficulty: async nonce => nonceMap.get(nonce) ?? null,
      recordAdaptiveGateOutcome: async args => { outcomeCalls.push(args); },
    },
  });

  const route = await import('../app/api/gate/issue/route.ts');
  const scrapeGate = await import('../lib/scrape-gate.ts');
  const ip = '203.0.113.5';
  const seed = scrapeGate.mintSeedValue(ip);
  const seedNonce = seed.split('.')[1];

  // —— GET：shadow 永远返回 4，并触发一次后台日志 ——
  mode = 'shadow';
  let res = await route.GET(new Request('http://localhost/api/gate/issue'));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { difficulty: 4 });
  assert.equal(shadowCalls.length, 1);
  assert.equal(shadowCalls[0].botUa, false);
  await Promise.all(pending.splice(0));

  // —— GET：自适应 + 有效 seed → 返回策略选择 5 并绑定该 nonce ——
  mode = 'adaptive';
  res = await route.GET(new Request('http://localhost/api/gate/issue', { headers: { cookie: `dr_seed=${seed}` } }));
  assert.deepEqual(await res.json(), { difficulty: 5 });
  assert.equal(nonceMap.get(seedNonce), 5);

  // —— GET：自适应但没有有效 seed → 不选难度，返回基线 4 ——
  mode = 'adaptive';
  picked = 4;
  res = await route.GET(new Request('http://localhost/api/gate/issue', { headers: { cookie: 'dr_seed=bogus' } }));
  assert.deepEqual(await res.json(), { difficulty: 4 });

  // —— GET：策略层抛错 → 仍返回 200 + 基线 4 ——
  modeThrows = true;
  res = await route.GET(new Request('http://localhost/api/gate/issue'));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { difficulty: 4 });
  modeThrows = false;

  // —— POST：自适应绑定 5 → 只满足 4 个零的 counter 必须 400，并记一次失败 ——
  mode = 'adaptive';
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
      body: JSON.stringify({ counter }),
    });

  nonceMap.set(seedNonce, 5);
  const fourZeroCounter = solveCounter(seedNonce, 4);
  res = await route.POST(post(fourZeroCounter));
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: '校验失败', difficulty: 5 });
  assert.equal(outcomeCalls.at(-1).success, false);
  assert.equal(outcomeCalls.at(-1).difficulty, 5);
  await Promise.all(pending.splice(0));

  // —— POST：绑定 4（未绑定也走基线）→ 4 个零的 counter 通过并记成功 ——
  nonceMap.set(seedNonce, 4);
  res = await route.POST(post(fourZeroCounter));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(outcomeCalls.at(-1).success, true);
  assert.equal(outcomeCalls.at(-1).difficulty, 4);
  await Promise.all(pending.splice(0));

  // —— POST：shadow 模式不查 nonce，仍按基线 4 校验 ——
  mode = 'shadow';
  const seed2 = scrapeGate.mintSeedValue(ip);
  const nonce2 = seed2.split('.')[1];
  res = await route.POST(
    new Request('http://localhost/api/gate/issue', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
        origin: 'http://localhost',
        cookie: `dr_seed=${seed2}`,
      },
      body: JSON.stringify({ counter: solveCounter(nonce2, 4) }),
    })
  );
  assert.equal(res.status, 200);
  assert.equal(outcomeCalls.length, 2); // 自适应路径：失败 + 成功各记一次；shadow 不记
});
