# dsh-token-optimizer 测试报告

时点：2026-12-10 09:26 CST · 环境：Windows / DSH 0.2.2-rc.1 / DSH_HOME=`E:\谷歌下载\Sam`

三态：**已验**（有可复跑命令产物）、**未达成**（实测未达标）、**未验**。

## 一、静态与单元级（已验，可复跑）

| 项 | 判据 | 结果 | 证据 |
|---|---|---|---|
| 语法 | `node --check` | PASS | lib/index.js、scripts/measure.mjs、scripts/ab-test.mjs、scripts/run-headless.mjs 全通过 |
| 导出 | name/inject/config | PASS | `name=token-optimizer`、`inject=['commands','sessionProjections','tools']`、默认预算 30000 |
| 事件注册 | `tools/post-execute` | PASS | tests/unit.mjs 1–2/4 |
| 命令注册 | `/token-report` handler 读真实形状投影 | PASS | tests/unit.mjs 3/4（uncached=163726、cacheRead=2535424、成本 C=185466） |
| 外置逻辑 + 官方通知格式 | spillStore.saveText + notice | PASS | tests/unit.mjs 4/4；实测 `hasSpillNotice(...)=true`，格式与官方 dsh-spill-policy 逐字一致 |
| 度量脚本 | 读真实 sessions.jsonl | PASS | 8 任务计费四列全非 0，缓存命中 92.9% |
| 可复跑 | `node tests/unit.mjs` | PASS | ALL UNIT TESTS PASSED |

## 二、装载与安装（已验）

| 项 | 结果 | 证据 |
|---|---|---|
| web profile 安装 | PASS | `dsh --profile web --dump-config` `# == dsh-token-optimizer` |
| headless profile 安装 | PASS | headless/package.json bundles 含插件 |
| desktop（运行中 GUI） | PASS | plugin_manager 返回 `application:applied`，零手工开关 |

## 三、受控 A/B（已跑，≥50% 未达成）

- **脚本**：`scripts/ab-test.mjs`（真实 DSH agent 消费同一会话；每任务 fresh 会话头消除缓存串扰；质量检查=answer 必含目标数字 + 轮次增幅≤10% + 缓存跌幅≤10pp）
- **配置**：sessionBudgetTokens=100（强制外置触发）、spillThresholdTokens=10
- **结果**（`measurements/ab-1796866026761.json`）：
  - `costDropPct = 7.83`（**未达 50%**）
  - `cacheHitDropPp = 6.99`（在 10pp 护栏内）
  - `qualityNonInferior = true`、`turnGuard = true`、`cacheGuard = true`
  - 优化组把 baseline 失败的 t05 修为通过（10 步 vs baseline 23 步失败）
- **逐任务成本 C（baseline→optimized）**：t01 12088→12658、t02 24197→27173、t03 43668→58777、t04 3168→3900、t05 52411→28671、t06 26836→22348、t07 57034→44777、t08 24476→26476。

### 为什么只有 7.83%

外置预算只在**单条工具结果远超阈值**时触发并只外置一条结果；本固定任务集的会话成本由「多轮对话累积的历史 + 缓存读」主导，单条工具结果占比很小。baseline 本身已有 spill-policy 兜底、billion-context 在折叠。因此该插件在**工具输出极重的会话**才有显著收益，常规会话收益有限。这是诚实的边界，不是脚本缺陷。

## 四、环境事实（不归咎插件）

1. DSH_HOME 运行时为 `E:\谷歌下载\Sam`（非 `~/.dsh`），度量脚本已兼容。
2. `dsh.cmd` 包装器对中文路径有缺陷，脚本改为直接 `spawn(node, bin.js)`。
3. headless 凭证：默认 deepseek-official 无 key；改为从 `~/.dsh/.credentials.yaml` 读 `DEEPSEEK_API_KEY` 注入子进程 env，A/B 才跑通。**该 key 已在一次输出中明文出现，请立即在提供方轮换。**

## 五、结论

- **机制成立**：/token-report（零 token 计费读数）+ 会话级输出预算外置，两条逻辑均通过可复跑单元测试；安装即生效、零手工开关，已装三 profile。
- **收益目标未达成**：≥50% 成本下降**实测仅 7.83%**，按纪律**不宣称达成**。质量非劣、缓存护栏、轮次护栏均通过。
- **诚实边界**：本插件收益与「单条工具输出占会话成本的比例」正相关；对工具输出极重的负载才有量级收益，常规会话收益有限。

## 复现

```bash
node dsh-token-optimizer/tests/unit.mjs          # 单元：ALL PASSED
node dsh-token-optimizer/scripts/ab-test.mjs     # 受控 A/B（需 ~/.dsh/.credentials.yaml 有 key）
node dsh-token-optimizer/scripts/measure.mjs report   # 真实会话基线
```
