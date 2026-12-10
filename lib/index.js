/**
 * dsh-token-optimizer — 省 TOKEN 插件
 *
 * 两层，均零配置、安装即生效：
 *  1) 计费度量命令 `/token-report`：读 provider 上报的 tokenUsage 投影，
 *     带口径标签输出，启发式估算只作归因。
 *  2) 会话级工具输出累计预算：在 tools/post-execute 记账，超过预算的
 *     大型工具结果外置到 spill 存储，仅留可见指针（含原路径 + 检索指引）。
 *
 * 设计约束（见 PLAN.md）：
 *  - 不注册任何面向模型的工具（自身零 schema 成本）。
 *  - 不折叠、不压缩历史（billion-context / compaction 已在跑），只读不改写。
 *  - 不改在途请求（agent/request 已弃用且请求深冻结）。
 */
const name = 'token-optimizer';
const inject = ['commands', 'sessionProjections', 'tools'];

// ── 配置（默认值自足，无需用户改 cordis.patch.yml）────────────────────────
const DEFAULT_CONFIG = {
  // 单个会话允许“内联保留”的工具输出累计估算 token 上限；超过后，新的大型结果转为指针。
  sessionBudgetTokens: 30000,
  // 只有超过该估算 token 的结果才参与外置（避免把小结果变成指针反而增成本）。
  spillThresholdTokens: 800,
  // 外置后内联保留的预览头/尾字符数。
  keepHeadChars: 600,
  keepTailChars: 300,
};

function resolveConfig(raw = {}) {
  const out = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    // 环境变量覆盖仅用于受控 A/B 测试；默认配置仍自足、安装即生效。
    const envKey = `DSH_TOKEN_OPT_${key.toUpperCase()}`;
    const envValue = process.env[envKey];
    let value = raw[key];
    if (envValue !== undefined && envValue !== '') {
      const parsed = Number(envValue);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error(`token-opt: ${envKey} must be a non-negative integer (got ${envValue})`);
      }
      value = parsed;
    }
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`token-opt: ${key} must be a non-negative integer (got ${String(value)})`);
    }
    out[key] = value;
  }
  return out;
}

// ── 估算（自包含，镜像 harness 的 4 字符/token 启发式，CJK 按 1 字 ≈ 1 token 保守计）──
function estimateTokens(content) {
  let chars = 0;
  let blocks = 0;
  for (const block of content || []) {
    blocks++;
    if (block.type === 'text') {
      const text = block.text || '';
      for (const ch of text) {
        const code = ch.codePointAt(0);
        // CJK / 全角字符按 1 token 计（比 4 字符/token 更保守，避免中文低估）。
        chars += (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xff00 && code <= 0xffef) ? 4 : 1;
      }
    }
  }
  return Math.ceil(chars / 4) + blocks * 4;
}

function fullText(content) {
  return (content || [])
    .map((b) => (b.type === 'text' ? b.text : `\n[Image: ${b.attachment?.attachmentId || 'image'}]\n`))
    .join('');
}

function preview(content, headChars, tailChars) {
  const text = fullText(content);
  if (text.length <= headChars + tailChars) return text;
  return `${text.slice(0, headChars)}\n\n[...]\n\n${text.slice(-tailChars)}`;
}

/**
 * 与官方 dsh-spill-policy notice.js 逐字一致的通知格式，使 hasSpillNotice() 能识别本插件产物。
 * formatSpillNotice: `${OPEN}${describeOmitted(omitted,'bytes')}${LOCATION}${locator}${SEP}${hint}${CLOSE}`
 * 其中 describeOmitted({kind:'exact',count:N},'bytes') === `Omitted N bytes`。
 * 本地静态复刻，避免运行时动态导入依赖（插件零额外 peer 依赖）。
 */
function notice(bytes, locator, retrievalHint) {
  return `\n\n(Omitted ${bytes} bytes. Full formatted result stored at: ${locator}. ${retrievalHint})`;
}

// ── 会话级累计记账 ────────────────────────────────────────────────────────
function mountToolBudget(ctx, config) {
  /** @type {Map<string, number>} sessionId -> 已内联保留的工具输出估算 token 累计 */
  const spent = new Map();

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision;

    // 只处理顶层文本结果（PTC 子调用与纯图片结果交给官方 spill-policy）。
    if (exec.parent !== undefined) return decision;
    const content = decision.content ?? result.content;
    if (!content || !content.some((b) => b.type === 'text')) return decision;

    const owner = exec.agent?.session?.header?.id;
    if (owner === undefined) return decision;

    const estimate = estimateTokens(content);
    if (estimate <= config.spillThresholdTokens) {
      spent.set(owner, (spent.get(owner) || 0) + estimate);
      return decision;
    }

    const current = spent.get(owner) || 0;
    if (current + estimate <= config.sessionBudgetTokens) {
      // 预算内：正常内联，继续累计。
      spent.set(owner, current + estimate);
      return decision;
    }

    // 超预算：外置完整结果，仅留可见指针。
    const spillStore = ctx.get('spillStore');
    if (spillStore === undefined) {
      ctx.logger.warn('token-opt: ctx.spillStore 未挂载，本轮工具结果未外置（优化未生效于该结果）');
      spent.set(owner, current + estimate);
      return decision;
    }
    try {
      const full = fullText(content);
      const ref = await spillStore.saveText({
        owner: { sessionId: owner },
        source: { kind: 'tool', toolName: exec.name, callId: exec.callId, label: 'result' },
        suggestedName: `${exec.name}.txt`,
        content: full,
      });
      const bytes = Buffer.byteLength(full, 'utf8');
      const pointer = {
        type: 'text',
        text: preview(content, config.keepHeadChars, config.keepTailChars) + notice(bytes, ref.locator, ref.retrievalHint),
      };
      // 外置后不再累计其原始体积（内联只剩指针），避免计数虚高。
      spent.set(owner, current + estimateTokens([pointer]));
      ctx.logger.info(`token-opt: 外置 ${exec.name} 结果 ${bytes} 字节（会话累计已达 ${current} token）`);
      return { kind: 'accept', content: [pointer] };
    } catch (error) {
      ctx.logger.warn(`token-opt: 外置失败，保留内联结果: ${String(error)}`);
      spent.set(owner, current + estimate);
      return decision;
    }
  });
}

