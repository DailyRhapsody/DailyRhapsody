import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

/**
 * 门闸难度策略（lib/gate-policy.ts）：
 *  - 难度只在 4..5 之间，不降到基线以下；
 *  - 有效 gate / 冷却期 / 违规桶三类护栏；
 *  - Thompson 采样在「4 档反复失败后」应转向 5 档。
 */

const policy = await import('../lib/gate-policy.ts');

/** 确定性 32-bit PRNG（mulberry32），让采样测试可复现 */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('模式解析：空值/未知回落 shadow，显式值原样返回', () => {
  assert.equal(policy.parseGatePolicyMode(undefined), 'shadow');
  assert.equal(policy.parseGatePolicyMode(''), 'shadow');
  assert.equal(policy.parseGatePolicyMode('garbage'), 'shadow');
  assert.equal(policy.parseGatePolicyMode('OFF'), 'off');
  assert.equal(policy.parseGatePolicyMode(' adaptive '), 'adaptive');
});

test('臂状态解析：坏 JSON / 缺字段 / 非法数值回落先验', () => {
  const base = policy.emptyGateArmState();
  assert.deepEqual(policy.parseGateArmState('not json'), base);
  assert.deepEqual(policy.parseGateArmState(null), base);
  const parsed = policy.parseGateArmState('{"arms":{"4":[10,2],"5":["x",1]},"raisedAt":123}');
  assert.deepEqual(parsed.arms['4'], [10, 2]);
  assert.deepEqual(parsed.arms['5'], policy.GATE_ARM_PRIOR['5']);
  assert.equal(parsed.raisedAt, 123);
});

test('护栏：有效 gate 不升档；违规 ≥2 直接 5；冷却期内不因 bandit 升档', () => {
  const rng = seeded(1);
  const state = policy.emptyGateArmState();
  // 即便 5 档后验被推到极高，带有效 gate 的请求仍停 4
  state.arms['5'] = [100, 1];
  assert.deepEqual(
    policy.recommendGateDifficulty({ hasGate: true, botUa: false, violations: 5 }, state, 1_000_000, rng),
    { difficulty: 4, reason: 'gate' }
  );
  assert.deepEqual(
    policy.recommendGateDifficulty({ hasGate: false, botUa: true, violations: 2 }, state, 1_000_000, rng),
    { difficulty: 5, reason: 'violations' }
  );
  // 冷却期：假设 4 档已彻底失败、5 档完美，且刚升档 10 分钟
  const failing = { arms: { '4': [0.1, 50], '5': [50, 0.1] }, raisedAt: 900_000 };
  for (let i = 0; i < 50; i++) {
    const d = policy.recommendGateDifficulty({ hasGate: false, botUa: false, violations: 0 }, failing, 1_000_000, rng);
    assert.equal(d.difficulty, 4);
    assert.equal(d.reason, 'cooldown');
  }
  // 冷却结束后恢复 bandit 选择 5
  const after = policy.recommendGateDifficulty({ hasGate: false, botUa: false, violations: 0 }, failing, 900_000 + policy.GATE_UPGRADE_COOLDOWN_MS + 1, rng);
  assert.equal(after.difficulty, 5);
});

test('Thompson 采样：先验偏向基线；4 档反复失败后转向 5 档', () => {
  const rng = seeded(7);
  const fresh = policy.emptyGateArmState();
  let picks4 = 0;
  for (let i = 0; i < 400; i++) {
    if (policy.recommendGateDifficulty({ hasGate: false, botUa: false, violations: 0 }, fresh, Date.now(), rng).difficulty === 4) picks4++;
  }
  assert.ok(picks4 > 300, `fresh state should mostly pick 4, got ${picks4}/400`);

  // 模拟该桶在 4 档连续失败（PoW 失败 → success=false），5 档成功后验上升
  let s = policy.emptyGateArmState();
  for (let i = 0; i < 12; i++) s = policy.applyGateOutcome(s, 4, false, 1000 * i);
  for (let i = 0; i < 12; i++) s = policy.applyGateOutcome(s, 5, true, 1000 * (i + 20));
  // 清掉冷却，单看 bandit 倾向
  s = { ...s, raisedAt: 0 };
  let picks5 = 0;
  for (let i = 0; i < 400; i++) {
    if (policy.recommendGateDifficulty({ hasGate: false, botUa: false, violations: 0 }, s, 10_000_000, rng).difficulty === 5) picks5++;
  }
  assert.ok(picks5 > 300, `after failures on 4, should mostly pick 5, got ${picks5}/400`);
});

