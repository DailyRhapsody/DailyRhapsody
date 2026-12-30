import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

/**
 * 门闸影子观测（lib/gate-policy.ts + lib/gate-policy-store.ts）：
 *  - 模式只认 off / shadow，未知值回落 shadow；
 *  - 候选规则：有效 gate 不升档、违规 ≥2 推荐 5、其余 4；
 *  - 影子记录按 (UTC 日, 桶) 去重，只写一次；任何 Redis 故障都静默。
 */

test('模式解析：只有 off 是 off，其余（空/未知/shadow/adaptive）都是 shadow', async () => {
  const policy = await import('../lib/gate-policy.ts');
  assert.equal(policy.parseGatePolicyMode(undefined), 'shadow');
  assert.equal(policy.parseGatePolicyMode(''), 'shadow');
  assert.equal(policy.parseGatePolicyMode('garbage'), 'shadow');
  assert.equal(policy.parseGatePolicyMode('adaptive'), 'shadow');
  assert.equal(policy.parseGatePolicyMode(' OFF '), 'off');
  assert.equal(policy.parseGatePolicyMode('shadow'), 'shadow');
});

test('候选推荐：gate 优先、违规 ≥2 升档、其余基线、NaN 归零', async () => {
  const { recommendShadowDifficulty, GATE_VIOLATION_ESCALATE } = await import('../lib/gate-policy.ts');
  assert.equal(GATE_VIOLATION_ESCALATE, 2);
  assert.deepEqual(recommendShadowDifficulty({ hasGate: true, violations: 9 }), { difficulty: 4, reason: 'gate' });
  assert.deepEqual(recommendShadowDifficulty({ hasGate: false, violations: 0 }), { difficulty: 4, reason: 'baseline' });
  assert.deepEqual(recommendShadowDifficulty({ hasGate: false, violations: 1 }), { difficulty: 4, reason: 'baseline' });
  assert.deepEqual(recommendShadowDifficulty({ hasGate: false, violations: 2 }), { difficulty: 5, reason: 'violations' });
  assert.deepEqual(recommendShadowDifficulty({ hasGate: false, violations: Number.NaN }), { difficulty: 4, reason: 'baseline' });
});

