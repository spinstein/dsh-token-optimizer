# DSH 省 TOKEN 插件（dsh-token-optimizer）开发计划

时点：2026-12-10 · 依据：MiniMax Code 技术报告三层效率框架 + 本机 DSH 0.2.2-rc.1 源码实证 + 专家团评审（3/8 返回，其余未执行）

## 0. 口径（先定死，否则不可验收）

用户原话「节省 TOKEN 至少 100%」。按 MiniMax 报告口径（同模型、质量非劣效下 Token 下降约 57% 即前沿），把「100%」解析为**效率翻倍 = 计费 token 下降 ≥50%**；并对任务类型分层：

```
单任务计费成本 C = Σ_requests ( uncachedInputTokens + cacheWriteTokens + outputTokens )
缓存旁路指标   R = Σ cacheReadTokens          (单列，不并入 C)
判据：C_new ≤ 0.5 × C_base  且  质量非劣  且  轮次增幅 ≤ +10%
      且  R/(uncachedInput+R) 下跌 ≤ 10 个百分点（防「省上下文但破缓存」伪胜利）
```

- **适用范围**：长会话/大输出类任务（≥10 次工具调用或累计工具输出 ≥100K token）。短问答不纳入分母——否则目标要么必然失败，要么靠造假达成。
- **计数来源**：provider 上报 usage（`tokenUsage` 投影四字段），**不用** `contextBreakdown` 启发式（4 字符/token，对 CJK 与 JSON schema 严重低估）做闸门；启发式只用于归因。
- **不做清单**（避免口径污染）：① Attention 层「换便宜模型」——省的是钱不是 token，且破缓存；② 新写上下文折叠引擎——billion-context(ACP)/compaction 已在跑，双折叠互相抵消且不可归因；③ 客户端大改。

## 1. 既有能力盘点与缺口（据本机源码实证）

| 能力 | 包 | 实际状态 | 缺口 |
|---|---|---|---|
| 自动压缩 | dsh-compaction-basic | 已挂载；阈值 `floor(min(W×0.8, W−O−65536))`，W=1048576,O≈131072 → ≈838,860 token | 中型会话（压力 <83.9 万）等同不存在 |
| 工具结果修剪 | dsh-compaction-tool-result-pruner | 已挂载，但**只在压缩触发后**运行 | 中压区常开瘦身缺失 |
| 单条输出外置 | dsh-spill-policy | 常开，`maxInlineTokens:12500`，按**单条**封顶 | 无会话级累计预算：20 轮×12.5K → 第 20 轮请求重发约 250K |
| PTC 程序化调用 | dsh-tool-executor-ptc | `dsh-base/cordis.patch.yml:504` 里 `disabled: true`，默认不开 | 与 minimax `run_code` 等价能力未启用，但有行为改变风险，暂不作为默认 |
| 折叠 | billion-context (ACP) + compaction | 已在会话中生效 | 不与新插件叠加 |

**结论**：不造压缩器、不造折叠器。插件价值在补两块缺口——**会话级工具输出累计预算**（收益主力，估算该分量可降约 84%）+ **可复现度量**（不做就无法验收）。

## 2. 扩展点约束（实证）

- `agent/request` 已弃用且不能改消息；请求 envelope 深冻结 → 无 prompt 改写中间件可用，禁止监听已废弃接口、不改在途消息。
- `tools/pre-execute` 有意不允许改写 arguments → 不能改工具入参。
- 可用的合法注入点：`tools/post-execute`（检查/替换结果，瀑布，需 `next()`）、`ctx.commands.register()`（命令永不变成模型消息，0 token 成本）、`ctx.sessionProjections`（读 `tokenUsage` 投影）、`ctx.tools.restrict()`（只能移除工具）。
- 插件自身必须**零工具**（每注册工具都给每次父请求加固定 schema 成本）。

## 3. 首版范围（按真实收益排序）

**必须做**
1. 度量尺子：`/token-report` 命令，从 `ctx.sessionProjections` 读 `tokenUsage`（uncachedInput/output/cacheRead/cacheWrite），输出带口径标签；`contextBreakdown` 仅标「估算」并列展示。
2. 会话级工具输出累计预算：扩展 `tools/post-execute`，按 session 累计估算 token，超预算的结果外置到 spill 存储并留可见通知（含原文件路径 + 检索指引），复用 dsh-spill-policy 的通知格式。
3. 零配置、全局生效：bundle patch 注入 profile，安装即使用，不改 `cordis.patch.yml`、无手工开关。

**建议做（第二轮）**
4. 工具面收敛：对明确无用的工具做 `restrict()`，纯赚且破前缀缓存风险低（须先量 `toolsTokens` 占比）。
5. 工作流沉淀为 Skill（minimax Leverage 层），零 schema 成本、复利。

**暂缓/不做**
6. PTC 默认开启（官方不承诺普遍降成本，且改变模型行为）；7. 新折叠引擎；8. 客户端面板；9. 换模型路由；10. prompt 改写（架构不允许）。

## 4. 分轮计划（依赖顺序，不编工期）

- **R0 立基**：固定任务集 + A/B 度量脚本 + 基线采集（当前全默认配置）。完成判据：同一任务重跑 3 次，C 偏差 ≤±5%。本机 sessions/ 仅 1 个 436 字节日志、7 个投影全 turns:0 → 基线必须新建。
- **R1 仪表**：bundle 骨架 + `/token-report` + 空插件安装验证。完成判据：一次安装（+一次重启，无 HMR 时）自动生效、`cordis.patch.yml` 零 diff、命令输出四列数字。
- **R2 收益主力**：会话级累计输出预算。完成判据：目标任务类 C 中位数降 ≥50%、cache 命中护栏不破、成功率非劣。
- **R3 增量与收口**：工具面收敛（若 R0 量得 toolsTokens 占比 ≥15%）+ Skill 沉淀 + 全量回归 + 残余项清单式收口。

优先级硬规则：R0 未出可复现基线，R2 的「降 50%」不得对外宣称。

## 5. 风险与未验项

- **缓存反转**：任何折叠/压缩会破前缀缓存→ uncachedInput 上升；已设 cache 护栏，须实测净额。
- **中文口径低估**：4 字符/token 启发式，报告同时给 provider 报账数并标口径。
- **双折叠**：ACP 已生效，新插件只读不折叠（observe 模式），避免叠加。
- **质量非劣效缺评测集**：DSH 无现成 eval/bench；固定任务集自建，须主理人认可任务集来源（本机无历史任务可回放）。
- **未执行**：以上全部为静态源码证据 + 专家评审推导，尚未跑 A/B、安装、GUI 目检；所有百分比为待验假设。
