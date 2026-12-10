# dsh-token-optimizer（省 TOKEN 插件）

## 它做什么

依据 MiniMax Code 技术报告的三层效率框架，在 DeepSeek Harness 中补齐两块**真实省 token**的缺口：

1. **可复现的计费度量**（`/token-report` 命令）——用 provider 上报的 `tokenUsage` 投影，带口径标签输出 `uncached input / cache read / cache write / output`；启发式 `contextBreakdown` 只作归因、明确标「估算」。命令不启动模型，0 token 成本。
2. **会话级工具输出累计预算**——在 `tools/post-execute` 按会话累计工具输出估算 token；超过 `sessionBudgetTokens` 后，大型结果外置到 `ctx.spillStore`，只留可见指针（含原文件路径与检索指引）。这补上官方 `spill-policy` 只按「单条 12500 token」封顶、没有会话级累计的缺口。

## 它不做什么（明确边界）

- 不写新的压缩/折叠引擎——`billion-context`(ACP)、`dsh-compaction-basic` 已在跑，双折叠会互相抵消且不可归因。本插件**只读计费、不折叠历史**。
- 不改在途请求——`agent/request` 已弃用、请求深冻结，本插件不监听、不改写。
- 不注册任何面向模型的工具——插件自身零 schema 成本。
- 「换便宜模型」（Attention 层）省的是钱不是 token，且破坏前缀缓存，明确排除。

## 安装（安装即生效，零手工开关）

```bash
dsh plugin --profile <profile> add file:<本目录的绝对路径>
# 例（web profile，且 CLI 包装器可正确处理路径时）：
# dsh plugin --profile web add file:C:/Users/lenovo/Documents/deepseek-harness/default-workspace/dsh-token-optimizer
```

安装后 30 秒冒烟测试：在聊天框输入 `/token-report`，应看到带口径标签的计费四列（uncached / cache read / cache write / output）与非 N/A 的成本 C；若显示「tokenUsage 投影不可用」，说明缺 `ctx.tokenMeter`，文案会给出修复指引。

bundle 的 `cordis.patch.yml` 会插入一行 `token-optimizer` 插件条目；默认配置自足，无需编辑 `cordis.patch.yml`。无 HMR 时需重启一次；之后无需任何开关。计费预算为**本会话**累计，进程重启后清零。大结果外置后只留头/尾预览与指针，按指针里的检索指引即可取回完整内容。

## 默认配置（均可在 profile patch 覆盖，不影响「安装即用」）

| 字段 | 默认 | 含义 |
|---|---|---|
| `sessionBudgetTokens` | 30000 | 单会话内联工具输出累计估算 token 上限 |
| `spillThresholdTokens` | 800 | 超过该估算 token 的结果才参与外置 |
| `keepHeadChars` / `keepTailChars` | 600 / 300 | 外置后内联预览的头/尾字符数 |

## 验收口径（见 PLAN.md）

```
C = Σ(uncachedInputTokens + cacheWriteTokens + outputTokens)   # provider 报账
判据：C_new ≤ 0.5 × C_base（长会话/大输出类任务），质量非劣，轮次增幅 ≤ +10%，缓存命中率跌幅 ≤ 10pp
```

用 `corpus/tasks.jsonl` 的固定任务集做 A/B；基线必须新建（本机现有会话均无有效 usage）。

## 状态（截至 2026-12-10）

机制、单元逻辑、安装链路已验（详见 TEST-REPORT.md）；受控 A/B 正在执行，≥50% 成本下降**未验，不宣称达成**。所有百分比为待验假设。

## 安全

若 `DEEPSEEK_API_KEY` 曾在命令输出中以明文出现，视为已泄露，请立即在提供方轮换。随附脚本仅把密钥注入子进程环境，绝不打印。
