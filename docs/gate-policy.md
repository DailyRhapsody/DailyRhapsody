# 门闸难度策略（gate-policy）

门闸的第一个访问动作是 `/api/gate/issue` 的 PoW 兑换：客户端解 `sha256(seedNonce + ":" + counter)` 前 N 位为 0。难度原先是模块常量 `POW_DIFFICULTY = 4`（`lib/scrape-gate.ts`），所有 IP 网段共用；本目录（`lib/gate-policy.ts`、`lib/gate-policy-store.ts`）把「难度选择」拆成一个可离线仿真、默认可关闭的策略层。

## 它做什么

- 动作空间两档：`4`（基线，约 6.5 万次哈希、浏览器 ~100ms）与 `5`（16 倍，约 1.6s）。不降到 4 以下，不上 6。
- 每个 IP 桶（与 `dr_seed` 绑定的同一 HMAC 网段键：IPv4 `/24`、IPv6 `/48`）维护两臂 Beta 后验，Thompson 采样选难度。
  - 先验：4 档 `Beta(6, 1)`，5 档 `Beta(1, 1)`；5 档的奖励扣 0.2 成本，避免难度拉满。
  - 真实结果：PoW 校验成功记成功，失败记失败（同一次失败也会进 `dr:viol` 违规计数）。
  - 护栏：带有效 `dr_gate` 的请求不升档；10 分钟窗口违规 ≥2 直接 5；升档后 1 小时冷却，期间 bandit 不升档。
- 成本在客户端（爬虫或浏览器），服务器省下的是请求数与带宽；难度只抬高脚本成本，拦不住会毫秒级算哈希的成熟爬虫。

## 三种模式（环境变量 `GATE_POLICY_MODE`）

| 值 | 行为 |
|---|---|
| `shadow`（默认，未设置或未知值也走这里） | 线上难度固定 4；`GET /api/gate/issue` 响应之后用 `waitUntil` 写一条影子记录（当日 hash：桶 → 推荐与特征），不改响应、不加等待。 |
| `adaptive` | `GET /api/gate/issue` 按策略选 4 或 5，并把难度写到 `dr:gatepolicy:nonce:<seed nonce>`（TTL 5 分钟）；`POST` 校验时读取绑定难度，成功/失败更新臂后验。 |
| `off` | 完全不运行策略层（不读不写 Redis）。 |

失败保险：策略层所有函数 catch 后回落基线 4（`GET` 始终 200），或用 `waitUntil` 异步执行；Redis 不可用、`AUTH_SECRET` 缺失、nonce 无绑定都不会让门闸失败。

Redis 键：`dr:gatepolicy:shadow:<YYYY-MM-DD>`（hash，TTL 14 天）、`dr:gatepolicy:arms:<bucket>`（JSON，TTL 7 天）、`dr:gatepolicy:nonce:<nonce>`（TTL 5 分钟）。管理员汇总：`GET /api/admin/gate-policy?date=YYYY-MM-DD`（默认今天 UTC），需要管理员会话。

## 上线顺序

1. 以 `shadow` 部署，观察若干天：管理员接口看推荐升档比例、原因分布（gate / bandit / cooldown / violations）。
2. 用 `scripts/gate-policy-sim.mjs` 做离线仿真，对比固定 4、固定 5 与 Thompson（合成人群参数写在脚本里，是假设值不是线上数据）。
3. 确认后把 `GATE_POLICY_MODE` 改为 `adaptive` 并重新部署；回滚改回 `shadow` 或 `off`。

## 离线仿真

```bash
node scripts/gate-policy-sim.mjs
```

当前假设下的参考输出（仅说明规则行为，不构成线上提升证明）：

| 策略 | 真人单次平均耗时 | 真人失败率 | 机器人过闸率 |
|---|---|---|---|
| fixed-4 | 100 ms | 1.04% | 53.4% |
| fixed-5 | 1600 ms | 5.21% | 30.6% |
| thompson | 116 ms | 1.88% | 37.8% |

## 已知边界

- 难度只能抬高脚本成本；`5` 档对低端手机或很慢的设备也可能超过 1 秒，真人失败率会上升，所以默认不启用自适应。
- 影子记录以桶为字段覆盖写入，只保留当日每桶最后一次推荐，不是逐次事件流。
- 自适应模式依赖 `GET` 先写 nonce 难度：如果客户端 `GET` 失败后硬编码用 4 解，而服务端绑定的是 5，会校验失败并记一次违规；`GateClient` 在 `GET` 失败时正是回退 4，因此切 `adaptive` 前需另行评估该失败面（当前未启用）。
