#!/usr/bin/env node
/**
 * 无人值守流水线的范围守卫（#263）。
 *
 * 背景：`fix` 节点只要看到 `test` 失败就会改代码，于是「与任务无关的既有间歇失败」
 * 也会被顺手修掉，并随当前 PR 一起提交（#248/PR #249 实证）。提示词拦不住这件事，
 * 所以这里把它做成确定性判定：只用 git 与测试输出，不看模型自述。
 *
 * 两种模式：
 *   --mode failures  `test` 失败后、进 `fix` 之前运行。失败用例既不在本任务 diff 内、
 *                    其模块根也未被改动 → 退出 1（调用方转 blocked，不进 fix）。
 *   --mode changes   `fix` 结束后运行。与首次跑测试时记下的基线比较，出现基线之外的
 *                    文件 → 退出 1（越界改动不得进入 commit/PR）。
 *   --mode baseline  在 `implement` 结束后运行，把当前 diff 记成本任务的权威范围。
 *                    review 打回后重跑 implement 会换一套改动，基线必须跟着刷新。
 *
 * 退出码：0 = 在范围内（或无法判定，见下）；1 = 越界；2 = 参数错误。
 * 只有「拿到了确凿的越界证据」才返回 1：日志/基线缺失、diff 读不出来时返回 0 并打印
 * `CEZ_SCOPE=unknown`，避免守卫本身把正常运行卡成转人工。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..');
export const TEST_DIR = 'skills/agent-app-manager/scripts/test';
export const SCOPE_DIR = '.ai/cezar/tmp';
export const BASELINE_FILE = `${SCOPE_DIR}/task-scope.json`;
export const TEST_LOG_FILE = `${SCOPE_DIR}/last-test-output.log`;
/** test 目录下的共享辅助库：改动它们会影响同目录的每个用例，算「同模块」。 */
export const TEST_HELPERS = ['platform.mjs', 'lib.mjs'];

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * 比较基线：优先 `origin/<base>`。cezar 的 worktree 与主仓库共用 refs，本地 `<base>`
 * 常常停在 fork 之前，直接比会把上游后来合并的提交算成本任务改动（PR diff 不是这么算的）。
 */
export function resolveBase(cwd, base) {
  try {
    git(['rev-parse', '--verify', '--quiet', `origin/${base}^{commit}`], cwd);
    return `origin/${base}`;
  } catch {
    return base;
  }
}

/**
 * 本任务 diff 的文件集：工作树相对 fork 点的改动 + 未跟踪的非忽略文件。
 * 守卫自己的记账文件（`SCOPE_DIR`）不算任务改动——它本来就随每次运行变化，
 * 若工作树没把它忽略掉，会把自己判成越界。
 */
export function changedFiles(cwd, base) {
  const out = new Set();
  const ref = resolveBase(cwd, base);
  let from = ref;
  try {
    const mergeBase = git(['merge-base', 'HEAD', ref], cwd).trim();
    if (mergeBase) from = mergeBase;
  } catch {
    // base 不在本地（或浅克隆）：退回直接与 base 比较。
  }
  for (const line of git(['diff', '--name-only', from], cwd).split('\n')) {
    const p = line.trim();
    if (p) out.add(p.split('\\').join('/'));
  }
  for (const line of git(['ls-files', '--others', '--exclude-standard'], cwd).split('\n')) {
    const p = line.trim();
    if (p) out.add(p.split('\\').join('/'));
  }
  return [...out].filter((p) => !p.startsWith(`${SCOPE_DIR}/`)).sort();
}

/**
 * 从 `npm test`（scripts/test-all.mjs）的输出里取失败用例名。
 * 串行模式逐条打印 `<name> 失败（status=…）`，并行模式只有汇总行
 * `N 个冒烟测试失败：<name>（status=…）；…`，两种都要认。
 */
export function parseFailingTests(output) {
  const names = new Set();
  const re = /(?:^|[^\w.-])([A-Za-z0-9_.-]+\.mjs)(?: 失败)?（status=/gm;
  let m;
  while ((m = re.exec(String(output ?? ''))) !== null) names.add(m[1]);
  return [...names];
}

