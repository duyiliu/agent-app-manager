#!/usr/bin/env node
// scripts/auto-merge-gate.mjs 基线解析单元测试（#259）。
//
// 复现场景：cezar 建 run worktree 时本地 main 停在创建时刻，之后上游又合入了
// 改动 README / skills/**/scripts/** 的提交。用本地 main 做 diff 基线会把上游
// 提交算进本任务，命中受保护路径，把干净的任务判成 ineligible（假阳性）。
// 门禁必须改以 origin/main 为基线，且本任务真的越界时仍然拦得住。
//
// 全程离线：origin 是临时目录里的 bare 仓库。不启动业务进程。
// 用法：node scripts/test/unit-auto-merge-gate.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const GATE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'scripts', 'auto-merge-gate.mjs');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aam-gate-'));
const origin = path.join(base, 'origin.git');
const seed = path.join(base, 'seed');
const work = path.join(base, 'work');

const git = (cwd, args) => execFileSync('git', [
  '-c', 'user.name=gate-test', '-c', 'user.email=gate-test@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args,
], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

const write = (dir, rel, content) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
};

/** 在 seed 里提交一次并推上游，返回该提交 sha。 */
const upstreamCommit = (message, files) => {
  for (const [rel, content] of Object.entries(files)) write(seed, rel, content);
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-q', '-m', message]);
  git(seed, ['push', '-q', 'origin', 'HEAD:main']);
  return git(seed, ['rev-parse', 'HEAD']);
};

const gate = (cwd, extra = []) => {
  // --out 指到临时目录：门禁会把 verdict 写进 .ai/cezar/，写进被测仓库会弄脏工作树。
  const outDir = fs.mkdtempSync(path.join(base, 'verdict-'));
  const r = spawnSync(process.execPath, [GATE, '--cwd', cwd, '--out', outDir, ...extra], { encoding: 'utf8' });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const verdict = /CEZ_GATE=(\S+)/.exec(out)?.[1] ?? null;
  return { status: r.status, out, verdict };
};

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
};

