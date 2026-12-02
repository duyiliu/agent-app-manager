#!/usr/bin/env node
// 单元测试：无人值守范围守卫（#263）——失败用例归因、fix 越界比对、diff 采集。
// 用法：node skills/agent-app-manager/scripts/test/unit-unattended-scope.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  attributeFailures,
  changedFiles,
  compareScope,
  moduleRootOf,
  parseFailingTests,
  readBaseline,
  writeBaseline,
} from '../../../../scripts/unattended-scope.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../scripts/unattended-scope.mjs');

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
};

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-unit-unattended-scope-'));

/** 建一个 main + task 分支的临时仓库，task 分支改 `files` 里列出的文件。 */
function makeRepo(name, files) {
  const repo = path.join(base, name);
  fs.mkdirSync(repo, { recursive: true });
  const g = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
  g('add', '.');
  g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'task');
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), 'changed\n');
  }
  return repo;
}

const runCli = (repo, args) =>
  spawnSync(process.execPath, [CLI, '--cwd', repo, '--base', 'main', ...args], { encoding: 'utf8' });

try {
  check('parseFailingTests：串行逐条失败行', () => {
    const out = [
      '=== unit-prune.mjs ===',
      '  ok  planPrune',
      '',
      'unit-prune.mjs 失败（status=1）',
      '=== windows-tree-smoke.mjs ===',
      'windows-tree-smoke.mjs 失败（status=1, signal=null）',
    ].join('\n');
    assert.deepEqual(parseFailingTests(out).sort(), ['unit-prune.mjs', 'windows-tree-smoke.mjs']);
  });
  check('parseFailingTests：并行汇总行（分号分隔、带状态）', () => {
    const out = '2 个冒烟测试失败：deps-backup-smoke.mjs（status=1）；ui-smoke.mjs（status=1, signal=SIGTERM）';
    assert.deepEqual(parseFailingTests(out).sort(), ['deps-backup-smoke.mjs', 'ui-smoke.mjs']);
  });
  check('parseFailingTests：全绿输出不产生失败用例', () => {
    assert.deepEqual(parseFailingTests('=== unit-prune.mjs ===\n  ok  x\n\n全部 20 个冒烟测试通过\n'), []);
    assert.deepEqual(parseFailingTests(undefined), []);
  });
  check('parseFailingTests：不把普通输出里的 .mjs 当成失败', () => {
    const out = 'node skills/agent-app-manager/scripts/test/unit-prune.mjs 通过\n';
    assert.deepEqual(parseFailingTests(out), []);
  });
  check('moduleRootOf：test 目录的上一级', () => {
    assert.equal(
      moduleRootOf('skills/agent-app-manager/scripts/test/unit-prune.mjs'),
      'skills/agent-app-manager/scripts',
    );
    assert.equal(
      moduleRootOf('skills\\agent-app-manager\\scripts\\test\\unit-prune.mjs'),
      'skills/agent-app-manager/scripts',
    );
  });
  check('attributeFailures：失败用例文件本身在 diff 内 → 在范围', () => {
    const rows = attributeFailures(
      ['unit-prune.mjs'],
      ['skills/agent-app-manager/scripts/test/unit-prune.mjs'],
    );
    assert.equal(rows[0].scope, 'in');
    assert.equal(rows[0].path, 'skills/agent-app-manager/scripts/test/unit-prune.mjs');
  });
  check('attributeFailures：同模块改动 → 在范围（改 lib 让单测失败是正常情况）', () => {
    const rows = attributeFailures(
      ['unit-prune.mjs'],
      ['skills/agent-app-manager/scripts/lib/prune.mjs'],
    );
    assert.equal(rows[0].scope, 'in');
  });
  check('attributeFailures：diff 外的既有 flake → 越界（#249 的越界提交正属此类）', () => {
    const rows = attributeFailures(
      ['windows-tree-smoke.mjs', 'unit-prune.mjs'],
      [
        'scripts/unattended-pr-title.mjs',
        '.ai/cezar/workflows/unattended-validate.yaml',
        'skills/agent-app-manager/scripts/test/unit-prune.mjs',
      ],
    );
    assert.deepEqual(rows.map((r) => [r.test, r.scope]), [
      ['windows-tree-smoke.mjs', 'out'],
      ['unit-prune.mjs', 'in'],
    ]);
    assert.ok(rows[0].reason.includes('skills/agent-app-manager/scripts/'));
  });
  check('attributeFailures：只改同目录其它用例 → 不算在范围（#249 的越界入口）', () => {
    const rows = attributeFailures(
      ['ui-smoke.mjs'],
      ['skills/agent-app-manager/scripts/test/unit-prune.mjs'],
    );
    assert.equal(rows[0].scope, 'out');
  });
  check('attributeFailures：改 test 目录共享辅助库 → 全部用例算同模块', () => {
    for (const helper of ['platform.mjs', 'lib.mjs']) {
      const rows = attributeFailures(
        ['ui-smoke.mjs'],
        [`skills/agent-app-manager/scripts/test/${helper}`],
      );
      assert.equal(rows[0].scope, 'in', helper);
    }
    // 别的 test 目录下的辅助库不算
    const outside = attributeFailures(['ui-smoke.mjs'], ['README.md']);
    assert.equal(outside[0].scope, 'out');
  });
  check('compareScope：只把基线之外新增的文件判为越界', () => {
    const { added, removed } = compareScope(
      ['scripts/a.mjs', 'skills/agent-app-manager/scripts/lib/b.mjs'],
      ['scripts/a.mjs', 'skills/agent-app-manager/scripts/lib/b.mjs', 'skills/agent-app-manager/scripts/ps/proc.ps1'],
    );
    assert.deepEqual(added, ['skills/agent-app-manager/scripts/ps/proc.ps1']);
    assert.deepEqual(removed, []);
  });
  check('compareScope：归一化反斜杠；文件消失只记 removed', () => {
    const { added, removed } = compareScope(['a\\b.mjs', 'gone.mjs'], ['a/b.mjs']);
    assert.deepEqual(added, []);
    assert.deepEqual(removed, ['gone.mjs']);
  });
  check('writeBaseline/readBaseline：往返一致，缺失或损坏返回 null', () => {
    const file = path.join(base, 'scope', 'task-scope.json');
    writeBaseline(file, ['b.mjs', 'a.mjs'], { base: 'main' });
    const read = readBaseline(file);
    assert.deepEqual(read.files, ['a.mjs', 'b.mjs']);
    assert.equal(read.base, 'main');
    assert.equal(readBaseline(path.join(base, 'nope.json')), null);
    const broken = path.join(base, 'broken.json');
    fs.writeFileSync(broken, '{not json');
    assert.equal(readBaseline(broken), null);
    fs.writeFileSync(broken, '{"files":"nope"}');
    assert.equal(readBaseline(broken), null);
  });
  check('changedFiles：工作树改动 + 未跟踪文件都算，忽略被忽略文件', () => {
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const g = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 't');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored/\n');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
    g('add', '.');
    g('commit', '-q', '-m', 'base');
    // 分支上改一个已跟踪文件、新增一个未跟踪文件、再造一个被忽略目录
    g('checkout', '-q', '-b', 'task');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'two\n');
    fs.mkdirSync(path.join(repo, 'newdir'));
    fs.writeFileSync(path.join(repo, 'newdir', 'added.mjs'), 'x\n');
    fs.mkdirSync(path.join(repo, 'ignored'));
    fs.writeFileSync(path.join(repo, 'ignored', 'noise.log'), 'x\n');
    assert.deepEqual(changedFiles(repo, 'main'), ['newdir/added.mjs', 'tracked.txt']);
  });
  check('changedFiles：base 分支前进后仍只取本任务 diff（merge-base，不是 base 全量）', () => {
    const repo = path.join(base, 'repo2');
    fs.mkdirSync(repo, { recursive: true });
    const g = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 't');
    fs.writeFileSync(path.join(repo, 'mine.txt'), 'v1\n');
    fs.writeFileSync(path.join(repo, 'upstream.txt'), 'v1\n');
    g('add', '.');
    g('commit', '-q', '-m', 'base');
    g('checkout', '-q', '-b', 'task');
    fs.writeFileSync(path.join(repo, 'mine.txt'), 'v2\n');
    g('commit', '-q', '-am', 'task change');
    // main 在 fork 之后又前进：那不属于本任务 diff
    g('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'upstream.txt'), 'v2\n');
    g('commit', '-q', '-am', 'upstream move');
    g('checkout', '-q', 'task');
    assert.deepEqual(changedFiles(repo, 'main'), ['mine.txt']);
  });
  check('changedFiles：本地 main 落后时以 origin/main 为基线（上游提交不算本任务改动）', () => {
    const repo = path.join(base, 'repo3');
    fs.mkdirSync(repo, { recursive: true });
    const g = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
    const bare = path.join(base, 'repo3-origin.git');
    execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'pipe' });
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 't');
    fs.writeFileSync(path.join(repo, 'mine.txt'), 'v1\n');
    g('add', '.');
    g('commit', '-q', '-m', 'base');
    g('remote', 'add', 'origin', bare);
    g('push', '-q', 'origin', 'main');
    g('checkout', '-q', '-b', 'task');
    fs.writeFileSync(path.join(repo, 'mine.txt'), 'v2\n');
    g('commit', '-q', '-am', 'task change');
    // 上游前进并推到 origin，但本地 main 不更新
    g('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'upstream.txt'), 'v2\n');
    g('add', '.');
    g('commit', '-q', '-m', 'upstream move');
    g('push', '-q', 'origin', 'main');
    g('reset', '-q', '--hard', 'HEAD~1');
    g('checkout', '-q', 'task');
    g('fetch', '-q', 'origin');
    assert.deepEqual(changedFiles(repo, 'main'), ['mine.txt']);
  });

  // ---- CLI：test 节点的 pass/fail 口径（workflow 直接按退出码分流） ----
  check('CLI --mode failures：失败用例在本任务 diff 内 → 退出 0', () => {
    const repo = makeRepo('cli-in', ['skills/agent-app-manager/scripts/test/unit-prune.mjs']);
    const log = path.join(repo, 'out.log');
    fs.writeFileSync(log, 'unit-prune.mjs 失败（status=1）\n');
    const r = runCli(repo, ['--mode', 'failures', '--log', log]);
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /CEZ_SCOPE=in/);
  });
  check('CLI --mode failures：既有 flake 不在 diff 内 → 退出 1（不进 fix）', () => {
    const repo = makeRepo('cli-out', ['scripts/some-fix.mjs']);
    const log = path.join(repo, 'out.log');
    fs.writeFileSync(log, 'windows-tree-smoke.mjs 失败（status=1）\n');
    const r = runCli(repo, ['--mode', 'failures', '--log', log]);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /CEZ_SCOPE=out/);
    assert.match(r.stdout, /windows-tree-smoke\.mjs/);
  });
  check('CLI --mode failures：缺测试日志 → 退出 0 + unknown（守卫不误伤）', () => {
    const repo = makeRepo('cli-nolog', ['scripts/some-fix.mjs']);
    const r = runCli(repo, ['--mode', 'failures', '--log', path.join(repo, 'missing.log')]);
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /CEZ_SCOPE=unknown/);
  });
  check('CLI --mode changes：fix 新增 diff 外文件 → 退出 1', () => {
    const repo = makeRepo('cli-changes-out', ['scripts/some-fix.mjs']);
    const baseline = path.join(repo, '.ai/cezar/tmp/task-scope.json');
    writeBaseline(baseline, changedFiles(repo, 'main'), { base: 'main' });
    fs.mkdirSync(path.join(repo, 'skills/agent-app-manager/scripts/ps'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'skills/agent-app-manager/scripts/ps/proc.ps1'), 'x\n');
    const r = runCli(repo, ['--mode', 'changes', '--baseline', baseline]);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /CEZ_SCOPE=out/);
    assert.match(r.stdout, /proc\.ps1/);
  });
  check('CLI --mode changes：fix 只改基线内文件 → 退出 0', () => {
    const repo = makeRepo('cli-changes-in', ['scripts/some-fix.mjs']);
    const baseline = path.join(repo, '.ai/cezar/tmp/task-scope.json');
    writeBaseline(baseline, changedFiles(repo, 'main'), { base: 'main' });
    fs.writeFileSync(path.join(repo, 'scripts/some-fix.mjs'), 'fixed\n');
    const r = runCli(repo, ['--mode', 'changes', '--baseline', baseline]);
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /CEZ_SCOPE=in/);
  });
  check('CLI --mode changes：缺基线 → 退出 0 + unknown', () => {
    const repo = makeRepo('cli-changes-nobase', ['scripts/some-fix.mjs']);
    const r = runCli(repo, ['--mode', 'changes', '--baseline', path.join(repo, 'missing.json')]);
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /CEZ_SCOPE=unknown/);
  });
  check('CLI --mode baseline：写入当前 diff，review 打回重做后基线跟着刷新', () => {
    const repo = makeRepo('cli-baseline', ['scripts/first.mjs']);
    const baseline = path.join(repo, '.ai/cezar/tmp/task-scope.json');
    const first = runCli(repo, ['--mode', 'baseline', '--baseline', baseline]);
    assert.equal(first.status, 0, first.stdout);
    assert.deepEqual(readBaseline(baseline).files, ['scripts/first.mjs']);
    assert.equal(readBaseline(baseline).base, 'main'); // 仓库无 origin，退回本地 main
    // 第二轮 implement 换了改动：先加新文件再刷新基线，新文件不得被判越界
    fs.writeFileSync(path.join(repo, 'scripts/second.mjs'), 'x\n');
    const second = runCli(repo, ['--mode', 'baseline', '--baseline', baseline]);
    assert.equal(second.status, 0, second.stdout);
    assert.deepEqual(readBaseline(baseline).files, ['scripts/first.mjs', 'scripts/second.mjs']);
    const check2 = runCli(repo, ['--mode', 'changes', '--baseline', baseline]);
    assert.equal(check2.status, 0, check2.stdout);
  });
  check('changedFiles：守卫自己的记账目录不算任务改动（未忽略时也不自伤）', () => {
    const repo = makeRepo('cli-selfbookkeeping', ['scripts/some-fix.mjs']);
    const baseline = path.join(repo, '.ai/cezar/tmp/task-scope.json');
    writeBaseline(baseline, changedFiles(repo, 'main'), { base: 'main' });
    assert.ok(fs.existsSync(baseline));
    assert.deepEqual(changedFiles(repo, 'main'), ['scripts/some-fix.mjs']);
  });
  check('CLI：未知 --mode → 退出 2（参数错误，不冒充通过）', () => {
    const repo = makeRepo('cli-badmode', ['scripts/some-fix.mjs']);
    const r = runCli(repo, ['--mode', 'nope']);
    assert.equal(r.status, 2, r.stdout);
  });
} finally {
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 清理失败不判负 */ }
}

if (failed) { console.error(`\n${failed} 项失败`); process.exit(1); }
console.log('\nunit unattended-scope ok');
