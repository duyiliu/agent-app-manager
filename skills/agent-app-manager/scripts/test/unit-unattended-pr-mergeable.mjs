#!/usr/bin/env node
// 单元测试：无人值守流水线 PR 可合并性守卫的纯判定（#250 / AAM-Q9）。
// 用法：node scripts/test/unit-unattended-pr-mergeable.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'unattended-pr-mergeable.mjs');
const { decideMergeability } = await import(pathToFileURL(SCRIPT).href);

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

// 入口守卫回归（#265 / AAM-Q20）：守卫脚本自己 fail-open 时，workflow 会把
// 「脚本没执行」当成「可合并」继续盲等 CI，所以必须用子进程真实执行，而不是只 import 纯函数。
// 临时目录名带 `#` 与 `%`（POSIX 再加 `?`）：手拼 `file://` 的写法在这些字符上都会
// 被解析成 fragment / 转义起点 / query，与 import.meta.url 不等。
//
// 判别方式不依赖 gh 的行为：副本放在非 git 目录里执行，main() 必然走到 catch 分支
// 并以非零退出（gh 不存在 / 不在 git 仓库里都会抛错）。旧守卫则整段 main 根本不执行，
// 进程静默退出 0——两者在退出码与 stderr 上完全可区分。
check('路径含 # / % / ? 时入口守卫仍执行 main()（子进程真实运行）', () => {
  // `?` 在 Windows 文件名里非法，只有 POSIX 能构造出这种路径。
  const suffix = process.platform === 'win32' ? 'aam-mergeable-#pct%-' : 'aam-mergeable-#pct?-';
  const base = mkdtempSync(path.join(os.tmpdir(), suffix));
  try {
    const script = path.join(base, 'unattended-pr-mergeable.mjs');
    copyFileSync(SCRIPT, script);
    const env = { ...process.env, CEZ_GUARD_ATTEMPTS: '1', CEZ_GUARD_POLL_MS: '1' };
    const run = spawnSync(process.execPath, [script], {
      cwd: base, encoding: 'utf8', env, timeout: 60000,
    });
    assert.notEqual(run.status, 0, `守卫 fail-open：进程静默退出 0（stdout=${run.stdout}）`);
    assert.match(run.stderr ?? '', /PR 可合并性守卫执行失败/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

if (failed) {
  console.error(`\nunattended-pr-mergeable 有 ${failed} 项失败`);
  process.exit(1);
}
console.log('\nunattended-pr-mergeable 全部通过');