test('结果更新：只改对应臂，奖励 = 成功 ? 1-成本 : 0；选到 5 记 raisedAt', () => {
  let s = policy.emptyGateArmState();
  const [a4, b4] = s.arms['4'];
  s = policy.applyGateOutcome(s, 4, true, 5000);
  assert.deepEqual(s.arms['4'], [a4 + 1, b4]);
  assert.equal(s.raisedAt, 0);

  s = policy.applyGateOutcome(s, 5, false, 6000);
  assert.deepEqual(s.arms['5'], [1, 2]); // 失败：alpha 不变，beta +1
  assert.equal(s.raisedAt, 6000);

  s = policy.applyGateOutcome(s, 5, true, 7000);
  assert.ok(Math.abs(s.arms['5'][0] - (1 + 1 - policy.GATE_ARM_COST[5])) < 1e-9);
  assert.equal(s.raisedAt, 7000);
  // 难度越界按 5 归档
  const s2 = policy.applyGateOutcome(s, 9, false, 8000);
  assert.equal(s2.raisedAt, 8000);
});

test('成本常数：d=4 与 d=5 的期望哈希量相差 16 倍', () => {
  assert.equal(policy.expectedHashesForDifficulty(4), 65536);
  assert.equal(policy.expectedHashesForDifficulty(5), 1048576);
  assert.equal(policy.GATE_MIN_DIFFICULTY, 4);
  assert.equal(policy.GATE_MAX_DIFFICULTY, 5);
});

/**
 * 存储适配（lib/gate-policy-store.ts）：用内存 Redis mock，覆盖影子写入、
 * 失败静默、自适应 nonce 绑定、臂更新与汇总。
 */
