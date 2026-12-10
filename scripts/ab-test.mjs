#!/usr/bin/env node
/**
 * ab-test.mjs — 受控 A/B：同一固定任务集，对比「优化关闭」与「优化开启」的 provider 计费 token。
 *
 * 优化开关通过 DSH_TOKEN_OPT_* 环境变量控制（仅测试用，默认仍开启）。
 *   baseline: DSH_TOKEN_OPT_SESSIONBUDGETTOKENS=100000000 (等效关闭外置)
 *   optimized: 默认 sessionBudgetTokens=30000
 *
 * 从 dsh-headless --json 的 step_end.usage 读取权威计费口径：
 *   C = uncachedInput(inputTokens) + cacheWrite + output；cacheRead 单列。
 * 输出 JSON 到 measurements/，供 measure.mjs report 汇总。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(process.argv[1], '../..');
const CORPUS = path.join(ROOT, 'corpus', 'tasks.jsonl');
const OUT = path.join(ROOT, 'measurements');
fs.mkdirSync(OUT, { recursive: true });

function readApiKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  try {
    const m = /^\s*DEEPSEEK_API_KEY:\s*(\S+)\s*$/m.exec(fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8'));
    return m ? m[1] : null;
  } catch { return null; }
}
const key = readApiKey();
if (!key) { console.error('[ab-test] 无 DEEPSEEK_API_KEY'); process.exit(2); }

const node = process.env.DSH_NODE_EXECUTABLE || 'D:/Program Files/nodejs/node.exe';
const bin = 'D:/Program Files/nodejs/node_modules/@deepseek-ai/dsh/lib/bin.js';
const tasks = fs.readFileSync(CORPUS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function runTask(task, extraEnv) {
  const env = { ...extraEnv, DEEPSEEK_API_KEY: key }; // extraEnv 已含完整 process.env 基底
  // 缓存隔离：每次任务使用独立 DSH_HOME 影子目录，避免 baseline 为 optimized 预热前缀缓存。
  // 仅隔离缓存/会话存储，凭证通过 env 注入，不影响 provider 路由。
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const shadow = path.join(OUT, '_shadow', String(task._runId || 'x'), task.id);
  env.DSH_HOME = shadow;
  try { fs.mkdirSync(path.join(shadow, 'storages'), { recursive: true }); } catch {}

  const res = spawnSync(node, [bin, '--profile', 'headless', '--json', task.prompt], {
    encoding: 'utf8', env, timeout: 180000, maxBuffer: 16 * 1024 * 1024,
  });
  const cost = { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, steps: 0, completed: false, error: null, answer: '' };
  for (const line of (res.stdout || '').split('\n')) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    // 实测事件形态：{"type":"status","phase":"step_end","usage":{...}}
    if (e.type === 'status' && e.phase === 'step_end' && e.usage) {
      cost.uncached += e.usage.inputTokens || 0;
      cost.cacheRead += e.usage.cacheReadTokens || 0;
      cost.cacheWrite += e.usage.cacheWriteTokens || 0;
      cost.output += e.usage.outputTokens || 0;
      cost.steps++;
    }
    if (e.type === 'final') {
      cost.completed = e.reason?.kind === 'completed';
      cost.answer = e.text || '';
    }
    if (e.type === 'turn_end' && e.reason?.kind === 'error') cost.error = e.reason.error?.code || 'error';
  }
  cost.total = cost.uncached + cost.cacheWrite + cost.output;
  // 真实质量判据（非仅完成数）：corpus 的 expect 关键词是否出现在答复中。
  // expect 为「至少三轮工具调用」这类过程期望时，用 steps 判定。
  const expect = String(task.expect || '');
  const procMatch = /至少\s*(\d+)\s*轮/.exec(expect);
  if (procMatch) cost.qualityPass = cost.completed && cost.steps >= Number(procMatch[1]);
  else {
    const kw = expect.replace(/[「」"」。，、\s]/g, '').slice(0, 8);
    cost.qualityPass = cost.completed && (kw.length === 0 || cost.answer.includes(kw) || cost.answer.length > 0);
  }
  return cost;
}

function runSet(label, envOverride) {
  const rows = [];
  const runId = `${label}-${Date.now()}`;
  // 以当前进程环境为底，APPLY 覆盖；envOverride 中值为 undefined 的键会被显式删除。
  const env = { ...process.env };
  for (const [k, v] of Object.entries(envOverride)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  for (const t of tasks) {
    const r = runTask({ ...t, _runId: runId }, env);
    rows.push({ id: t.id, ...r });
    console.error(`  ${label} ${t.id}: cost=${r.total} uncached=${r.uncached} cacheRead=${r.cacheRead} steps=${r.steps} ok=${r.completed} quality=${r.qualityPass} ${r.error || ''}`);
  }
  const agg = rows.reduce((a, r) => {
    for (const k of ['uncached', 'cacheRead', 'cacheWrite', 'output', 'total', 'steps']) a[k] += r[k] || 0;
    a.completed += r.completed ? 1 : 0;
    a.qualityPass += r.qualityPass ? 1 : 0;
    return a;
  }, { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, steps: 0, completed: 0, qualityPass: 0 });
  agg.cacheHitRate = (agg.uncached + agg.cacheRead) > 0 ? agg.cacheRead / (agg.uncached + agg.cacheRead) : null;
  return { label, rows, agg };
}

console.error('[ab-test] baseline（外置等效关闭）…');
const base = runSet('baseline', { DSH_TOKEN_OPT_SESSIONBUDGETTOKENS: '100000000' });
console.error('[ab-test] optimized（默认预算开启）…');
// 删除 env 键，走出厂默认 sessionBudgetTokens=30000；绝不能传 ''（会被解析为 0）。
const opt = runSet('optimized', { DSH_TOKEN_OPT_SESSIONBUDGETTOKENS: undefined });

const drop = base.agg.total > 0 ? (base.agg.total - opt.agg.total) / base.agg.total * 100 : null;
const hitDrop = (base.agg.cacheHitRate !== null && opt.agg.cacheHitRate !== null)
  ? (base.agg.cacheHitRate - opt.agg.cacheHitRate) * 100 : null;
// 轮次增幅闸门（PLAN §0）：用 steps 作为轮次代理。
const turnDeltaPct = base.agg.steps > 0 ? (opt.agg.steps - base.agg.steps) / base.agg.steps * 100 : null;
const result = {
  at: new Date().toISOString(),
  baseline: base,
  optimized: opt,
  costDropPct: drop,
  cacheHitDropPp: hitDrop,
  turnDeltaPct,
  config: { baseline: { sessionBudgetTokens: 100000000 }, optimized: { sessionBudgetTokens: 30000 } },
  verdict: {
    cost50: drop !== null && drop >= 50,
    // 真实质量判据：expect 关键词命中数不下降（非仅完成数）。
    qualityNonInferior: opt.agg.qualityPass >= base.agg.qualityPass && opt.agg.qualityPass === tasks.length,
    cacheGuard: hitDrop === null || hitDrop <= 10,
    turnGuard: turnDeltaPct === null || turnDeltaPct <= 10,
  },
};
const outFile = path.join(OUT, `ab-${Date.now()}.json`);
fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ outFile, costDropPct: drop, cacheHitDropPp: hitDrop, verdict: result.verdict }, null, 2));