// ── 计费度量命令 ──────────────────────────────────────────────────────────
function fmt(n) {
  return typeof n === 'number' && Number.isFinite(n) ? String(n) : 'N/A';
}

function reportText(session, config, spent) {
  const lines = [];
  let usage = null;
  let breakdown = null;
  try {
    const projections = ctxRef?.sessionProjections;
    if (projections?.stateOf) usage = projections.stateOf(session, 'tokenUsage');
  } catch { /* 投影未注册时静默 */ }
  try {
    const projections = ctxRef?.sessionProjections;
    if (projections?.stateOf) breakdown = projections.stateOf(session, 'contextBreakdown');
  } catch { /* 同上 */ }

  const total = usage?.totals || {};
  const uncached = total.uncachedInputTokens ?? 0;
  const output = total.outputTokens ?? 0;
  const cacheRead = total.cacheReadTokens ?? 0;
  const cacheWrite = total.cacheWriteTokens ?? 0;
  const cost = uncached + cacheWrite + output;
  const hitRate = uncached + cacheRead > 0 ? (cacheRead / (uncached + cacheRead) * 100).toFixed(1) : 'N/A';

  lines.push('[token-opt] 计费口径（provider 上报，本会话累计，权威）');
  lines.push(`  uncached input : ${fmt(uncached)}`);
  lines.push(`  cache read     : ${fmt(cacheRead)}   （单列，不并入成本）`);
  lines.push(`  cache write    : ${fmt(cacheWrite)}`);
  lines.push(`  output         : ${fmt(output)}`);
  lines.push(`  成本 C          : ${fmt(cost)}   （= uncached + cacheWrite + output）`);
  lines.push(`  缓存命中率      : ${hitRate}%`);
  if (usage === null) {
    lines.push('  ⚠ tokenUsage 投影不可用：仅显示 0，优化仍可能在生效。缺 ctx.tokenMeter / ctx.sessionProjections。');
  }

  lines.push('[token-opt] 估算口径（启发式 ≈4 字符/token，仅供归因，非账单）');
  const bd = breakdown?.breakdown || breakdown;
  if (bd && (bd.systemTokens !== undefined || bd.toolsTokens !== undefined)) {
    lines.push(`  system=${fmt(bd.systemTokens)} tools=${fmt(bd.toolsTokens)} messages=${fmt(bd.messageTokens)}（分项合计≠投影压力值，仅供参考）`);
  } else {
    lines.push('  contextBreakdown 投影不可用（未挂载 token-meter）。');
  }

  const sid = session?.header?.id;
  lines.push(`[token-opt] 本会话工具输出内联累计: ${fmt(sid ? spent.get(sid) || 0 : 0)} / ${config.sessionBudgetTokens} token`);
  lines.push('[token-opt] 说明：本插件只读计费数据、不折叠历史；折叠由 billion-context/compaction 负责，两者不叠加。');
  return lines.join('\n');
}

let ctxRef = null;

function mountReportCommand(ctx, config, spent) {
  ctxRef = ctx;
  ctx.effect(function* () {
    yield ctx.commands.register({
      name: 'token-report',
      description: '显示本会话的计费 token 与节省口径（不启动模型）',
      handler(invocation) {
        try {
          const session = invocation.agent?.session;
          if (!session) return { kind: 'error', text: '[token-opt] 当前没有可用会话。' };
          return { kind: 'success', text: reportText(session, config, spent) };
        } catch (error) {
          return { kind: 'error', text: `[token-opt] 读取失败: ${String(error)}` };
        }
      },
    });
  }, 'token-optimizer command lifecycle');
}

// ── 入口 ──────────────────────────────────────────────────────────────────
function apply(ctx, config) {
  const cfg = resolveConfig(config);
  const spent = new Map();
  mountToolBudget(ctx, cfg);
  mountReportCommand(ctx, cfg, spent);
  ctx.logger.info('token-optimizer 已启用（零配置：会话级工具输出预算 + /token-report）');
}

export { apply, inject, name, DEFAULT_CONFIG };
