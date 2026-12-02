#!/usr/bin/env node
// 单元测试：无人值守流水线 PR 可合并性守卫的纯判定（#250 / AAM-Q9）。
// 用法：node scripts/test/unit-unattended-pr-mergeable.mjs
import assert from 'node:assert/strict';
import { decideMergeability } from '../../../../scripts/unattended-pr-mergeable.mjs';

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

if (failed) {
  console.error(`\nunattended-pr-mergeable 有 ${failed} 项失败`);
  process.exit(1);
}
console.log('\nunattended-pr-mergeable 全部通过');