/** 测试所属的模块根：`<...>/scripts/test/x.mjs` → `<...>/scripts`。 */
export function moduleRootOf(testPath) {
  const p = String(testPath).split('\\').join('/');
  return posix.dirname(posix.dirname(p));
}

/**
 * 逐条判定失败用例是否属于本任务。在范围的条件（任一）：
 *  - 失败用例文件本身在 diff 内；
 *  - 它的模块根下（test 目录之外）有改动——改 `lib/*.mjs` 让对应单测失败是正常情况；
 *  - 改的是 test 目录下的共享辅助库（`TEST_HELPERS`）。
 *
 * 刻意不把「同目录其它用例被改」算进来：那会让一个无关用例的改动覆盖整个测试目录，
 * 正好放过 #249 那种「顺手修一个无关 flake」的越界提交。
 */
export function attributeFailures(failing, changed, testDir = TEST_DIR) {
  const changedSet = new Set(changed.map((f) => String(f).split('\\').join('/')));
  const all = [...changedSet];
  const helpers = new Set(TEST_HELPERS.map((h) => `${testDir}/${h}`));
  return failing.map((name) => {
    const rel = `${testDir}/${name}`;
    if (changedSet.has(rel)) {
      return { test: name, path: rel, scope: 'in', reason: '失败用例文件本身在本任务 diff 内' };
    }
    const root = moduleRootOf(rel);
    const related = all.filter(
      (f) => f.startsWith(`${root}/`) && (!f.startsWith(`${testDir}/`) || helpers.has(f)),
    );
    if (related.length) {
      return {
        test: name,
        path: rel,
        scope: 'in',
        reason: `同模块的生产/辅助文件在本任务 diff 内：${related.slice(0, 3).join('、')}`,
      };
    }
    return {
      test: name,
      path: rel,
      scope: 'out',
      reason: `失败用例本身与它的模块 ${root}/（test 目录之外）都不在本任务 diff 内`,
    };
  });
}

/** 当前 diff 相对基线新增了哪些文件（基线内消失的文件只作提示，不算越界）。 */
export function compareScope(baseline, current) {
  const norm = (list) => new Set((list ?? []).map((f) => String(f).split('\\').join('/')));
  const before = norm(baseline);
  const now = norm(current);
  return {
    added: [...now].filter((f) => !before.has(f)).sort(),
    removed: [...before].filter((f) => !now.has(f)).sort(),
  };
}

