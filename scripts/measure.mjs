#!/usr/bin/env node
/**
 * measure.mjs — A/B 计费 token 度量工具
 *
 * 从 DSH 的 session 投影缓存读取 provider 上报的 tokenUsage 四字段，
 * 按 session 聚合，输出「成本 C = uncached + cacheWrite + output」与缓存命中率。
 *
 * 用法：
 *   node measure.mjs snapshot <label>       # 记录当前所有 session 的读数快照
 *   node measure.mjs report                 # 用最近两次快照做 A/B 对照
 *   node measure.mjs list                   # 列出所有 session 的当前读数
 *
 * 注意：contextBreakdown（启发式）只作归因，不进成本公式。
 * provider 计费 usage 也从 dsh-headless --json 的 step_end.usage 事件读取（权威账单口径）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// 运行时真实 DSH_HOME 优先（本机为 E:\谷歌下载\Sam，而非 ~/.dsh）。
// 可用 --cache-dir 显式覆盖。
function resolveCacheDir() {
  const idx = process.argv.indexOf('--cache-dir');
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  if (process.env.DSH_HOME) {
    const p = path.join(process.env.DSH_HOME, 'storages', 'session_projcache', 'sessions');
    if (fs.existsSync(p)) return p;
  }
  return path.join(os.homedir(), '.dsh', 'storages', 'session_projcache', 'sessions');
}
const CACHE_DIR = resolveCacheDir();
// 产物目录相对脚本位置解析，避免 cwd-dependent 路径错误。
const OUT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'measurements');

function readSessions() {
  const out = [];
  if (!fs.existsSync(CACHE_DIR)) return out;
  for (const f of fs.readdirSync(CACHE_DIR).filter((x) => x.endsWith('.json'))) {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, f), 'utf8'));
      const u = doc?.record?.rows?.tokenUsage?.val?.totals || {};
      const stats = doc?.record?.rows?.sessionStats?.val || {};
      out.push({
        id: path.basename(f, '.json'),
        uncachedInputTokens: u.uncachedInputTokens ?? 0,
        cacheWriteTokens: u.cacheWriteTokens ?? 0,
        cacheReadTokens: u.cacheReadTokens ?? 0,
        outputTokens: u.outputTokens ?? 0,
        turns: stats.turns ?? 0,
        steps: stats.steps ?? 0,
      });
    } catch { /* 跳过损坏/读取中的文件 */ }
  }
  return out;
}

function aggregate(rows) {
  const sum = { uncachedInputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, turns: 0, steps: 0, sessions: rows.length };
  for (const r of rows) for (const k of Object.keys(sum)) if (k !== 'sessions') sum[k] += r[k] || 0;
  sum.cost = sum.uncachedInputTokens + sum.cacheWriteTokens + sum.outputTokens;
  sum.cacheHitRate = (sum.uncachedInputTokens + sum.cacheReadTokens) > 0
    ? sum.cacheReadTokens / (sum.uncachedInputTokens + sum.cacheReadTokens) : null;
  return sum;
}

function saveSnapshot(label) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const rows = readSessions();
  const snap = { label, at: new Date().toISOString(), aggregate: aggregate(rows), rows };
  const file = path.join(OUT_DIR, `${Date.now()}-${label.replace(/[^\w\u4e00-\u9fff-]/g, '_')}.json`);
  fs.writeFileSync(file, JSON.stringify(snap, null, 2));
  console.log(`已保存快照: ${file}`);
  console.log(JSON.stringify(snap.aggregate, null, 2));
}

function report() {
  if (!fs.existsSync(OUT_DIR)) { console.log('无快照目录'); return; }
  // 排除已作废快照（label 含 baseline-all-zero 或 cost=0），避免把全零当基线。
  const valid = fs.readdirSync(OUT_DIR).filter((x) => x.endsWith('.json')).map((f) => {
    try { return { f, snap: JSON.parse(fs.readFileSync(path.join(OUT_DIR, f), 'utf8')) }; }
    catch { return null; }
  }).filter((x) => x && !/baseline-all-zero|void/i.test(x.snap.label || '') && (x.snap.aggregate?.cost || 0) > 0);
  if (valid.length < 2) { console.log('至少需要两个有效（cost>0、非作废）快照才能 A/B 对照'); return; }
  const base = valid[0].snap;
  const exp = valid[valid.length - 1].snap;
  const b = base.aggregate, e = exp.aggregate;
  const dropPct = b.cost > 0 ? ((b.cost - e.cost) / b.cost * 100).toFixed(1) : 'N/A';
  const turnDelta = b.turns > 0 ? ((e.turns - b.turns) / b.turns * 100).toFixed(1) : 'N/A';
  const hitDrop = (b.cacheHitRate !== null && e.cacheHitRate !== null)
    ? ((b.cacheHitRate - e.cacheHitRate) * 100).toFixed(1) : 'N/A';
  console.log(`A/B: ${b.sessions} sessions, base=${base.label} (${base.at}) -> exp=${exp.label} (${exp.at})`);
  console.log(`成本 C: ${b.cost} -> ${e.cost}  下降 ${dropPct}%`);
  console.log(`轮次:   ${b.turns} -> ${e.turns}  增幅 ${turnDelta}%`);
  console.log(`缓存命中率: ${b.cacheHitRate?.toFixed(3)} -> ${e.cacheHitRate?.toFixed(3)}  跌幅 ${hitDrop} 个百分点`);
  console.log(`判据: C降≥50% ${Number(dropPct) >= 50 ? 'PASS' : 'FAIL'} | 轮次增幅≤10% ${Number(turnDelta) <= 10 ? 'PASS' : 'FAIL'} | 缓存跌幅≤10pp ${Number(hitDrop) <= 10 ? 'PASS' : 'FAIL'}`);
}

function list() {
  const rows = readSessions();
  console.log(JSON.stringify(aggregate(rows), null, 2));
  for (const r of rows) console.log(`  ${r.id.slice(0, 8)}  cost=${r.uncachedInputTokens + r.cacheWriteTokens + r.outputTokens}  uncached=${r.uncachedInputTokens}  cacheRead=${r.cacheReadTokens}  turns=${r.turns}`);
}

const [, , cmd, ...args] = process.argv;
if (cmd === 'snapshot') saveSnapshot(args[0] || 'unnamed');
else if (cmd === 'report') report();
else if (cmd === 'list') list();
else console.log('用法: node measure.mjs snapshot <label> | report | list');