try {
  execFileSync('git', ['init', '-q', '--bare', origin], { stdio: 'pipe' });
  fs.mkdirSync(seed, { recursive: true });
  git(seed, ['init', '-q']);
  git(seed, ['remote', 'add', 'origin', origin]);
  const c1 = upstreamCommit('c1: 初始受保护文件', {
    'README.md': '# repo\n',
    'skills/x/scripts/a.mjs': 'export const a = 1;\n',
  });
  // bare 仓库的 HEAD 决定 clone 后本地分支名，显式指向 main。
  execFileSync('git', ['--git-dir', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { stdio: 'pipe' });

  // 克隆后本地 main = c1；随后上游再合入 c2、c3，本地 main 就此落后。
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'pipe' });
  assert.equal(git(work, ['rev-parse', 'main']), c1, '前置：克隆后本地 main 应停在 c1');
  upstreamCommit('c2: 上游改 README', { 'README.md': '# repo\n\n上游新增段落。\n' });
  const c3 = upstreamCommit('c3: 上游改受保护脚本', { 'skills/x/scripts/a.mjs': 'export const a = 2;\n' });

  // 任务从上游 tip 分叉，只新增一个生产文件 + 一个测试文件。必须先 fetch：
  // work 里的 origin/main 还停留在克隆时的 c1，不 fetch 的话任务分支其实
  // 是从 c1 分叉，上游提交不在任务历史里，main...HEAD 也只剩任务改动，
  // 本 issue 的「基线落后把上游提交算进 diff」就复现不出来。
  git(work, ['fetch', '-q', 'origin']);
  assert.equal(git(work, ['rev-parse', 'origin/main']), c3, '前置：fetch 后 origin/main 应指到 c3');
  git(work, ['checkout', '-q', '-B', 'task', 'origin/main']);
  write(work, 'task.mjs', 'export const task = () => 42;\n');
  write(work, 'tests/task-test.mjs', "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n");
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', '任务改动']);

  check('本地 main 落后时，默认 --base main 以 origin/main 为基线并通过', () => {
    const r = gate(work);
    assert.equal(r.verdict, 'eligible:small-src', r.out);
    // 上游在 c2/c3 改过 README.md 与 skills/x/scripts/a.mjs，本任务都没碰：
    // 任何一条出现在理由里就是「基线落后把上游提交算进 diff」复发了。
    assert.doesNotMatch(r.out, /Protected path: README\.md/, r.out);
    assert.doesNotMatch(r.out, /Protected path: skills\/x\/scripts\/a\.mjs/, r.out);
    assert.match(r.out, /Base: `origin\/main`/, r.out);
    assert.match(r.out, /2 commit\(s\) behind upstream/, r.out);
    assert.match(r.out, /Production change: 1 lines \/ 1 files/, r.out);
  });

  check('显式 --base origin/main 同样通过', () => {
    const r = gate(work, ['--base', 'origin/main']);
    assert.equal(r.verdict, 'eligible:small-src', r.out);
    assert.doesNotMatch(r.out, /Protected path/, r.out);
  });

  check('门禁自己会 fetch：本地 origin/main 陈旧也不计入上游提交', () => {
    // 把 work 里的 origin/main 拉回 c1，模拟「上次 fetch 停在旧提交」。
    git(work, ['update-ref', 'refs/remotes/origin/main', c1]);
    const r = gate(work, ['--base', 'origin/main']);
    assert.equal(r.verdict, 'eligible:small-src', r.out);
    assert.doesNotMatch(r.out, /Protected path/, r.out);
    assert.match(r.out, /Fetched origin main/, r.out);
  });

  check('任务真的改了受保护路径时仍然拦截', () => {
    write(work, 'skills/x/scripts/a.mjs', 'export const a = 3;\n');
    git(work, ['add', '-A']);
    git(work, ['commit', '-q', '-m', '越界改动']);
    const r = gate(work);
    assert.equal(r.verdict, 'ineligible', r.out);
    assert.match(r.out, /Protected path: skills\/x\/scripts\/a\.mjs \(matched skills\/\*\*\/scripts\/\*\*\)/, r.out);
    // 上游改动不得混进理由里：README.md 只在 c2 改过。
    assert.doesNotMatch(r.out, /Protected path: README\.md/, r.out);
  });

  check('本地 main 与上游分叉时拒绝测量并判 ineligible', () => {
    git(work, ['checkout', '-q', 'main']);
    write(work, 'local-only.mjs', 'export const localOnly = true;\n');
    git(work, ['add', '-A']);
    git(work, ['commit', '-q', '-m', '本地 main 分叉提交']);
    git(work, ['checkout', '-q', 'task']);
    const r = gate(work);
    assert.equal(r.verdict, 'ineligible', r.out);
    assert.match(r.out, /Base drift: local main is not an ancestor of origin\/main/, r.out);
  });

  check('无上游的本地基线仍按原样测量', () => {
    const solo = path.join(base, 'solo');
    fs.mkdirSync(solo, { recursive: true });
    git(solo, ['init', '-q']);
    write(solo, 'README.md', '# solo\n');
    git(solo, ['add', '-A']);
    git(solo, ['commit', '-q', '-m', 'solo c1']);
    git(solo, ['checkout', '-q', '-B', 'task']);
    write(solo, 'task.mjs', 'export const task = 1;\n');
    write(solo, 'tests/task-test.mjs', 'export {};\n');
    git(solo, ['add', '-A']);
    git(solo, ['commit', '-q', '-m', 'solo 任务']);
    const r = gate(solo);
    assert.equal(r.verdict, 'eligible:small-src', r.out);
    assert.match(r.out, /Base: `main`/, r.out);
  });
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

if (failed) { console.error(`\nunit-auto-merge-gate: ${failed} 项失败`); process.exit(1); }
console.log('\nunit-auto-merge-gate: 全部通过');