export function writeBaseline(file, files, meta = {}) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...meta, files: [...files].sort() }, null, 2)}\n`, 'utf8');
}

export function readBaseline(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed?.files) ? parsed : null;
  } catch {
    return null;
  }
}

function report(lines, code, scope) {
  for (const line of lines) process.stdout.write(`${line}\n`);
  process.stdout.write(`\nCEZ_SCOPE=${scope}\n`);
  return code;
}

function runFailures(opts) {
  const logPath = opts.log ?? join(opts.cwd, TEST_LOG_FILE);
  const lines = ['## 失败用例归属检查（#263）', ''];
  if (!existsSync(logPath)) {
    lines.push(`- 找不到测试输出 ${TEST_LOG_FILE}（test 节点应由 scripts/unattended-test.mjs 运行）`);
    lines.push('- 无法判定 → 不拦截，仍允许 fix');
    return report(lines, 0, 'unknown');
  }
  const failing = parseFailingTests(readFileSync(logPath, 'utf8'));
  if (!failing.length) {
    lines.push('- 测试输出里没有可解析的失败用例（可能是构建或环境错误）');
    lines.push('- 无法归因 → 不拦截，仍允许 fix');
    return report(lines, 0, 'unknown');
  }
  let changed;
  try {
    changed = changedFiles(opts.cwd, opts.base);
  } catch (err) {
    lines.push(`- 读取本任务 diff 失败：${err.message}`);
    lines.push('- 无法判定 → 不拦截，仍允许 fix');
    return report(lines, 0, 'unknown');
  }
  const rows = attributeFailures(failing, changed, TEST_DIR);
  lines.push(`- 本任务 diff：${changed.length} 个文件（基线 ${opts.base}）`);
  lines.push(`- 失败用例：${rows.length} 个`);
  for (const r of rows) {
    lines.push(`  - ${r.test} → ${r.scope === 'in' ? '在范围内' : 'diff 外'}（${r.reason}）`);
  }
  lines.push('');
  const out = rows.filter((r) => r.scope === 'out');
  if (out.length) {
    lines.push(`结论：${out.length} 个失败用例不在本任务 diff 内 → 不得进入 fix，转人工。`);
    lines.push('这类失败属于既有 flake 或无关缺陷，应由人工开新 issue 处理，不能顺手修进当前 PR。');
    return report(lines, 1, 'out');
  }
  lines.push('结论：全部失败用例都落在本任务 diff 内 → 允许 fix。');
  return report(lines, 0, 'in');
}

function runChanges(opts) {
  const baselinePath = opts.baseline ?? join(opts.cwd, BASELINE_FILE);
  const lines = ['## fix 改动越界检查（#263）', ''];
  const baseline = readBaseline(baselinePath);
  if (!baseline) {
    lines.push(`- 找不到基线 ${BASELINE_FILE}（应在首次跑 test 时由 scripts/unattended-test.mjs 写入）`);
    lines.push('- 无法判定 → 不拦截');
    return report(lines, 0, 'unknown');
  }
  let current;
  try {
    current = changedFiles(opts.cwd, opts.base);
  } catch (err) {
    lines.push(`- 读取当前 diff 失败：${err.message}`);
    lines.push('- 无法判定 → 不拦截');
    return report(lines, 0, 'unknown');
  }
  const { added, removed } = compareScope(baseline.files, current);
  lines.push(`- 基线（首次跑测试时）：${baseline.files.length} 个文件`);
  lines.push(`- 当前：${current.length} 个文件`);
  if (removed.length) lines.push(`- 基线里有、现在没有改动：${removed.join('、')}`);
  if (added.length) {
    lines.push(`- 基线之外的新改动：${added.join('、')}`);
    lines.push('');
    lines.push('结论：fix 改到了本任务 diff 之外的文件 → 转人工。');
    lines.push('越界改动不得随当前 PR 提交；如确需修复，应由人工开新 issue。');
    return report(lines, 1, 'out');
  }
  lines.push('');
  lines.push('结论：fix 的全部改动都在本任务 diff 内 → 继续。');
  return report(lines, 0, 'in');
}

function runBaseline(opts) {
  const baselinePath = opts.baseline ?? join(opts.cwd, BASELINE_FILE);
  const lines = ['## 记录本任务 diff 基线（#263）', ''];
  let files;
  try {
    files = changedFiles(opts.cwd, opts.base);
  } catch (err) {
    lines.push(`- 读取本任务 diff 失败：${err.message}`);
    lines.push('- 未写基线 → 后续越界检查退化为不拦截');
    return report(lines, 0, 'unknown');
  }
  try {
    writeBaseline(baselinePath, files, { base: resolveBase(opts.cwd, opts.base) });
  } catch (err) {
    lines.push(`- 写基线失败：${err.message}`);
    lines.push('- 后续越界检查退化为不拦截');
    return report(lines, 0, 'unknown');
  }
  lines.push(`- 基线：${files.length} 个文件（${resolveBase(opts.cwd, opts.base)}）`);
  for (const f of files) lines.push(`  - ${f}`);
  lines.push('');
  lines.push('结论：基线已刷新；fix 之后只允许在这批文件内改动。');
  return report(lines, 0, 'in');
}

function parseArgs(argv) {
  const opts = {
    mode: 'failures',
    base: process.env.CEZ_BASE || 'main',
    cwd: process.cwd(),
    log: undefined,
    baseline: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--base') opts.base = argv[++i];
    else if (a === '--cwd') opts.cwd = resolve(argv[++i]);
    else if (a === '--log') opts.log = resolve(argv[++i]);
    else if (a === '--baseline') opts.baseline = resolve(argv[++i]);
    else throw new Error(`未知参数：${a}`);
  }
  if (!['failures', 'changes', 'baseline'].includes(opts.mode)) {
    throw new Error(`--mode 只接受 failures / changes / baseline（收到：${opts.mode}）`);
  }
  return opts;
}

const invokedAs = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedAs === resolve(fileURLToPath(import.meta.url))) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  }
  const runner = { failures: runFailures, changes: runChanges, baseline: runBaseline };
  process.exitCode = runner[opts.mode](opts);
}
