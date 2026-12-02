#!/usr/bin/env node
// 单元测试：无人值守流水线 PR 可合并性守卫的纯判定（#250 / AAM-Q9）。
// 用法：node scripts/test/unit-unattended-pr-mergeable.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { decideMergeability } from '../../../../scripts/unattended-pr-mergeable.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
};

check('无 PR 时判失败（流水线状态异常，交人工）', () => {
  for (const pr of [null, undefined, {}]) {
    assert.equal(decideMergeability(pr).verdict, 'fail');
  }
});

check('PR 非 OPEN（已合并/已关闭）时判失败', () => {
  assert.equal(decideMergeability({ number: 7, state: 'MERGED', mergeable: 'MERGEABLE' }).verdict, 'fail');
  assert.equal(decideMergeability({ number: 7, state: 'CLOSED', mergeable: 'UNKNOWN' }).verdict, 'fail');
});

check('MERGEABLE 通过', () => {
  assert.deepEqual(decideMergeability({ number: 7, state: 'OPEN', mergeable: 'MERGEABLE' }), { verdict: 'pass' });
});

check('CONFLICTING 失败且原因指明冲突（不会触发 CI）', () => {
  const r = decideMergeability({ number: 7, state: 'OPEN', mergeable: 'CONFLICTING' });
  assert.equal(r.verdict, 'fail');
  assert.match(r.reason, /CONFLICTING/);
  assert.match(r.reason, /不会触发 CI/);
});

check('UNKNOWN / 缺字段不误判通过（有界轮询后仍未知则失败）', () => {
  assert.equal(decideMergeability({ number: 7, state: 'OPEN', mergeable: 'UNKNOWN' }).verdict, 'unknown');
  assert.equal(decideMergeability({ number: 7, state: 'OPEN' }).verdict, 'unknown');
});

// 入口守卫回归：路径含 # 时脚本仍须执行 main()（issue #255 / AAM-Q13）。
// 用含 # 的临时目录 spawn 脚本，验证进程不以「静默退出 0」方式跳过 main。
check('路径含 # 时入口守卫不静默跳过', () => {
  // 唯一目录名：同一测试在多个 worktree 并行执行时不能共用固定路径。
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'aam-guard-#test-'));
  try {
    const src = path.join(ROOT, 'scripts', 'unattended-pr-mergeable.mjs');
    const dst = path.join(tmpDir, 'unattended-pr-mergeable.mjs');
    copyFileSync(src, dst);
    // 当前目录无 git 仓库时 gh 报错，main() 应以非零退出。
    // 若守卫 fail-open 则进程以 0 静默退出——二者可区分。
    try {
      execFileSync(process.execPath, [dst], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: tmpDir,
        timeout: 15000,
      });
      assert.fail('无 git 仓库时脚本应以非零退出');
    } catch (err) {
      assert.notEqual(err.status, 0, '守卫 fail-open：进程静默退出 0');
      // stderr 应有守卫的报错信息，而非空白
      assert.ok((err.stderr ?? '').length > 0, 'stderr 不应为空');
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

if (failed) {
  console.error(`\nunattended-pr-mergeable 有 ${failed} 项失败`);
  process.exit(1);
}
console.log('\nunattended-pr-mergeable 全部通过');
