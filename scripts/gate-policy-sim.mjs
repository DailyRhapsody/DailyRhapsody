#!/usr/bin/env node
/**
 * 门闸难度策略的离线仿真（合成流量，只用 lib/gate-policy.ts 的纯函数）。
 *
 * 用途：策略有任何改动时，先在这里对比固定基线与 Thompson 策略，再谈上线。
 * 运行：node scripts/gate-policy-sim.mjs
 *
 * 这是一套假设参数下的玩具模型，不是线上实测数据：它只说明「难度选择规则在给定
 * 假设下如何表现」，不能当作线上提升的证明。
 */
import {
  applyGateOutcome,
  emptyGateArmState,
  recommendGateDifficulty,
} from "../lib/gate-policy.ts";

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

/** 每类客户端的假设：解出概率与平均耗时（ms） */
const POPULATIONS = [
  { name: "human", buckets: 120, sessions: 4, p: { 4: 0.985, 5: 0.95 }, ms: { 4: 100, 5: 1600 } },
  { name: "naive-bot", buckets: 60, sessions: 8, p: { 4: 0.35, 5: 0.02 }, ms: { 4: 1, 5: 16 } },
  { name: "smart-bot", buckets: 20, sessions: 10, p: { 4: 0.98, 5: 0.98 }, ms: { 4: 0.2, 5: 3 } },
];

function simulate(policyName, rng) {
  let humanDelay = 0, humanSessions = 0, humanFail = 0;
  let botSessions = 0, botPass = 0;
  const arms = new Map(); // bucketKey -> state

  for (const pop of POPULATIONS) {
    for (let b = 0; b < pop.buckets; b++) {
      const key = `${pop.name}:${b}`;
      let state = emptyGateArmState();
      let violations = 0;
      for (let s = 0; s < pop.sessions; s++) {
        let d = 4;
        if (policyName === "fixed-5") d = 5;
        else if (policyName === "thompson") {
          const decision = recommendGateDifficulty(
            { hasGate: false, botUa: false, violations },
            state,
            Date.now() + s * 60_000,
            rng
          );
          d = decision.difficulty;
        }
        const solved = rng() < pop.p[d];
        if (policyName === "thompson") {
          state = applyGateOutcome(state, d, solved, Date.now() + s * 60_000);
        }
        if (!solved) violations += 1;
        if (pop.name === "human") {
          humanSessions += 1;
          humanDelay += pop.ms[d];
          if (!solved) humanFail += 1;
        } else {
          botSessions += 1;
          if (solved) botPass += 1;
        }
      }
      arms.set(key, state);
    }
  }
  return {
    policy: policyName,
    humanAvgDelayMs: Math.round(humanDelay / humanSessions),
    humanFailPct: ((humanFail / humanSessions) * 100).toFixed(2) + "%",
    botPassPct: ((botPass / botSessions) * 100).toFixed(1) + "%",
    botSessions,
  };
}

const rng = seeded(20261219);
const rows = ["fixed-4", "fixed-5", "thompson"].map((name) => simulate(name, rng));
console.log("| 策略 | 真人单次平均耗时 | 真人失败率 | 机器人过闸率 |");
console.log("|---|---|---|---|");
for (const r of rows) {
  console.log(`| ${r.policy} | ${r.humanAvgDelayMs} ms | ${r.humanFailPct} | ${r.botPassPct} |`);
}
console.log(
  "\n假设：human 120 桶×4 次（d4 成功 98.5%/100ms，d5 95%/1600ms）；" +
    "naive-bot 60 桶×8 次（35%/2%）；smart-bot 20 桶×10 次（98%/98%，耗时极短）。" +
    "违规计数按连续失败近似。"
);
