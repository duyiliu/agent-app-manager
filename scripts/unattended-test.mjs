#!/usr/bin/env node
/**
 * `test` 节点的包装（#263）：跑与 `npm test` 等价的全部冒烟，并把两样东西留给后续节点。
 *
 *  - `.ai/cezar/tmp/last-test-output.log`：本次完整输出，供
 *    `unattended-scope.mjs --mode failures` 判定失败用例是否落在本任务 diff 内
 *    （check 节点的输出进不了下一个 check 的命令行，只能落文件）。
 *  - `.ai/cezar/tmp/task-scope.json`：本任务 diff 的文件基线，只在不存在时写。
 *    `fix` 回环重跑测试不能把 fix 自己新增的文件洗进基线，否则
 *    `unattended-scope.mjs --mode changes` 抓不到越界改动。
 *
 * 退出码与 `npm test` 一致：0 通过、非 0 失败；输出照旧透传。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BASELINE_FILE,
  REPO_ROOT,
  SCOPE_DIR,
  TEST_LOG_FILE,
  changedFiles,
  writeBaseline,
} from './unattended-scope.mjs';

const LOG_CAP = 4 * 1024 * 1024;
const base = process.env.CEZ_BASE || 'main';
const scopeDir = join(REPO_ROOT, SCOPE_DIR);
const baselinePath = join(REPO_ROOT, BASELINE_FILE);
const logPath = join(REPO_ROOT, TEST_LOG_FILE);

try {
  mkdirSync(scopeDir, { recursive: true });
} catch {
  // 记录失败不影响测试本身；范围守卫会退化为「无法判定 → 不拦截」。
}

if (!existsSync(baselinePath)) {
  try {
    writeBaseline(baselinePath, changedFiles(REPO_ROOT, base), { base });
  } catch (err) {
    process.stderr.write(`记录任务 diff 基线失败（越界检查将退化为不拦截）：${err.message}\n`);
  }
}

let log = '';
let truncated = false;
const keep = (text) => {
  if (truncated) return;
  log += text;
  if (log.length >= LOG_CAP) {
    log = `${log.slice(0, LOG_CAP)}\n…（输出超限，已截断）\n`;
    truncated = true;
  }
};
const flush = () => {
  try {
    writeFileSync(logPath, log, 'utf8');
  } catch {
    // 同上：落盘失败不改变测试结论。
  }
};

const child = spawn(process.execPath, [join(REPO_ROOT, 'scripts', 'test-all.mjs')], {
  cwd: REPO_ROOT,
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
const onData = (chunk) => {
  const text = chunk.toString('utf8');
  keep(text);
  process.stdout.write(text);
};
child.stdout.on('data', onData);
child.stderr.on('data', onData);
child.on('error', (err) => {
  keep(`failed to spawn tests: ${err.message}\n`);
  flush();
  process.exitCode = 1;
});
child.on('close', (code) => {
  flush();
  process.exitCode = code ?? 1;
});
