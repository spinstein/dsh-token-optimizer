#!/usr/bin/env node
/**
 * run-headless.mjs — 受控 A/B 任务执行器
 *
 * 从 ~/.dsh/.credentials.yaml 读取 DEEPSEEK_API_KEY，仅注入子进程环境，
 * 绝不打印密钥本身。通过直接 spawn node 绕开 dsh.cmd 在非 ASCII 路径下的包装缺陷。
 *
 * 用法: node run-headless.mjs "<task text>"
 */
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const credFile = pathJoin(os.homedir(), '.dsh', '.credentials.yaml');
function pathJoin(...p) { return p.join('/').replace(/\/+/g, '/'); }

function readApiKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  try {
    const text = fs.readFileSync(credFile, 'utf8');
    const m = /^\s*DEEPSEEK_API_KEY:\s*(\S+)\s*$/m.exec(text);
    return m ? m[1] : null;
  } catch { return null; }
}

const key = readApiKey();
if (!key) {
  console.error('[run-headless] 找不到 DEEPSEEK_API_KEY（既不在环境，也不在 ~/.dsh/.credentials.yaml）');
  process.exit(2);
}

const task = process.argv.slice(2).join(' ') || 'reply OK';
const node = process.env.DSH_NODE_EXECUTABLE || 'D:/Program Files/nodejs/node.exe';
const bin = 'D:/Program Files/nodejs/node_modules/@deepseek-ai/dsh/lib/bin.js';

const env = { ...process.env, DEEPSEEK_API_KEY: key };
const res = spawnSync(node, [bin, '--profile', 'headless', '--json', task], {
  encoding: 'utf8',
  env,
  timeout: 120000,
  maxBuffer: 8 * 1024 * 1024,
});
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.status ?? 1);
