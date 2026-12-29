import assert from 'node:assert/strict';
import { test } from 'node:test';

/**
 * 每日一句（方案 B：公开博客原话摘取）：
 * 隐私与回避标签过滤、按日互质步长轮换、代码级逐字保真校验（防 AI 改词）、确定性原句兜底。
 */

const {
  DAILY_QUOTE_MAX_CHARS,
  DAILY_QUOTE_VERSION,
  cleanDiaryText,
  dailyQuoteKey,
  dailyQuoteLockKey,
  dailyQuotePrompt,
  extractFallbackQuote,
  filterQuoteDiaries,
  isVerbatimFromSources,
  parseDailyQuote,
  pickDailySources,
  secondsUntilNextBeijingDay,
  todayInBeijing,
} = await import('../lib/persona/daily-quote.ts');

const sampleDiaries = [
  { id: 'p1', date: '2025-07-10', isPublic: true, tags: ['工作'], summary: '领导可以知错就改，但不会认错。\n\n#工作' },
  { id: 'p2', date: '2025-07-28', isPublic: true, tags: ['成长'], summary: '成事，得学会低头。变革，得先会过渡。比如一家公司流程不合理，也得先在现状下过渡。' },
  { id: 'p3', date: '2025-08-01', isPublic: true, tags: ['工作'], summary: '以前只知兜底。突然有一刻明白，兜底是与其他的制度冲突的。' },
  { id: 'p4', date: '2025-08-21', isPublic: true, tags: ['工作'], summary: '产品与公司，相比于以往，进步是容易的。但相比于头部，超越是不容易的。' },
  { id: 'priv1', date: '2025-09-01', isPublic: false, tags: ['工作'], summary: '私密文章绝不能进池子。' },
  { id: 'avoidTag1', date: '2025-09-02', isPublic: true, tags: ['爱情'], summary: '带回避标签的公开文章不进池子。' },
  { id: 'avoidId1', date: '2025-09-03', isPublic: true, tags: ['工作'], summary: '按 id 逐篇排除的文章不进池子。' },
  { id: 'dream1', date: '2025-11-17', isPublic: true, tags: [], summary: '又梦到了。' },
];

const bundle = {
  avoidTags: ['爱情', '梦'],
  avoidIds: ['avoidId1'],
};

test('文章池过滤：只留公开且未命中 avoidTags/avoidIds 的文章，洗掉标签与表情', () => {
  const pool = filterQuoteDiaries(sampleDiaries, bundle);
  assert.deepEqual(pool.map(s => s.id), ['p1', 'p2', 'p3', 'p4']);
  assert.equal(cleanDiaryText('打字打出了腱鞘炎😂\n\n#工作'), '打字打出了腱鞘炎');
});

test('按日期轮换候选文章：同一天稳定，相邻日期不撞主选，周期内全覆盖', () => {
  const pool = Array.from({ length: 12 }, (_, i) => ({
    id: `d${i}`,
    date: `2025-01-${String(i + 1).padStart(2, '0')}`,
    text: `第${i}篇公开博客里的独立原话判断，用来验证轮换覆盖。`,
  }));
  assert.deepEqual(pickDailySources(pool, '2026-12-29'), pickDailySources(pool, '2026-12-29'));
  assert.notEqual(pickDailySources(pool, '2026-12-29')[0].id, pickDailySources(pool, '2026-12-30')[0].id);
  const firsts = Array.from({ length: 12 }, (_, i) =>
    pickDailySources(pool, new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10))[0].id,
  );
  assert.equal(new Set(firsts).size, 12, '12 天应遍历全部 12 篇主选不重复');
});

test('「今天」按北京时间算，缓存键升至 v3，TTL 到次日零点', () => {
  assert.equal(DAILY_QUOTE_VERSION, 'v3');
  assert.equal(todayInBeijing(new Date('2026-10-19T16:30:00Z')), '2026-10-20');
  assert.equal(secondsUntilNextBeijingDay(new Date('2026-10-19T16:00:00Z')), 86_400);
  assert.equal(secondsUntilNextBeijingDay(new Date('2026-10-20T15:59:59Z')), 60);
  const key = dailyQuoteKey('2026-10-20');
  assert.equal(key, 'dr:persona:daily-quote:v3:2026-10-20');
  assert.equal(dailyQuoteLockKey('2026-10-20'), `${key}:lock`);
});

test('代码级逐字保真校验：原句与删句首虚词放行，AI 擅自改词或编句一律拒收', () => {
  const sources = filterQuoteDiaries(sampleDiaries, bundle);
  // 完整原句
  assert.equal(
    parseDailyQuote('领导可以知错就改，但不会认错。', sources),
    '领导可以知错就改，但不会认错。',
  );
  // 删掉句首「突然有一刻明白，」后的连续原句
  assert.equal(
    parseDailyQuote('兜底是与其他的制度冲突的。', sources),
    '兜底是与其他的制度冲突的。',
  );
  // 相邻两短句
  assert.equal(
    parseDailyQuote('成事，得学会低头。变革，得先会过渡。', sources),
    '成事，得学会低头。变革，得先会过渡。',
  );
  // AI 擅自润色改了两个字（「不会认错」->「不肯低头认错」）——必须被逐字校验当场拦下！
  assert.equal(parseDailyQuote('领导可以知错就改，但绝不肯低头认错。', sources), null);
  assert.equal(isVerbatimFromSources('完全是模型自己编的一句感悟。', sources), false);
});

test('提示词与确定性原句兜底正常工作', () => {
  const sources = filterQuoteDiaries(sampleDiaries, bundle);
  const prompt = dailyQuotePrompt(sources.slice(0, 2), '2026-12-29');
  assert(prompt.includes(sources[0].text));
  assert(prompt.includes('严禁替我润色'));
  assert.equal(extractFallbackQuote([sources[0]]), '领导可以知错就改，但不会认错。');
  assert.equal(extractFallbackQuote([sources[1]]), '成事，得学会低头。');
});

test('不合格的输出一律返回 null', () => {
  assert.equal(parseDailyQuote(''), null);
  assert.equal(parseDailyQuote(null), null);
  assert.equal(parseDailyQuote('短句'), null);
  assert.equal(parseDailyQuote('抱歉，我不能写这句话。'), null);
  assert.equal(parseDailyQuote('长'.repeat(DAILY_QUOTE_MAX_CHARS)), null);
});
