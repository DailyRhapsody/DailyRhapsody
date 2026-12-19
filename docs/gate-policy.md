# 门闸影子观测（gate-policy）

门闸的 PoW 难度目前固定为 `POW_DIFFICULTY = 4`（`lib/scrape-gate.ts`）。本目录只做一件事：在不改变门闸响应（难度恒为 4、状态码与错误体不变）的前提下，记录「如果引入按网段桶区分的难度，候选规则会推荐什么」，给后续是否启用自适应难度提供数据。

## 为什么现在不做自适应

第一版实现过「难度 4/5 自适应 + nonce 绑定」，独立评审发现两个上线前必须解决的缺陷，因此本仓库只保留观测层：

- 浏览器端 `components/GateClient.tsx` 的 PoW 求解上限是 500,000 次哈希，只够难度 4（期望 65,536 次）；难度 5 期望 1,048,576 次，约六成真人会解不出来且静默失败。
- 同一 seed 的并发 GET 会覆盖 nonce 的难度绑定，旧难度解出的 counter 被 400 拒绝，而客户端只在 403 时重试；这类失败还会计入违规。

完整的自适应难度（Thompson 采样、可用难度 3–5、快速浏览器求解器、多部署适配器）在独立包 `adaptive-pow-gate` 中实现；博客后续通过该包接入，不在本仓库另写一份。

## 模式（环境变量 `GATE_POLICY_MODE`）

| 值 | 行为 |
|---|---|
| `shadow`（默认；未设置、未知值、`adaptive` 也走这里） | `GET /api/gate/issue` 始终返回 `{difficulty: 4}`，不限流。携带有效 `dr_seed` 的请求在响应之后用 `waitUntil` 写一条影子记录（同 UTC 日同桶只记一次），失败静默。 |
| `off` | 不运行观测层，只返回 4。 |

影子链路不阻塞响应，也不改变状态码。残余成本：每个有效 seed 首次出现的桶在每个实例生命周期内会触发一次 `SET NX`（跨实例共一次），随后由 Redis 去重；进程内 Set 上限 5000 条，超过后清空重来，去重精度由 Redis 侧兜底。

## 记录内容与键

- `dr:gatepolicy:shadow:<YYYY-MM-DD>`：hash，字段是 HMAC 后的网段桶（与 `dr_seed` 绑定同一算法，IPv4 `/24`、IPv6 `/48`，不含明文 IP），值是 `{v, rec, reason, f:{hasGate, violations}, ts}`，TTL 14 天。
- `dr:gatepolicy:seen:<YYYY-MM-DD>:<bucket>`：当日去重标记（`SET NX`，TTL 24 小时）；后续写入失败时会删除该标记以便重试。
- 候选规则：有效 `dr_gate` → 4；10 分钟窗口内 `dr:viol:<ip>` ≥2 → 5（`violations` 按单 IP 读取，作用范围是所在网段桶）；其余 → 4。

## 查看

管理员接口 `GET /api/admin/gate-policy?date=YYYY-MM-DD`（默认今天 UTC）返回 `{date, buckets, recommendedHigher, recommendedBaseline, reasons, violationsPositive}`；`date` 格式不合法时返回 400。接口沿用后台的 `rejectCrossSiteWrite` 校验，用 curl 调时需带 `-H "Origin: https://www.tengjun.org"` 并携带管理员会话。

## 回滚

把 `GATE_POLICY_MODE` 设为 `off` 并重新部署，或 `git revert` 对应提交；不涉及数据迁移，策略键自然过期（14 天内）。
