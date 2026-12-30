# 门闸影子观测（gate-policy）

门闸的 PoW 难度目前固定为 `POW_DIFFICULTY = 4`（`lib/scrape-gate.ts`）。本目录只做一件事：在不改变门闸响应（难度恒为 4、状态码与错误体不变）的前提下，记录「如果引入按网段桶区分的难度，候选规则会推荐什么」，给后续是否启用自适应难度提供数据。

## 为什么现在不做自适应

早期实验版「难度 4/5 自适应 + nonce 绑定」暴露出两类风险，下面描述的是当时的实现：

- 浏览器端 `components/GateClient.tsx` 的 PoW 求解上限是 500,000 次哈希，只够难度 4（期望 65,536 次）；难度 5 期望 1,048,576 次，达到该上限仍未完成的理论概率约六成，不等于实测真人误拦率。
- 同一 seed 的并发 GET 会覆盖 nonce 的难度绑定，旧难度解出的 counter 被 400 拒绝，而客户端只在 403 时重试；这类失败还会计入违规。

## PowgateAgent 接入边界

实时校验保留本站原协议。Vercel 的独立 Python 函数 `api/powgate_report.py` 使用 `requirements.txt` 固定的 [PowgateAgent 2.2.0](https://github.com/DailyRhapsody/PowgateAgent/tree/8333db0e3bbd67a3ade041feb9bf52ab1d1740c7/python)，不在首屏路径上执行。`vercel.json` 每日 01:15 UTC 调用 `GET /api/powgate_report`，按前一 UTC 自然日读取网段推荐与访问事件。仅接受已有的 `CRON_SECRET` Bearer 鉴权。缺少凭据或认证失败返回 401，关闭观测返回 204，存储异常返回 503；成功只返回 200，不返回报告正文。重复调用只覆盖同日的报告。`next dev` 不运行 Python 函数或计划任务。

函数把当日网段数、建议升档数、原因分布与验证结果交给 `powgate.agent.propose`，直接使用包内的规则分析和提案能力，不调用外部大模型，不训练在线模型。当前库默认至少 10 个观测网段且至少 3 个建议升档时才建议启用自适应。博客没有执行提案的入口；任何建议均不能修改验证难度、限流、封禁或代码。网站的普通访问无需请求 Python 函数。

## 阅读与验证恢复

访客列表最多返回每篇正文的前 480 个 UTF-16 单元，截断时避免拆开代理对。全文搜索和时间轴在裁剪前生成。展开、分享或定位到文章锚点时复用受保护的详情接口；同一卡片复用读取结果，失败可重试。短文和管理员列表保留全文。新版列表请求带 `body=preview`。部署时仍打开的旧页面不具备按需展开能力，因此旧请求返回的长文节选开头附有单篇阅读链接，旧版分享图片会注明内容为节选。刷新页面后可使用新版展开和分享。两种请求均遵守相同的长度上限。此策略减少单次列表返回量，无法阻止已获准阅读的客户端保存内容。

`lib/gate-client.ts` 合并同页并发握手；每轮网络交换限时 5 秒、求解限时 15 秒，发生超时、种子失效或校验失败时最多换种子再试一次。手动重试由 `GateClient` 提供。明确提示凭据缺失的 GET 可补拉一次，写操作不会自动重放；来源异常、限流和封禁不自动重试。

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

- `dr:powgate:events:<YYYY-MM-DD>`：按 UTC 日保留最近 2000 个事件，TTL 14 天。每次后台写使用一次 Redis 事务，写入、截断、过期共三条指令。时间、按日轮换的来源代号、事件类别、响应状态和可选的条数、字节数或求解耗时；不存原始 IP、Cookie、路径参数或正文。来源代号不作为访客身份依据。
- `dr:powgate:report:<YYYY-MM-DD>`：当日汇总和建议，TTL 14 天。`challenged` 只统计有效种子的难度读取（实例内按随机标识去重，跨实例可能重复），`passed` 统计成功签发，`failed` 统计验证 POST 的 400/403，`verifyLimited` 单列验证限流。耗时来自客户端自报，仅用于观察。`listItems`、`detailItems` 分别累计列表项与详情成功返回条数，不是去重文章数。`listBytes`、`detailBytes` 累计成功响应的 UTF-8 JSON 字节数（压缩前，含元数据），不代表客户端下载量。已识别的管理员阅读不计入。`statuses` 按入口与状态码统计。事件达到容量上限时标记 `possiblyTruncated`。后台写失败、未提交的验证、进入路由前的拦截均可能缺少事件；不能据此认定访客是爬虫或已经保存正文。

## 查看

管理员接口 `GET /api/admin/gate-policy?date=YYYY-MM-DD`（默认今天 UTC）返回 `{date, buckets, recommendedHigher, recommendedBaseline, reasons, violationsPositive, powgate}`，`powgate` 为前述报告（当日尚未结算、无报告或读取失败时为 `null`）；`date` 格式不合法时返回 400。接口沿用后台的 `rejectCrossSiteWrite` 校验，用 curl 调时需带 `-H "Origin: https://www.tengjun.org"` 并携带管理员会话。

## 验证

- 在隔离环境安装 `python -m pip install -r requirements.txt`，执行 `python -B -m unittest discover -s tests -p 'test_powgate_report.py'`，使用真实 PowgateAgent、隔离的测试数据和本地 HTTP 入口；另执行 `npm test`。测试不访问生产 Redis。
- 部署前核实 Vercel 构建包含 Python 函数及 Next.js 主站。预览使用独立存储：无凭据访问应为 401；授权运行后须用管理员接口读回前一日的报告，并复测验证难度仍为 4。未授权时不触发线上任务。

## 回滚

把 `GATE_POLICY_MODE` 设为 `off` 并重新部署，或 `git revert` 对应提交；不涉及数据迁移，策略键自然过期（14 天内）。