test('store：影子日志、自适应 nonce 绑定、臂更新与汇总（仅离线）', async t => {
  const hooks = registerHooks({
    resolve(s, c, n) {
      if (s.startsWith('@/')) return n(new URL(`../${s.slice(2)}.ts`, import.meta.url).href, c);
      if (s.startsWith('./') || s.startsWith('../')) {
        try { return n(s, c); } catch { return n(s + '.ts', c); }
      }
      return n(s, c);
    },
  });
  const env = { UPSTASH_REDIS_REST_URL: 'https://redis.test.invalid', UPSTASH_REDIS_REST_TOKEN: 'test-token', GATE_POLICY_MODE: 'shadow' };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { hooks.deregister(); for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  const kv = new Map();
  const ttls = [];
  let failRedis = false;
  const dead = async () => { throw new Error('down'); };
  t.mock.module('@upstash/redis', { namedExports: { Redis: class {
    async get(k) { if (failRedis) await dead(); return structuredClone(kv.get(k) ?? null); }
    async set(k, v, opts) { if (failRedis) await dead(); kv.set(k, structuredClone(v)); if (opts?.ex) ttls.push([k, opts.ex]); return 'OK'; }
    async hset(k, obj) {
      if (failRedis) await dead();
      const cur = kv.get(k) instanceof Map ? kv.get(k) : new Map();
      for (const [f, v] of Object.entries(obj)) cur.set(f, v);
      kv.set(k, cur);
      return Object.keys(obj).length;
    }
    async hgetall(k) {
      if (failRedis) await dead();
      const cur = kv.get(k);
      if (!(cur instanceof Map)) return {};
      return Object.fromEntries([...cur.entries()].map(([f, v]) => [f, structuredClone(v)]));
    }
    async expire(k, s) { if (failRedis) await dead(); ttls.push([k, s]); return 1; }
  } } });

  const store = await import('../lib/gate-policy-store.ts');
  assert.equal(store.getGatePolicyMode(), 'shadow');
  assert.equal(store.gatePolicyRedisConfigured(), true);

  // 违规计数读取：无键 → 0；有键 → 数字
  assert.equal(await store.readViolationCount('203.0.113.9'), 0);
  kv.set('dr:viol:203.0.113.9', '3');
  assert.equal(await store.readViolationCount('203.0.113.9'), 3);

  // 影子模式：写当日 hash，记录推荐；不改任何别的东西
  await store.logShadowGateDecision({ clientIp: '203.0.113.9', hasGate: false, botUa: false, bucket: 'b1' });
  const day = store.shadowDayKey();
  const raw = await kv.get(`dr:gatepolicy:shadow:${day}`);
  assert.ok(raw instanceof Map && raw.has('b1'));
  const rec = JSON.parse(raw.get('b1'));
  assert.equal(rec.v, 1);
  assert.equal(rec.f.violations, 3);
  assert.ok(rec.rec === 4 || rec.rec === 5);
  assert.ok(ttls.some(([k, s]) => k === `dr:gatepolicy:shadow:${day}` && s === 14 * 24 * 3600));

  // 汇总
  const sum = await store.summarizeShadowDay(day);
  assert.equal(sum.buckets, 1);
  assert.equal(sum.recommendedHigher + sum.recommendedBaseline, 1);
  assert.equal(sum.violationsPositive, 1);

  // off 模式不写
  process.env.GATE_POLICY_MODE = 'off';
  const before = JSON.stringify([...(kv.get(`dr:gatepolicy:shadow:${day}`)?.entries() ?? [])]);
  await store.logShadowGateDecision({ clientIp: '203.0.113.10', hasGate: false, botUa: false, bucket: 'b2' });
  assert.equal(JSON.stringify([...(kv.get(`dr:gatepolicy:shadow:${day}`)?.entries() ?? [])]), before);

  // 自适应模式：nonce 绑定 + 读取 + 臂更新
  process.env.GATE_POLICY_MODE = 'adaptive';
  kv.set('dr:viol:203.0.113.11', 2); // 违规 ≥2 → 策略返回 5
  const picked = await store.chooseAdaptiveDifficulty({ clientIp: '203.0.113.11', hasGate: false, botUa: true, bucket: 'b3', seedNonce: 'nonce-abc' });
  assert.equal(picked, 5);
  assert.equal(kv.get('dr:gatepolicy:nonce:nonce-abc'), '5');
  assert.ok(ttls.some(([k, s]) => k === 'dr:gatepolicy:nonce:nonce-abc' && s === 300));
  assert.equal(await store.readNonceDifficulty('nonce-abc'), 5);
  assert.equal(await store.readNonceDifficulty('missing'), null);
  kv.set('dr:gatepolicy:nonce:bad', '6');
  assert.equal(await store.readNonceDifficulty('bad'), null);

  await store.recordAdaptiveGateOutcome({ bucket: 'b3', difficulty: 5, success: true });
  const arms = JSON.parse(kv.get('dr:gatepolicy:arms:b3'));
  assert.ok(arms.arms['5'][0] > 1, 'success should raise alpha of arm 5');
  assert.ok(arms.raisedAt > 0);

  // 失败静默：Redis 抛错时各函数返回安全值
  failRedis = true;
  assert.equal(await store.readViolationCount('203.0.113.9'), 0);
  await store.logShadowGateDecision({ clientIp: '203.0.113.9', hasGate: false, botUa: false, bucket: 'b1' });
  assert.equal(await store.chooseAdaptiveDifficulty({ clientIp: 'x', hasGate: false, botUa: false, bucket: 'b', seedNonce: 'n' }), null);
  assert.equal(await store.readNonceDifficulty('nonce-abc'), null);
  await store.recordAdaptiveGateOutcome({ bucket: 'b', difficulty: 5, success: true });
  assert.equal(await store.summarizeShadowDay(day), null);
});
