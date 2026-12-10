#!/usr/bin/env node
/**
 * unit.mjs — 可复跑的单元验证（无需 DSH 运行时/网络/密钥）
 * 覆盖 TEST-REPORT 中「已验 PASS」的四项：事件注册、命令注册与 handler、外置逻辑、计费读数。
 * 用法: node tests/unit.mjs
 */
import assert from 'node:assert/strict';
import { apply, DEFAULT_CONFIG, inject, name } from '../lib/index.js';

function makeCtx({ spillStore } = {}) {
  const events = [], cmds = [];
  let postHandler = null;
  const ctx = {
    logger: { info() {}, warn() {} },
    get: (k) => (k === 'spillStore' ? spillStore : undefined),
    on: (ev, fn) => { events.push(ev); if (ev === 'tools/post-execute') postHandler = fn; },
    effect: (gen) => { const it = gen(); while (!it.next().done) { /* drive */ } },
    commands: { register: (d) => { cmds.push(d); return () => {}; } },
    sessionProjections: {
      stateOf: (s, k) => k === 'tokenUsage'
        ? { totals: { uncachedInputTokens: 163726, outputTokens: 21740, cacheReadTokens: 2535424, cacheWriteTokens: 0 } }
        : k === 'contextBreakdown'
          ? { breakdown: { systemTokens: 5738, toolsTokens: 57510, messageTokens: 50106 } }
          : undefined,
    },
  };
  return { ctx, events, cmds, getPost: () => postHandler };
}

// 1) 导出与默认配置
assert.equal(name, 'token-optimizer');
assert.deepEqual(inject, ['commands', 'sessionProjections', 'tools']);
assert.equal(DEFAULT_CONFIG.sessionBudgetTokens, 30000);
console.log('PASS 1/4 exports + defaults');

// 2) 事件与命令注册
const a = makeCtx();
apply(a.ctx, {});
assert.deepEqual(a.events, ['tools/post-execute']);
assert.equal(a.cmds.length, 1);
assert.equal(a.cmds[0].name, 'token-report');
console.log('PASS 2/4 event + command registration');

// 3) /token-report handler 读真实形状投影
const r = a.cmds[0].handler({ agent: { session: { header: { id: 's1' } } } });
assert.equal(r.kind, 'success');
assert.match(r.text, /uncached input : 163726/);
assert.match(r.text, /cache read     : 2535424/);
assert.match(r.text, /成本 C          : 185466/);
assert.match(r.text, /system=5738 tools=57510 messages=50106/);
console.log('PASS 3/4 billing report against real-shape projection');

// 4) 超预算外置 + 官方通知格式可识别
const saved = [];
const b = makeCtx({ spillStore: { saveText: async (x) => { saved.push(x); return { locator: '/tmp/x.txt', retrievalHint: 'Use read to view.' }; } } });
apply(b.ctx, { sessionBudgetTokens: 100, spillThresholdTokens: 10 });
const big = () => [{ type: 'text', text: 'x'.repeat(5000) }];
const exec = { name: 'testtool', callId: 'c1', parent: undefined, agent: { session: { header: { id: 's1' } } } };
const d = await b.getPost()(exec, { content: big() }, async () => ({ kind: 'accept', content: big() }));
assert.equal(d.kind, 'accept');
assert.equal(saved.length, 1);
assert.match(d.content[0].text, /Omitted \d+ bytes\. Full formatted result stored at: \/tmp\/x\.txt\. Use read to view\./);
console.log('PASS 4/4 spill budget + official notice format');

console.log('ALL UNIT TESTS PASSED');