test('store：影子写入、每日每桶去重、汇总、off 不写、故障静默（仅离线）', async t => {
  const hooks = registerHooks({
    resolve(s, c, n) {
      if (s.startsWith('@/')) return n(new URL(`../${s.slice(2)}.ts`, import.meta.url).href, c);
      if (s.startsWith('./') || s.startsWith('../')) {
        try { return n(s, c); } catch { return n(s + '.ts', c); }
      }
      return n(s, c);
    },
  });
  const env = { UPSTASH_REDIS_REST_URL: 'https://redis.test.invalid', UPSTASH_REDIS_REST_TOKEN: 'test-token', GATE_POLICY_MODE: '' };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { hooks.deregister(); for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  const kv = new Map();
  const pending = [];
  t.mock.module('@vercel/functions', { namedExports: {waitUntil: p => pending.push(p)} });
  const ttls = [];
  const calls = [];
  let failRedis = false;
  const dead = async () => { throw new Error('down'); };
  t.mock.module('@upstash/redis', { namedExports: { Redis: class {
    async get(k) { if (failRedis) await dead(); calls.push(['get', k]); return structuredClone(kv.get(k) ?? null); }
    async set(k, v, opts = {}) {
      if (failRedis) await dead();
      calls.push(['set', k, opts?.nx ? 'nx' : '']);
      if (opts.nx && kv.has(k)) return null;
      kv.set(k, structuredClone(v));
      if (opts.ex) ttls.push([k, opts.ex]);
      return 'OK';
    }
    async hset(k, obj) {
      if (failRedis) await dead();
      const cur = kv.get(k) instanceof Map ? kv.get(k) : new Map();
      let added = 0;
      for (const [f, v] of Object.entries(obj)) { if (!cur.has(f)) added++; cur.set(f, v); }
      kv.set(k, cur);
      return added;
    }
    multi() {
      return {
        lpush(k, value) { calls.push(['lpush', k, value]); return this; },
        ltrim(k, a, b) { calls.push(['ltrim', k, a, b]); return this; },
        expire(k, s) { calls.push(['expire', k, s]); return this; },
        async exec() { if (failRedis) await dead(); },
      };
    }
    async hgetall(k) {
      if (failRedis) await dead();
      const cur = kv.get(k);
      if (!(cur instanceof Map)) return {};
      return Object.fromEntries([...cur.entries()].map(([f, v]) => [f, clone(v)]));
    }
    async expire(k, s) { if (failRedis) await dead(); ttls.push([k, s]); return 1; }
  } } });

  const store = await import('../lib/gate-policy-store.ts');
  assert.equal(store.getGatePolicyMode(), 'shadow'); // 空值默认 shadow
  assert.equal(store.gatePolicyRedisConfigured(), true);

  assert.equal(await store.readViolationCount('203.0.113.9'), 0);
  kv.set('dr:viol:203.0.113.9', '3');
  assert.equal(await store.readViolationCount('203.0.113.9'), 3);
  assert.equal(await store.readViolationCount(''), 0);
  assert.equal(await store.readViolationCount('unknown'), 0);

  // 第一次写：violations=3 → 推荐 5，写 hash 与 TTL
  await store.logShadowGateDecision({ clientIp: '203.0.113.9', hasGate: false, bucket: 'b1' });
  const day = store.shadowDayKey();
  const hashKey = `dr:gatepolicy:shadow:${day}`;
  const hash = kv.get(hashKey);
  assert.ok(hash instanceof Map && hash.has('b1'));
  const rec = JSON.parse(hash.get('b1'));
  assert.deepEqual(rec, { v: 1, rec: 5, reason: 'violations', f: { hasGate: false, violations: 3 }, ts: rec.ts });
  assert.ok(ttls.some(([k, s]) => k === hashKey && s === 14 * 24 * 3600));
  const seenKey = `dr:gatepolicy:seen:${day}:b1`;
  assert.equal(kv.get(seenKey), '1');
  assert.ok(ttls.some(([k, s]) => k === seenKey && s === 24 * 3600));

  // 同日同桶第二次：SET NX 失败直接返回，不读 viol、不再 hset
  const before = JSON.stringify([...hash.entries()]);
  calls.length = 0;
  await store.logShadowGateDecision({ clientIp: '203.0.113.9', hasGate: false, bucket: 'b1' });
  assert.equal(calls.filter(c => c[0] === 'get' || c[0] === 'hset').length, 0);
  assert.equal(JSON.stringify([...(kv.get(hashKey)?.entries() ?? [])]), before);

  // 另一桶 hasGate=true → 推荐 4；新字段加入时顺带把 hash TTL 刷新一次（每桶每日最多一次）
  ttls.length = 0;
  await store.logShadowGateDecision({ clientIp: '203.0.113.9', hasGate: true, bucket: 'b2' });
  assert.equal(JSON.parse(kv.get(hashKey).get('b2')).rec, 4);
  assert.equal(JSON.parse(kv.get(hashKey).get('b2')).reason, 'gate');
  assert.equal(ttls.filter(([k]) => k === hashKey).length, 1);

  // 汇总
  const sum = await store.summarizeShadowDay(day);
  assert.equal(sum.buckets, 2);
  assert.equal(sum.recommendedHigher, 1);
  assert.equal(sum.recommendedBaseline, 1);
  assert.deepEqual(sum.reasons, { violations: 1, gate: 1 });
  assert.equal(sum.violationsPositive, 2); // 两条记录都带同一 IP 的 violations=3 特征

  // REST 客户端可能已解析 hash 中的 JSON，不能重复解析后静默漏计。
  const hashRows = kv.get(hashKey);
  hashRows.set('b1', JSON.parse(hashRows.get('b1')));
  hashRows.set('broken', '{');
  hashRows.set('unknown', {v: 1, rec: 4, reason: 'unknown'});
  assert.equal((await store.summarizeShadowDay(day)).buckets, 2);
  assert.equal((await store.summarizeShadowDay(day)).recommendedHigher, 1);
  const req = new Request('https://example.org/blog?q=private', {headers: {'x-vercel-forwarded-for':'203.0.113.9'}});
  const response = new Response('secret body');
  const key = `dr:powgate:events:${day}`;
  calls.length = 0;
  assert.equal(store.observeGateResponse(req, 'list', response, {count: 12, bytes: 321}), response);
  assert.equal(store.observeGateResponse(req, 'verify', response, {solveMs: 113.6}), response);
  await Promise.all(pending.splice(0));
  assert.deepEqual(calls[1], ['ltrim', key, 0, 1999]);
  assert.deepEqual(calls[2], ['expire', key, 14*86400]);
  const [one, two] = calls.filter(c => c[0] === 'lpush').map(c => JSON.parse(c[2]));
  assert.equal(one.count, 12);
  assert.equal(one.bytes, 321);
  assert.equal(two.solveMs, 114);
  assert.equal(one.status, 200);
  assert.doesNotMatch(JSON.stringify(one), /203\.0|private|secret/);
  assert.equal(await response.text(), 'secret body');
  kv.set(`dr:powgate:report:${day}`, {day, mode:'shadow'});
  assert.equal((await store.readPowgateReport(day)).day, day);
  // off 模式不写
  process.env.GATE_POLICY_MODE = 'off';
  assert.equal(store.getGatePolicyMode(), 'off');
  calls.length = 0;
  await store.logShadowGateDecision({ clientIp: '203.0.113.10', hasGate: false, bucket: 'b3' });
  assert.equal(calls.length, 0);
  store.observeGateResponse(req, 'verify', response);
  assert.equal(pending.length, 0);
  assert.equal(kv.get(hashKey).has('b3'), false);
  process.env.GATE_POLICY_MODE = '';

  // 故障静默
  failRedis = true;
  assert.equal(store.observeGateResponse(req, 'verify', response), response);
  await Promise.all(pending.splice(0));
  assert.equal(await store.readPowgateReport(day), null);
  assert.equal(await store.readViolationCount('203.0.113.9'), 0);
  await store.logShadowGateDecision({ clientIp: '203.0.113.9', hasGate: false, bucket: 'b9' });
  assert.equal(await store.summarizeShadowDay(day), null);
});

function clone(v) { return v instanceof Map ? new Map(v) : structuredClone(v); }
