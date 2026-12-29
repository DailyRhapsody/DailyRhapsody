import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { Socket } from 'node:net';
import { test } from 'node:test';

/**
 * 每日一句接口（方案 B：公开博客原话摘取）：
 * 每天只生成一次、并发不重复计费、非原文编造句被拒、失败冷却、公开包与回避清单隔离。全部离线。
 */
test('每日一句接口：公开原文摘取、逐字保真拦截、缓存一整天、失败冷却（仅离线）', async t => {
  const hooks = registerHooks({
    resolve(s, c, n) {
      return n(
        s === 'next/server'
          ? 'next/server.js'
          : s.startsWith('@/')
            ? new URL(`../${s.slice(2)}.ts`, import.meta.url).href
            : s,
        c,
      );
    },
  });
  const blocked = () => {
    throw new Error('Real network forbidden');
  };
  const fetchMock = t.mock.method(globalThis, 'fetch', blocked);
  const connectMock = t.mock.method(Socket.prototype, 'connect', blocked);
  const env = {
    UPSTASH_REDIS_REST_URL: 'https://redis.test.invalid',
    UPSTASH_REDIS_REST_TOKEN: 'test-token',
    NEXT_PUBLIC_PET_MODE: 'public',
  };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    hooks.deregister();
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(connectMock.mock.callCount(), 0);
  });

  const db = new Map();
  const exps = [];
  let modelCalls = 0;
  let modelReply = '突然有一刻明白，兜底是与其他的制度冲突的。';
  let lastSystemPrompt = '';
  let loadArgs = [];
  let modelFails = false;
  let configured = true;
  let mockDiaries = [];

  const defaultDiaries = () => [
    {
      id: 'pub-1',
      date: '2025-08-01',
      isPublic: true,
      tags: ['工作'],
      summary: '以前只知兜底就是解决难题。突然有一刻明白，兜底是与其他的制度冲突的。',
    },
    {
      id: 'priv-1',
      date: '2025-08-02',
      isPublic: false,
      tags: ['工作'],
      summary: '私密哨兵内容，绝不能出现在提示词或输出里。',
    },
    {
      id: 'avoid-tag-1',
      date: '2025-08-03',
      isPublic: true,
      tags: ['爱情'],
      summary: '回避标签哨兵内容，绝不能出现在提示词或输出里。',
    },
    {
      id: 'avoid-id-1',
      date: '2025-08-04',
      isPublic: true,
      tags: ['工作'],
      summary: '回避ID哨兵内容，绝不能出现在提示词或输出里。',
    },
  ];

  t.mock.module(new URL('../lib/notion.ts', import.meta.url).href, {
    namedExports: {
      getCachedDiaries: async () => mockDiaries,
    },
  });
  t.mock.module(new URL('../lib/persona/store.ts', import.meta.url).href, {
    namedExports: {
      loadPersona: async preferOwner => {
        loadArgs.push(preferOwner);
        return {
          tier: 'public',
          identity: '公开画像本人',
          voice: '直接',
          logic: '先看约束',
          memory: '在工厂待过',
          boundaries: '不谈家事',
          exemplars: [],
          notes: [],
          starters: [],
          avoidTags: ['爱情'],
          avoidIds: ['avoid-id-1'],
        };
      },
    },
  });
  t.mock.module(new URL('../lib/persona/llm.ts', import.meta.url).href, {
    namedExports: {
      isLlmConfigured: () => configured,
      streamChat: async opts => {
        modelCalls++;
        lastSystemPrompt = opts.system;
        assert.equal(opts.strict, true, '一句话也要等协议正常收尾');
        assert(opts.messages[0].content);
        if (modelFails) throw new Error('upstream down');
        const text = typeof modelReply === 'function' ? modelReply() : modelReply;
        return new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(text));
            c.close();
          },
        });
      },
    },
  });
  t.mock.module('@upstash/redis', {
    namedExports: {
      Redis: class {
        async get(k) {
          return db.has(k) ? structuredClone(db.get(k)) : null;
        }
        async set(k, v, opts) {
          if (opts?.nx && db.has(k)) return null;
          db.set(k, structuredClone(v));
          if (typeof opts?.ex === 'number') exps.push([k, opts.ex]);
          return 'OK';
        }
        async eval(_, [key], [token]) {
          return db.get(key) === token ? Number(db.delete(key)) : 0;
        }
      },
    },
  });
  t.mock.module(new URL('../lib/request-guard.ts', import.meta.url).href, {
    namedExports: { guardApiRequest: async () => null, withAntiScrapeHeaders: r => r },
  });

  const { GET } = await import('../app/api/persona/daily-quote/route.ts');
  const { dailyQuoteKey, dailyQuoteLockKey, todayInBeijing } = await import('../lib/persona/daily-quote.ts');
  const date = todayInBeijing();
  const call = () => GET(new Request('http://local.test/api/persona/daily-quote'));
  const reset = () => {
    db.clear();
    exps.length = 0;
    modelCalls = 0;
    modelReply = '兜底是与其他的制度冲突的。';
    lastSystemPrompt = '';
    loadArgs = [];
    modelFails = false;
    configured = true;
    mockDiaries = defaultDiaries();
    process.env.NEXT_PUBLIC_PET_MODE = 'public';
  };

  await t.test('首次摘取原句并写缓存；私密与回避文章绝不进提示词；后续请求只读缓存', async () => {
    reset();
    const first = await call();
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { date, text: '兜底是与其他的制度冲突的。' });
    assert.equal(modelCalls, 1);
    assert.deepEqual(loadArgs, [false], '只能用 public 包，不能顺手取 owner');
    assert(!lastSystemPrompt.includes('私密哨兵内容'));
    assert(!lastSystemPrompt.includes('回避标签哨兵内容'));
    assert(!lastSystemPrompt.includes('回避ID哨兵内容'));
    const ttl = exps.find(([k]) => k === dailyQuoteKey(date))?.[1] ?? 0;
    assert(ttl > 3_600 && ttl <= 86_400 + 3_600, `TTL 应到次日零点，实际 ${ttl}`);
    const second = await call();
    assert.equal(second.status, 200);
    assert.equal(modelCalls, 1, '缓存命中不该再生成');
    assert.equal(db.has(dailyQuoteLockKey(date)), false);
  });

  await t.test('模型擅自编句且原文无可兜底独立句时：不落盘并进冷却', async () => {
    reset();
    // 只有无法独立兜底的举例残片
    mockDiaries = [{ id: 'frag-1', date: '2025-08-01', isPublic: true, tags: [], summary: '比如：这里只是一行未完的冒号举例' }];
    modelReply = '这是模型凭空编出来的一句人生感悟。';
    assert.equal((await call()).status, 204);
    assert.equal(modelCalls, 1);
    assert.equal(db.has(dailyQuoteKey(date)), false, '假句子绝不能落盘');
    assert.equal(db.get(`${dailyQuoteKey(date)}:cooldown`), '1');
    assert.equal((await call()).status, 204);
    assert.equal(modelCalls, 1, '冷却期内不再烧调用');
  });

  await t.test('模型故障但当天文章有完整原句时：确定性原文兜底保住展示', async () => {
    reset();
    modelFails = true;
    const res = await call();
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      date,
      text: '以前只知兜底就是解决难题。突然有一刻明白，兜底是与其他的制度冲突的。',
    });
  });

  await t.test('并发：锁被别的实例占着时不排队、不调用模型', async () => {
    reset();
    db.set(dailyQuoteLockKey(date), 'other-instance');
    const res = await call();
    assert.equal(res.status, 204);
    assert.equal(modelCalls, 0);
    assert.equal(db.has(dailyQuoteLockKey(date)), true, '不能替别人释放锁');
  });

  await t.test('公开文章缓存为空时静默返回 204，且不调用模型', async () => {
    reset();
    mockDiaries = [];
    assert.equal((await call()).status, 204);
    assert.equal(modelCalls, 0);
  });

  await t.test('模型未配置时直接走确定性原句提取，不加分布式生成锁', async () => {
    reset();
    configured = false;
    mockDiaries = [{ id: 'short-1', date: '2025-07-10', isPublic: true, tags: ['工作'], summary: '领导可以知错就改，但不会认错。' }];
    const res = await call();
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { date, text: '领导可以知错就改，但不会认错。' });
    assert.equal(modelCalls, 0);
  });

  await t.test('数字人关闭时接口不存在', async () => {
    reset();
    process.env.NEXT_PUBLIC_PET_MODE = 'off';
    const res = await call();
    assert.equal(res.status, 404);
    assert.equal(modelCalls, 0);
  });
});
